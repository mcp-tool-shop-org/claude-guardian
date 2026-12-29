# claude-guardian: how it works

Mapped at 2026-12-29 from commit 320bc6c by Atlas 1.28.0.

## What this is

7 parts, mostly Markdown (76 files); code in TypeScript (46), Astro (3), CSS (2) and JavaScript (1). Work enters through 6 doors; CI and Release each reach 2 parts, and CI is followed because a pull request goes through it. It publishes to npm. It deploys a site to GitHub Pages. People run claude-guardian.

## What changed since 2026-12-05 (bd328c8)

- Deploy site to GitHub Pages now also starts on a pull request to main touching 2 paths.
- OpenSSF Scorecard (.github/workflows/scorecard.yml) is a new door. It starts on a `branch_protection_rule` event; on a schedule (`37 15 * * 4`), Thursday at 15:37 UTC; or by hand. It runs no file this map can see.
- package.json is now also read by tests/site-a11y.test.ts.
- site/ is now read by tests/site-a11y.test.ts.
- 7 files added and 29 changed content, across 5 parts.

## What comes in

1. **CI.** On a pull request; on a push to main touching 11 paths; or by hand. Runs tests/; builds src/.
2. **Release.** When a tag matching `v*` is pushed; or by hand. Runs tests/; builds src/.
3. **Deploy site to GitHub Pages.** On a pull request to main touching 2 paths; on a push to main touching 2 paths; or by hand. Runs site/astro.config.mjs and site/src/.
4. **Dogfood.** On a push to main touching 3 paths; or by hand. On main, it runs src/cli.ts; builds src/.
5. **OpenSSF Scorecard.** On a `branch_protection_rule` event; on a schedule (`37 15 * * 4`), Thursday at 15:37 UTC; or by hand. Runs no file this map can see.
6. **claude-guardian** (a command people run). Runs src/cli.ts.

## What happens through CI

1. The workflow runs tests/ in tests; it builds src/ in src.
2. It uploads coverage to Codecov.

## Who reads the results

CI writes nothing this map can see.

## The other doors

**Release** runs tests/, builds src/, publishes to npm, and creates a GitHub release.

**Deploy site to GitHub Pages** runs site/astro.config.mjs and site/src/, and deploys the site on a push to main or by hand.

**Dogfood** runs src/cli.ts on main and sends a dispatch to dogfood-lab/testing-os on main.

**OpenSSF Scorecard** runs no file this map can see and uploads a SARIF report to code scanning.

**claude-guardian** (a command people run) runs src/cli.ts.

## What breaks what

- **src** is imported only from tests, by 1 part (tests), and sits on the path of 4 doors.
- **tests** is imported by no other part and sits on the path of 2 doors.

## What tends to change together

No two source files changed together often enough to name.

Window: 180 days; a pair counts from 3 shared commits, since 0 source files reach 10 revisions; the floor rises to 10 when 25 do.

## What no test touches

Every code part is imported by at least one test.

## Written but never read

No place this map can see is written, so none goes unread.

## Helpers that look duplicated

No two parts export a helper that looks alike.

## Generated, never hand-edited

Nothing in this repository writes to a tracked place this map can see.

## Hand-authored

People write .claude/, .github/, docs/, the repository root and site/; 1 write with a path built at run time may land here.

## Where to start

.github/workflows/ci.yml → src/cli.ts → src/log-manager.ts → src/defaults.ts → src/types.ts

Read those in order to follow one pull request end to end.

## What this map cannot see

- 1 import could not be resolved: `src/mcp-server.ts` imports `zod`, which is not declared.
- 1 write and 1 read use paths built at run time and are not named here.
- 14 writes and 13 reads go to the home directory (.claude-guardian/ and .claude/), not to this repository.
- 5 writes and 17 reads go to a path their caller passes, not to this repository.
- 2 writes and 2 reads go to the home directory (.claude-guardian/ and .claude/) or a path their caller passes, not to this repository.
- 1 read goes to the directory the command is run in (package.json), not to this repository.
- 6 commands are built at run time and not followed.
- Statistics confidence is low: fewer than 25 source files reach 10 revisions in the window.

Regenerate with `npx --yes @dogfood-lab/atlas map`.
