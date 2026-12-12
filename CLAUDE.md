# sex

Firecrawl v2 API, self-hosted: **firecrawl-local** (Rust child process) scrapes, **SearXNG** searches, and sex is the
thin layer in front (HTTP, MCP, CLI, warnings). The `apps/sex` binary is Bun-only; all `packages/*` libraries support
Node (>= 20.3) and Bun.

## Layout

- `packages/local` (`@searxng-js/sex-local`) — the **only** module that knows firecrawl-local exists. `host.ts`
  spawns the binary (`serve --host --port --token`, waits for `/health`, `setpriv --pdeathsig TERM` on Linux,
  SIGTERM→SIGKILL on stop), `resolveBinary` (explicit path → embedded via `registerEmbedded` → `PATH`), `client.ts`
  (HTTP via ky, error mapping, one timeout per call that a caller deadline only shortens), `service.ts` (lazy
  start, restart after exit, 3 failures/60 s → 30 s cooldown). Forced `FIRECRAWL_CLOUD=off`. No egress code: SSRF
  is firecrawl-local's `guard.rs`.
- `packages/searchkit` (`@searxng-js/searchkit`) — a fork of Belweave/searchSDK (MIT, forked at rev `05f9324`;
  attribution and the change log live in its `NOTICE`). The normalized `SearchProvider` contract, thirteen provider
  adapters, and `createSearch` — explicit fallback and two time budgets, ~100 lines, no cache/dedup/batch. The code
  is ours: it evolves to serve sex, upstream is a reference. Adopt upstream work by cherry-picking and noting the
  revision.
- `packages/searxng` (`@searxng-js/searxng`) — SearXNG as a Nuitka onefile binary plus the typed JS client that
  starts it (`startServer`, `createClient`, `resolveBinary`). Imported from AkaraChen/searxng (archived) with its
  history via `git subtree`. The package root is the MIT client (`src/`, `test/`, `README.md` = the npm README);
  beside it, AGPL-3.0 (text in `nuitka/LICENSE`): `nuitka/` (Python 3.13 + Nuitka build, plugins, `settings.yml`,
  `smoke.py`, `third-party-licenses/`), `scripts/` (assemble/pack/install-test/publish helpers, bootstrap of npm
  trusted publishing) and `docs/` (user README in English and Chinese, `internals.md`). The binary ships as
  `@searxng-js/linux-x64`, `darwin-arm64`, `win32-x64`. `optionalDependencies` pin the last *published* platform
  packages: sex installs, tests and embeds those and never builds SearXNG; `scripts/pack.ts` rewrites the pins to
  the release version in the tarball. After a searxng release, bump the pins.
- `packages/search` (`@searxng-js/sex-search`) — `Searxng` (managed child via `@searxng-js/searxng`, or an external
  URL) and `searchWeb` (Firecrawl v2 search shape: `web`/`news`/`images`, categories, `tbs`, domains; one SearXNG
  query per `includeDomain`, because SearXNG cannot OR `site:`). Also the chain: `SearchBackend`, `SearxngBackend`,
  `ProviderBackend` (Firecrawl shape in/out over one searchkit provider; what the normalized contract cannot carry
  is refused with a warning), `SearchChain` (only transient failures move on) and the explicit `withSearxngFallback`.
- `packages/parse` (`@searxng-js/sex-parse`) — `/v2/parse` without a fork: the bytes go to the **here-docs** CLI on
  stdin (`- --filename <name> --json`), its `{ markdown, warnings }` comes back. One process per file, so the native
  OCR engines stay out of sex's process. Not bundled: `SEX_PARSE_PATH`, else `here-docs` on PATH, else 503.
- `apps/sex` — `config.ts` (env only; `SEX_SEARCH_PROVIDER` chain + `SEX_SEARCH_<ID>_KEY`), `engine.ts`
  (`scrape`: filter formats/options with a warning, then delegate; `search`: the chain with SearXNG appended as
  the app-side fallback unless `!searxng`; `parse`: here-docs; map/crawl/batch: pass-through), `http.ts` (Hono,
  `/v2/*`; search responses carry `provider`), `mcp.ts` (`web_fetch`, `web_search` over stdio), `cli.ts`,
  `scripts/build.ts`.

Packages compile `dist/` (ESM `.js` + `.d.ts` via `tsc -p tsconfig.build.json`) for npm/Node (`types` and `default`
export conditions) while keeping the `bun` condition pointed at `./src/*.ts`, so Bun development and `bun run build`
(→ `dist/sex`) run directly against TypeScript sources.

## Commands

- `bun install`
- `bun run dev` — `apps/sex/src/cli.ts serve`
- `bun run test` — `bun test ./packages ./apps` (mock HTTP servers; no Rust, Chrome or SearXNG needed)
- `bun run check` — `tsc --noEmit` (root `tsconfig.json` maps all `@searxng-js/*` packages to `src/` via `paths`, so no pre-build is needed)
- `bun run build` — `dist/sex`; `SEX_TARGET=bun-linux-x64` picks the platform,
  `SEX_LOCAL_BINARY=/path/to/firecrawl-local` embeds the binary
- `bun run build:packages` — compiles `dist/` for all packages with `tsconfig.build.json` in dependency order
- `bun run test:node` — runs Node 24 compatibility tests (`scripts/node-compat.test.mjs`) against `dist/` and validates `bun pm pack` tarballs
- `bun run set-version <semver> [dir ...]` — bumps versions on the 4 publishable library packages (excludes `packages/searxng`)
- `bun run release [--dry-run]` — publishes missing library package versions to npm (excludes `packages/searxng`)
- `bun run bootstrap:npm [--dry-run]` — one-time `0.0.0` placeholder publish/deprecate and `npm trust github` setup for the 4 library packages
- `bun run lint` / `bun run format` — Biome
- `packages/searxng`: `bun run check|test|build` there (its own NodeNext `tsconfig.json`; `build` emits the npm
  `dist/`). Real-binary tests: `SEARXNG_BINARY=/path/to/searxng bun test` (skipped otherwise).
  Binary: `cd packages/searxng/nuitka && python build.py fetch && python build.py build && python smoke.py`.
- CI: `.github/workflows/ci.yml` runs `test` (Bun check, lint, test, build, `./dist/sex version`) and `packages-node`
  (Node 24 `build:packages`, `test:node`, `release --dry-run`). Release: `.github/workflows/release.yml` isolates two flows:
  1. `v*` tags (or `workflow_dispatch` with `tag`): `build` + `publish` jobs build `sex-linux-x64` and `sex-darwin-arm64`
     with SHA-256 files on native runners (only those two platforms have a prebuilt SearXNG) and embed upstream
     `firecrawl-local` (`cargo install firecrawl-local --version $FIRECRAWL_LOCAL_VERSION`).
  2. `main` pushes (or `workflow_dispatch` without `tag`, optionally `dry_run: true`): `publish-packages` job publishes
     the 4 library packages (`searchkit`, `local`, `parse`, `search`) in `environment: npm` via npm trusted publishing
     (OIDC + `--provenance`, no token, skips already-published versions, pushes `<name>@<version>` git tags).
- searxng CI/release: `searxng-ci.yml` runs on changes under `packages/searxng/**` (client against no platform
  package, Nuitka build + smoke + client tests on linux/macOS/Windows). `searxng-release.yml` runs on
  **`searxng-v<version>`** tags (must equal `packages/searxng/package.json`'s version; `-pre.N` → dist-tag `pre` and
  a GitHub prerelease; already-published versions are skipped): build → assemble → pack → install test on 3 OS × npm/bun
  → publish platform packages, then the main one, via npm trusted publishing (OIDC, environment `npm`, no token).
  Started by hand it is a dry run. npm trusts the workflow **by file name**: renaming it needs every package's
  trusted publisher on npmjs.com updated. Never tag searxng releases `v*` — that is sex's release.

## Rules

- **App is Bun-only; library packages support Node + Bun.** Keep `apps/sex` Bun-only (`Bun.serve`, `Bun.file`,
  single-file `bun build --compile`). All `packages/*` libraries (`searchkit`, `local`, `parse`, `search`, `searxng`)
  must use standard Node APIs in `src/` (no `Bun.*` or `bun:*` calls), support Node (>= 20.3) and Bun, and build
  `dist/` via `tsc -p tsconfig.build.json`. `packages/searxng` keeps its own Python/Nuitka build and
  `searxng-release.yml` (`searxng-v*`) pipeline and is explicitly excluded from root release/version/bootstrap scripts;
  nothing outside `packages/searxng` touches Python.
- **One seam.** Nothing outside `packages/local` may import `firecrawl-local` details or fetch its routes. A second
  scraper is a new implementation of that package, not an `if` in the app.
- **Parse is a subprocess, not a fork.** `/v2/parse` goes through `packages/parse` → the `here-docs` CLI. Never import
  here-docs into sex (its native engines cannot load from a compiled binary) and never add a parse route to the
  firecrawl-local fork.
- **Refused, not ignored.** Options and formats firecrawl-local cannot honour are deleted from the request and named
  in `data.warning` (`engine.ts` `IGNORED`, `LOCAL_FORMATS`). Add new ones there.
- **Outbound HTTP is ky's job.** Both transport clients (`packages/local`'s `client.ts`, searchkit's `jsonRequest`)
  run on ky instances whose hooks do the cross-cutting work — auth header in `beforeRequest`, error classification
  in `beforeError` — so call sites stay failure-free. Do not hand-roll fetch mechanics again.
- **Self-hosted.** `FIRECRAWL_CLOUD=off` is set by `LocalService` and is not configurable. No URL goes to Firecrawl.
- **Warnings travel.** A partial result carries `warning`; errors map in `apps/sex/src/errors.ts` (sidecar 4xx passes
  through, 5xx/401/403 → 502, unreachable → 503, timeout → 504).
- Timeouts cross `packages/local` as `CallTime` (`signal` + `deadlineAt`), never as a duration string.
- **No fork.** Upstream `firecrawl-local` is pinned by version and never patched. Its network policy is one boolean
  (`SEX_ALLOW_PRIVATE` → `--allow-private`), matching upstream: do not add an allowlist. Its reqwest fetches honour
  `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY` by default; Chrome does not (upstream puts it behind its own loopback
  SOCKS5 guard proxy), so there is no browser proxy and no stealth retry.
- **AGPL.** firecrawl-local runs as a separate process: never link the crate, never copy its source here, and the
  binary a release embeds is an unmodified `cargo install` of the pinned version.
- **searchkit is a fork, ours to change.** MIT attribution stays in its `LICENSE` and `NOTICE`, with the
  forked-from revision pinned there; evolve the code as sex needs and record notable changes in `NOTICE`.
  Only `packages/search` imports it.
- **The search chain has one output shape.** Every backend answers the Firecrawl v2 `SearchData`; searchkit's
  normalized `SearchResult` never escapes `ProviderBackend`, and fields a provider cannot honour surface as
  `warning`, never as silence. Falling back is a library-level explicit act (`withSearxngFallback`); the app
  layer decides to make it the default.

## Gotchas

- `/v2/parse` is not firecrawl-local's: it spawns the `here-docs` CLI. Without that binary the route is a 503
  `PARSE_UNAVAILABLE`; tests use a stub script.
- firecrawl-local needs a Chrome/Chromium on the machine for JavaScript pages; `SEX_CHROME_PATH` overrides the search.
- Crawl and batch are in firecrawl-local's memory and disappear after an hour.
- `includeDomains` costs one query per domain, capped at 5 with a warning.
- A provider backend answers web only: `sources=news/images`, `categories`, `tbs`, `lang`, `safe` are dropped
  with a warning, `limit` is capped at 20. Only the SearXNG backend is full-capability, which is why it is the
  appended fallback. A chain moves to the next backend on transient failures only — auth, invalid request and
  an empty result never do.
- Logs are JSON lines on stderr; stdout is CLI output only.
