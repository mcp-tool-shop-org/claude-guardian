// @ts-check
import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';
import tailwindcss from '@tailwindcss/vite';

/**
 * Recursively walk a HAST node tree and invoke `visitor` on element nodes.
 * @param {any} node
 * @param {(el: any) => void} visitor
 */
function walkHast(node, visitor) {
  if (!node || typeof node !== 'object') return;
  if (node.type === 'element') {
    visitor(node);
  }
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      walkHast(child, visitor);
    }
  }
}

/**
 * Expressive Code plugin that emits static keyboard-focusable region attributes
 * on rendered `<pre>` code blocks for WCAG 2.2 SC 2.1.1 compliance.
 */
const accessibleCodeBlocksPlugin = {
  name: 'accessible-code-blocks',
  hooks: {
    /** @param {{ codeBlock: { language?: string }; renderData: { blockAst: any } }} ctx */
    postprocessRenderedBlock({ codeBlock, renderData }) {
      const lang = (codeBlock?.language || '').trim();
      const label = lang && lang !== 'plaintext' && lang !== 'text'
        ? `${lang} code block`
        : 'code block';
      walkHast(renderData.blockAst, (el) => {
        if (el.tagName === 'pre') {
          el.properties = el.properties || {};
          el.properties.tabIndex = 0;
          el.properties.role = 'region';
          el.properties['aria-label'] = label;
        }
      });
    },
  },
};

// https://astro.build/config
export default defineConfig({
  site: 'https://mcp-tool-shop-org.github.io',
  base: '/claude-guardian',
  integrations: [
    starlight({
      title: 'claude-guardian',
      description: 'claude-guardian handbook',
      social: [
        { icon: 'github', label: 'GitHub', href: 'https://github.com/mcp-tool-shop-org/claude-guardian' },
      ],
      sidebar: [
        {
          label: 'Handbook',
          items: [{ autogenerate: { directory: 'handbook' } }],
        },
      ],
      components: {
        Search: './src/components/Search.astro',
        MarkdownContent: './src/components/MarkdownContent.astro',
      },
      expressiveCode: {
        plugins: [accessibleCodeBlocksPlugin],
      },
      customCss: ['./src/styles/starlight-custom.css'],
      disable404Route: true,
    }),
  ],
  vite: {
    plugins: [tailwindcss()],
  },
});
