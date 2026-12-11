# Releasing

This repository has three isolated release tracks:

| Track | Scope | Workflow | Trigger |
|---|---|---|---|
| Library packages | `@searxng-js/searchkit`, `@searxng-js/sex-local`, `@searxng-js/sex-parse`, `@searxng-js/sex-search` | `.github/workflows/release.yml` (`publish-packages`) | Push to `main`, or `workflow_dispatch` with `tag` empty |
| `sex` standalone binary | `apps/sex` (`sex-linux-x64`, `sex-darwin-arm64`) | `.github/workflows/release.yml` (`build` + `publish`) | `v*` tags, or `workflow_dispatch` with `tag` set |
| `@searxng-js/searxng` | `packages/searxng` + platform binary packages | `.github/workflows/searxng-release.yml` | `searxng-v*` tags (or `workflow_dispatch` dry run) |

`packages/searxng` is explicitly excluded from the root library release, version, and bootstrap scripts; see [packages/searxng/docs/internals.md](packages/searxng/docs/internals.md#releasing) for its pipeline.

## Releasing the library packages

1. Bump the package versions you want to release:
   ```sh
   bun run set-version 1.0.2                  # all 4 publishable packages
   bun run set-version 0.2.0 searchkit        # or specific package directory names
   ```
   Internal dependencies in `@searxng-js/sex-search` stay as `workspace:^` ranges in git. `bun pm pack` converts them to real semver ranges, and `scripts/release.ts` verifies that every workspace dependency (including `@searxng-js/searxng`) is already published or scheduled earlier in the same run.

2. Verify the Node build, compatibility tests, tarballs, and dry-run locally:
   ```sh
   bun run build:packages
   bun run test:node
   bun run release --dry-run
   ```

3. Merge to `main`. `.github/workflows/release.yml` runs the `publish-packages` job in the `npm` GitHub environment:
   - Builds `dist/` and runs `bun run test:node`.
   - Publishes any package whose `package.json` version does not exist on npm yet, in dependency order (`@searxng-js/searchkit` before `@searxng-js/sex-search`), using npm Trusted Publishing (OIDC + `--provenance`, no static npm token).
   - Prerelease versions (containing `-`, e.g. `1.0.2-rc.1`) go to the `next` dist-tag; stable versions go to `latest`.
   - Pushes `<name>@<version>` git tags for each published package.
   - If every package version is already on npm, the job exits cleanly as a no-op.

   You can also trigger a CI dry run manually via **Actions -> release -> Run workflow** with `dry_run: true` and `tag` left blank.

## Bootstrapping new packages & npm Trusted Publishing

npm Trusted Publishing can only be configured for packages that already exist on npm, and each trust relationship must point to the exact workflow file (`release.yml`), repository (`AkaraChen/sex`), and GitHub environment (`npm`).

`scripts/bootstrap-npm.ts` automates the one-time setup idempotently:

```sh
bun run bootstrap:npm --dry-run
bun run bootstrap:npm
```

What it does:
1. Publishes a `0.0.0` placeholder for any of the 4 packages not yet on npm, waits until the registry serves it, and marks `0.0.0` deprecated.
2. Checks `npm trust list` on all 4 packages (including `@searxng-js/sex-search`), revokes any stale trust configuration that does not match `AkaraChen/sex` + `release.yml` + `environment: npm`, and runs:
   ```sh
   npm trust github <package> --file release.yml --repo AkaraChen/sex --env npm --allow-publish --yes
   ```

### Credential notes (npm CLI >= 11.15.0)
- `0.0.0` placeholder publishing works with a publish-capable npm token.
- `npm trust` endpoints **reject** Granular Access Tokens that bypass 2FA (`403 Forbidden`). Run `npm login` interactively with an account that has 2FA enabled before running `bun run bootstrap:npm` (or `bun run bootstrap:npm --trust-only`).
- Note that npm expires an unused newly created trust configuration if no CI publish uses it within 2 days.
- Once trusted publishing is verified, consider enabling "Require two-factor authentication and disallow tokens" in each package's npmjs.com settings so only the workflow can publish.
