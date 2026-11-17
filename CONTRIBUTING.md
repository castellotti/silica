# Contributing to Silica

Thank you for your interest. Silica is at version 0.1, so expect interfaces to change.

## Setup

- Node.js 26 or later (26.0 is the minimum supported version).
- npm (ships with Node.js) and git.

```sh
npm ci
npm run check
```

## Repository layout

```
packages/<name>/        one npm workspace per package, named @castellotti/<name>
  src/                  TypeScript sources (ESM)
  test/                 Vitest tests (*.test.ts)
fixtures/               test data shared by packages; kept byte-exact (Biome skips it)
scripts/                repository maintenance scripts, run directly with Node
.github/                optional CI workflow and the pull request template
```

Dependencies between packages point one way: integrations depend on adapters, adapters depend on
`@castellotti/core`, and `@castellotti/core` depends on nothing and performs no I/O of its own. Its build configuration has no
Node.js types, so an accidental `node:*` import or Node global in core fails `npm run typecheck`.

Eleven packages are published under `@castellotti/` (all but the Claude Code plugin and the Pi
extension, which are `private`) to GitHub Packages, `npm.pkg.github.com`. Packages published from a
private repository are private: only people with access to the repository (or granted access to the
package) can install them, signing in with a classic token that has `read:packages`. They share one version.
A release is made by the `release` workflow, started by hand: it runs the checks, packs every
package, installs the tarballs into an empty project with an empty npm cache and runs the quick
start, and only then, after approval of the `release` environment, publishes the tested
tarballs with the workflow's `GITHUB_TOKEN`. `npm run pack:test` does the pack and clean-install
test locally and publishes nothing. Publishing is switched off until the repository variable
`SILICA_RELEASE_ENABLED` is set to `true`, and the `release` environment does not exist until
release day. GitHub creates a missing environment with no reviewers, so create it and add required
reviewers _before_ setting the variable. Going public later means publishing the same tarballs to npmjs.com instead (an
`NPM_TOKEN`, `--access public`, `--provenance`) and making the repository public; neither is done.

## Scripts

| Script                               | What it does                                                     |
| ------------------------------------ | ---------------------------------------------------------------- |
| `npm run check`                      | Lint, typecheck and test. **This is the merge gate.**            |
| `npm run lint`                       | Biome lint and format check.                                     |
| `npm run format`                     | Apply Biome formatting and safe fixes.                           |
| `npm run typecheck`                  | Type-check every package, including tests, without emitting.     |
| `npm test`                           | Run the Vitest suite once (`npm run test:watch` to watch).       |
| `npm run build`                      | Compile packages to `dist/` with TypeScript project references.  |
| `npm run clean`                      | Remove build output.                                             |
| `npm run bundle -w @castellotti/cli` | Bundle the CLI into one file, `packages/cli/dist/silica.mjs`.    |
| `npm run hooks:install`              | Opt in to a git pre-push hook that runs `npm run check`.         |
| `npm run bench`                      | Score the verification benchmark; writes `bench/RESULTS.md`.     |
| `npm run pack:test`                  | Pack every package and run the quick start from a clean install. |

Remove the hook with `npm run hooks:install -- --remove`. The hook checks your working tree as it
is, including uncommitted changes.

## TypeScript conventions

- ESM only, `strict` mode, and `erasableSyntaxOnly`: no enums, namespaces or parameter properties,
  so sources run unchanged under Node's built-in type stripping.
- Relative imports use the `.ts` extension; the build rewrites them to `.js`.
- Tests import other workspace packages by package name (for example `@castellotti/core`). A custom
  export condition resolves them to their TypeScript sources, so tests and type checking never
  need a build first.
- Runtime dependencies must be pure JavaScript. No native add-ons.

## Making a change

1. Create a branch and make your change, with tests. A rule that verifies something should have
   at least one test that would fail if the rule were removed.
2. Run `npm run check` on your machine until it passes.
3. Open a pull request and fill in the **Local check** section of the template: the command, your
   OS, your Node version and the result. That record is what reviewers rely on.

Hosted CI is a convenience, not a requirement. One Linux job on the minimum Node version runs on
pull requests when GitHub Actions is available. Other operating systems and Node versions run only
when a maintainer starts the workflow manually. No CI result is required to merge, and the project
works the same with Actions disabled.

## Licensing

By contributing you agree that your contributions are licensed under the Apache License 2.0, the
license of this project. Do not copy code from other projects; describe ideas in your own words
and code.
