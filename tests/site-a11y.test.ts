import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SITE = resolve(ROOT, 'site');

function readSiteFile(rel: string): string {
  return readFileSync(resolve(SITE, rel), 'utf8');
}

function srgbToLinear(channel: number): number {
  const c = channel / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(hex: string): number {
  const clean = hex.trim().replace(/^#/, '');
  if (!/^[0-9a-f]{6}$/i.test(clean)) {
    throw new Error(`Expected 6-digit hex color, got "${hex}"`);
  }
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
}

function contrastRatio(hexA: string, hexB: string): number {
  const l1 = relativeLuminance(hexA);
  const l2 = relativeLuminance(hexB);
  const [light, dark] = l1 >= l2 ? [l1, l2] : [l2, l1];
  return (light + 0.05) / (dark + 0.05);
}

function extractCssBlock(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
  if (!match) {
    throw new Error(`Could not find CSS block for selector "${selector}"`);
  }
  return match[1];
}

function extractCustomProps(block: string): Record<string, string> {
  const props: Record<string, string> = {};
  for (const m of block.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    props[m[1]] = m[2].trim();
  }
  return props;
}

describe('site accessibility & theme regressions (WCAG 2.2 AA)', () => {
  it('upgrades @mcptoolshop/site-theme to ^2.4.2', () => {
    const pkg = JSON.parse(readSiteFile('package.json')) as {
      dependencies?: Record<string, string>;
    };
    expect(pkg.dependencies?.['@mcptoolshop/site-theme']).toBe('^2.4.2');
  });

  it('enforces SC 1.4.11 border contrast (>= 3:1) in global.css', () => {
    const css = readSiteFile('src/styles/global.css');
    const theme = extractCustomProps(extractCssBlock(css, '@theme'));
    const edge = theme['--color-edge'];
    const edgeInteractive = theme['--color-edge-interactive'];

    expect(edge).toBe('#71717a');
    expect(edgeInteractive).toBe('#71717a');

    expect(contrastRatio(edge, '#09090b')).toBeGreaterThanOrEqual(3);
    expect(contrastRatio(edge, '#18181b')).toBeGreaterThanOrEqual(3);
    expect(contrastRatio(edgeInteractive, '#09090b')).toBeGreaterThanOrEqual(3);
    expect(contrastRatio(edgeInteractive, '#18181b')).toBeGreaterThanOrEqual(3);
  });

  it('enforces SC 2.5.8 target size (>= 24px) and SC 1.4.10 reflow rules in global.css', () => {
    const css = readSiteFile('src/styles/global.css');

    // Target size
    expect(css).toContain('min-height: 24px');
    expect(css).toContain('min-width: 24px');
    expect(css).toMatch(/header\s+a/);
    expect(css).toMatch(/footer\s+a/);
    expect(css).toMatch(/main\s+button/);
    expect(css).toContain('button[data-site-theme-copy]');
    expect(css).toMatch(/header\s+nav\s+a,\s*footer\s+a\s*\{[^}]*display:\s*inline-flex/s);

    // Focused skip link clears header site title (SC 2.5.8)
    expect(css).toContain("body > a[href^='#']:focus");
    expect(css).toContain('position: static !important');
    expect(css).toContain('min-height: 44px');

    // 320px reflow guards
    expect(css).toContain('min-width: 0');
    expect(css).toContain('max-width: 100%');
    expect(css).toContain('flex-wrap: wrap');
    expect(css).toContain('overflow-x: auto');
    expect(css).toContain('overflow-wrap: anywhere');
    expect(css).toContain('div:has(> table)');

    // Focus visible indicators
    expect(css).toMatch(/main pre:focus-visible/);
    expect(css).toMatch(/div:has\(> table\):focus-visible/);
    expect(css).toContain('forced-colors: active');
  });

  it('scopes Starlight dark tokens and defines WCAG 2.2 AA light tokens (SC 1.4.3)', () => {
    const css = readSiteFile('src/styles/starlight-custom.css');

    // No bare `:root {` selector overriding light mode
    expect(css).not.toMatch(/^:root\s*\{/m);

    const dark = extractCustomProps(extractCssBlock(css, ":root:not([data-theme='light'])"));
    const light = extractCustomProps(extractCssBlock(css, ":root[data-theme='light']"));

    // Dark theme contrast
    for (const fg of ['--sl-color-white', '--sl-color-text', '--sl-color-text-accent', '--sl-color-accent', '--sl-color-accent-high']) {
      expect(dark[fg], `dark ${fg}`).toBeDefined();
      expect(contrastRatio(dark[fg], dark['--sl-color-bg']), `dark ${fg} on bg`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(dark[fg], dark['--sl-color-gray-6']), `dark ${fg} on gray-6`).toBeGreaterThanOrEqual(4.5);
    }
    expect(contrastRatio(dark['--sl-color-text-accent'], dark['--sl-color-accent-low'])).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(dark['--sl-color-text-invert'], dark['--sl-color-bg-accent'])).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(dark['--sl-color-gray-5'], dark['--sl-color-bg'])).toBeGreaterThanOrEqual(3);
    expect(contrastRatio(dark['--sl-color-gray-5'], dark['--sl-color-gray-6'])).toBeGreaterThanOrEqual(3);
    // 792ae52a: pin dark inline-code background so raising gray-5 never drops inline code below 4.5:1
    expect(dark['--sl-color-bg-inline-code']).toBeDefined();
    expect(contrastRatio(dark['--sl-color-text'], dark['--sl-color-bg-inline-code'])).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(dark['--sl-color-text-accent'], dark['--sl-color-bg-inline-code'])).toBeGreaterThanOrEqual(4.5);

    // Light theme contrast
    for (const fg of [
      '--sl-color-white',
      '--sl-color-text',
      '--sl-color-gray-1',
      '--sl-color-gray-2',
      '--sl-color-gray-3',
      '--sl-color-text-accent',
      '--sl-color-accent',
      '--sl-color-accent-high',
    ]) {
      expect(light[fg], `light ${fg}`).toBeDefined();
      expect(contrastRatio(light[fg], light['--sl-color-bg']), `light ${fg} on bg`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(light[fg], light['--sl-color-bg-nav']), `light ${fg} on bg-nav`).toBeGreaterThanOrEqual(4.5);
    }
    expect(contrastRatio(light['--sl-color-accent'], light['--sl-color-accent-low'])).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(light['--sl-color-accent-high'], light['--sl-color-accent-low'])).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(light['--sl-color-text-invert'], light['--sl-color-bg-accent'])).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(light['--sl-color-gray-5'], light['--sl-color-bg'])).toBeGreaterThanOrEqual(3);
    expect(contrastRatio(light['--sl-color-gray-5'], light['--sl-color-bg-nav'])).toBeGreaterThanOrEqual(3);

    // Search modal button & interactive Starlight control borders >= 3:1 in both themes (SC 1.4.11)
    expect(css).toMatch(/button\[data-open-modal\]\s*\{[^}]*border-color:\s*#71717a/s);
    expect(css).toContain('mobile-starlight-toc summary');
    expect(css).toContain('.pagination-links a');
    expect(css).toContain('site-search input');
    expect(contrastRatio('#71717a', '#09090b')).toBeGreaterThanOrEqual(3);
    expect(contrastRatio('#71717a', '#ffffff')).toBeGreaterThanOrEqual(3);

    // Focused Starlight skip link clears fixed header site title (SC 2.5.8)
    expect(css).toContain('.sl-skip-link:focus');
    expect(css).toContain('var(--sl-nav-height');
    expect(css).toContain('min-height: 44px');

    // Light-mode linked inline code >= 4.5:1 (SC 1.4.3)
    expect(contrastRatio(light['--sl-color-accent-high'], light['--sl-color-bg-inline-code'])).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(light['--sl-color-white'], '#d4d4d8')).toBeGreaterThanOrEqual(4.5);
    expect(css).toContain(":root[data-theme='light'] .sl-markdown-content a code:not(:where(.not-content *))");
    expect(css).toContain('site-search button[data-open-modal] > kbd');

    // Keyboard scroll focus indicators and table reset
    expect(css).toContain('.st-table-wrap');
    expect(css).toContain('.st-table-wrap:focus-visible');
    expect(css).toContain('display: table;');
    expect(css).toContain('overflow: visible;');
    expect(css).toContain('margin-top: 0;');
    expect(css).toContain(".expressive-code pre[tabindex='0']:focus-visible");
  });

  it('wires Search.astro, MarkdownContent.astro, and expressiveCode plugin (SC 2.1.1 & SC 2.5.3)', () => {
    const astroConfig = readSiteFile('astro.config.mjs');
    expect(astroConfig).toContain("Search: './src/components/Search.astro'");
    expect(astroConfig).toContain("MarkdownContent: './src/components/MarkdownContent.astro'");
    expect(astroConfig).toContain('accessibleCodeBlocksPlugin');
    expect(astroConfig).toContain('el.properties.tabIndex = 0');
    expect(astroConfig).toContain("el.properties.role = 'region'");
    expect(astroConfig).toContain("el.properties['aria-label'] = label");

    const mdContent = readSiteFile('src/components/MarkdownContent.astro');
    expect(mdContent).toContain('@mcptoolshop/site-theme/accessible-tables');
    expect(mdContent).toContain('wrapAccessibleTablesHtml');
    expect(mdContent).toContain('dedupeCodeRegionLabels');

    const search = readSiteFile('src/components/Search.astro');
    expect(search).toContain('@astrojs/starlight/components/Search.astro');
    expect(search).toContain('shortcut.remove()');
    expect(search).toContain('display: none !important;');
    // 1468907c: visible programmatic label for Pagefind search input
    expect(search).toContain('data-st-search-label');
    expect(search).toContain('Search documentation');
    expect(search).toContain('.pagefind-ui__search-input');
  });

  it('adds ResizeObserver keyboard-scroll support to landing page code cards & tables (SC 2.1.1)', () => {
    const index = readSiteFile('src/pages/index.astro');
    expect(index).toContain('ResizeObserver');
    expect(index).toContain("main pre, main div:has(> table), main p.overflow-x-auto");
    expect(index).toContain("el.setAttribute('tabindex', '0')");
    expect(index).toContain("el.setAttribute('role', 'region')");
    expect(index).toContain("el.setAttribute('aria-label'");
    expect(index).toContain("el.removeAttribute('tabindex')");
  });

  it('emits keyboard-accessible code blocks and table wrappers in built dist HTML when present', () => {
    const sampleDoc = resolve(SITE, 'dist/handbook/commands/index.html');
    if (!existsSync(sampleDoc)) return;
    const html = readFileSync(sampleDoc, 'utf8');
    expect(html).toContain('class="st-table-wrap" tabindex="0" role="group"');
    expect(html).toMatch(/<pre\b[^>]*tabindex="0"[^>]*role="region"[^>]*aria-label=/);
    expect(html).toContain('shortcut.remove()');

    // Every code-block region landmark on the page must carry a unique aria-label (SC 1.3.1)
    const labels = [...html.matchAll(/<pre\b[^>]*\brole="region"[^>]*\baria-label="([^"]+)"/gi)].map((m) => m[1]);
    expect(labels.length).toBeGreaterThan(0);
    expect(new Set(labels).size).toBe(labels.length);
  });
});
