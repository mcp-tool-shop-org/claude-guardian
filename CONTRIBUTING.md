# Contributing to Claude Guardian

Thank you for your interest in contributing to **Claude Guardian** (`@mcptoolshop/claude-guardian`).

## Development Setup

1. Clone the repository and install dependencies with an exact lockfile install:

   ```bash
   git clone https://github.com/mcp-tool-shop-org/claude-guardian.git
   cd claude-guardian
   npm ci
   ```

2. Build, typecheck, and run the test suite (including property-based fuzz tests):

   ```bash
   npx tsc --noEmit
   npm run build
   npm test
   npm run verify
   ```

3. Run a dependency vulnerability audit:

   ```bash
   npm audit --audit-level=high
   ```

## Coding Standards

- **TypeScript strict mode**: All source files under `src/` must compile cleanly with `npx tsc --noEmit` (`strict: true`).
- **Focused changes**: Keep pull requests scoped to a single fix or feature. Add or update unit and property-based tests in `tests/` for all behavioral changes.
- **Safety invariants**: Claude Guardian is local-only with no telemetry, no remote network calls, and reversible log remediation by default. Respect path-confinement and locking invariants (`withStateLock`, `withBudgetLock`, `validateOutputPath`).
- **Real verification**: Run `npm run verify` locally before opening a pull request. Never weaken or skip existing tests.

## Pull Request Process

1. Fork or branch from `main` using a descriptive branch name (`fix/...`, `feat/...`, `chore/...`).
2. Ensure all CI checks (`build`, `dep-audit`, and CodeQL) pass on your pull request.
3. Keep commit messages clear and concise.

## Security Issues

Do **not** open a public GitHub issue for security vulnerabilities. Report vulnerabilities privately using [GitHub Security Advisories](https://github.com/mcp-tool-shop-org/claude-guardian/security/advisories/new) or see [SECURITY.md](SECURITY.md) for response SLAs.
