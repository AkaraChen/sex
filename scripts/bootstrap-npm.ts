/**
 * Idempotent bootstrap of npm packages and npm Trusted Publishing (OIDC) for the 4 monorepo library packages
 * (explicitly excluding packages/searxng, which has its own bootstrap and workflow):
 *
 *   bun run bootstrap:npm [--dry-run] [--placeholders-only] [--trust-only] [--otp <code>]
 *
 * 1. For any package not yet on npm, publishes a placeholder 0.0.0, waits until the registry serves it, and deprecates it.
 * 2. Configures npm Trusted Publishing (`npm trust github`) pointing to AkaraChen/sex, `.github/workflows/release.yml`,
 *    and GitHub environment `npm` (`--allow-publish`). Replaces stale trust configurations that do not match.
 *
 * Requirements:
 * - npm >= 11.15.0 logged in as an owner/maintainer with 2FA enabled.
 * - Placeholder publishing works with a publish-scoped token, whereas `npm trust` endpoints require an interactive
 *   `npm login` session with 2FA (npm rejects Granular Access Tokens that bypass 2FA).
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  findNpm,
  listPublishablePackages,
  RELEASE_ENVIRONMENT,
  RELEASE_WORKFLOW,
  REPOSITORY,
  REPOSITORY_URL,
  runCaptured,
  runInherited,
} from "./packages.ts";

const PLACEHOLDER = "0.0.0";
const DEPRECATION = "Placeholder for npm trusted publishing setup; install the latest published version instead.";

const { values } = parseArgs({
  options: {
    "dry-run": { type: "boolean", default: false },
    "placeholders-only": { type: "boolean", default: false },
    "trust-only": { type: "boolean", default: false },
    otp: { type: "string" },
  },
  strict: true,
  allowPositionals: false,
});

const otpArgs = values.otp ? [`--otp=${values.otp}`] : [];

if (values["placeholders-only"] && values["trust-only"]) {
  fail("--placeholders-only and --trust-only cannot be combined");
}

function log(message: string): void {
  console.log(`[bootstrap-npm] ${message}`);
}

function fail(message: string): never {
  console.error(`[bootstrap-npm] error: ${message}`);
  process.exit(1);
}

const npmBin = findNpm();
const versionRes = runCaptured(npmBin, ["--version"]);
if (versionRes.code !== 0) fail(`failed to check npm version: ${versionRes.stderr}`);
const npmVersion = versionRes.stdout.trim();
const [major = 0, minor = 0] = npmVersion.split(".").map(Number);
if (major < 11 || (major === 11 && minor < 15)) {
  fail(`npm ${npmVersion} is too old; run npm install -g npm@^11.15.0`);
}

const packages = listPublishablePackages();
const dryRun = values["dry-run"];

if (!dryRun) {
  const whoami = runCaptured(npmBin, ["whoami"]);
  if (whoami.code !== 0) fail("not logged in to npm; run `npm login` first");
  log(`npm user: ${whoami.stdout.trim()}`);
} else {
  const whoami = runCaptured(npmBin, ["whoami"]);
  log(`npm user: ${whoami.code === 0 ? whoami.stdout.trim() : "(not logged in; continuing dry-run)"}`);
}

function scopePackages(scope: string): string[] {
  const res = runCaptured(npmBin, ["access", "list", "packages", scope, "--json"]);
  if (res.code !== 0) return [];
  try {
    return Object.keys(JSON.parse(res.stdout || "{}") as Record<string, string>);
  } catch {
    return [];
  }
}

async function packument(name: string): Promise<{ versions?: Record<string, { deprecated?: string }> } | undefined> {
  const res = await fetch(`https://registry.npmjs.org/${name.replace("/", "%2f")}?t=${Date.now()}`, {
    headers: { "cache-control": "no-cache" },
    signal: AbortSignal.timeout(30_000),
  }).catch(() => undefined);
  return res?.ok ? ((await res.json()) as { versions?: Record<string, { deprecated?: string }> }) : undefined;
}

async function waitServed(name: string): Promise<NonNullable<Awaited<ReturnType<typeof packument>>>> {
  const deadline = Date.now() + 30 * 60_000;
  for (;;) {
    const doc = await packument(name);
    if (doc) return doc;
    if (Date.now() > deadline) {
      fail(`${name} is still not served by the registry after 30 minutes; run this script again later`);
    }
    log(`waiting for the registry to serve ${name}...`);
    await new Promise((resolve) => setTimeout(resolve, 15_000));
  }
}

interface TrustEntry {
  id?: string;
  type?: string;
  file?: string;
  repository?: string;
  environment?: string;
  permissions?: string[];
}

/** `npm trust list --json` prints empty, a JSON array, a JSON object, or concatenated JSON objects. */
function parseTrustEntries(raw: string): TrustEntry[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return Array.isArray(parsed) ? (parsed as TrustEntry[]) : [parsed as TrustEntry];
  } catch {
    const entries: TrustEntry[] = [];
    let depth = 0;
    let start = -1;
    let inString = false;
    let escaped = false;
    for (let i = 0; i < trimmed.length; i++) {
      const ch = trimmed[i]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === "{") {
        if (depth === 0) start = i;
        depth++;
      } else if (ch === "}") {
        depth--;
        if (depth === 0 && start !== -1) {
          entries.push(JSON.parse(trimmed.slice(start, i + 1)) as TrustEntry);
          start = -1;
        }
      }
    }
    return entries;
  }
}

function matchesDesiredTrust(entry: TrustEntry): boolean {
  return (
    entry.type === "github" &&
    entry.repository === REPOSITORY &&
    entry.file === RELEASE_WORKFLOW &&
    entry.environment === RELEASE_ENVIRONMENT &&
    Array.isArray(entry.permissions) &&
    entry.permissions.includes("createPackage")
  );
}

const scope = packages[0]?.manifest.name.split("/")[0] ?? "@searxng-js";
const inScope = dryRun ? [] : scopePackages(scope);
const missing: typeof packages = [];
for (const pkg of packages) {
  const name = pkg.manifest.name;
  const known = inScope.includes(name) || Boolean(await packument(name));
  if (!known) missing.push(pkg);
}

log(`target packages: ${packages.map((p) => p.manifest.name).join(", ")}`);
log(`not on npm yet: ${missing.map((p) => p.manifest.name).join(", ") || "none"}`);

const tempDir = await mkdtemp(join(tmpdir(), "sex-npm-bootstrap-"));
try {
  if (!values["trust-only"]) {
    if (dryRun) {
      for (const pkg of missing) {
        log(`[dry-run] would publish ${pkg.manifest.name}@${PLACEHOLDER} and deprecate it`);
      }
      for (const pkg of packages) {
        log(`[dry-run] would deprecate ${pkg.manifest.name}@${PLACEHOLDER} if served and un-deprecated`);
      }
    } else {
      for (const pkg of missing) {
        const pkgDir = join(tempDir, pkg.dirName);
        await mkdir(pkgDir);
        const manifest = {
          name: pkg.manifest.name,
          version: PLACEHOLDER,
          description: DEPRECATION,
          license: pkg.manifest.license ?? "MIT",
          repository: {
            type: "git",
            url: REPOSITORY_URL,
            directory: `packages/${pkg.dirName}`,
          },
        };
        await writeFile(join(pkgDir, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
        await writeFile(
          join(pkgDir, "README.md"),
          `# ${pkg.manifest.name}\n\n${DEPRECATION}\n\nSee https://github.com/${REPOSITORY}.\n`,
        );
        log(`publishing placeholder ${pkg.manifest.name}@${PLACEHOLDER}`);
        const code = runInherited(npmBin, ["publish", pkgDir, "--access", "public"]);
        if (code !== 0) fail(`failed to publish ${pkg.manifest.name}@${PLACEHOLDER}`);
      }

      for (const pkg of packages) {
        const doc = await waitServed(pkg.manifest.name);
        const placeholder = doc.versions?.[PLACEHOLDER];
        if (placeholder && !placeholder.deprecated) {
          log(`deprecating ${pkg.manifest.name}@${PLACEHOLDER}`);
          const code = runInherited(npmBin, ["deprecate", `${pkg.manifest.name}@${PLACEHOLDER}`, DEPRECATION]);
          if (code !== 0) fail(`failed to deprecate ${pkg.manifest.name}@${PLACEHOLDER}`);
        }
      }
    }
  }

  if (!values["placeholders-only"]) {
    if (dryRun) {
      for (const pkg of packages) {
        log(
          `[dry-run] would ensure trust for ${pkg.manifest.name} -> ${REPOSITORY} ${RELEASE_WORKFLOW} (environment ${RELEASE_ENVIRONMENT}, allow-publish)`,
        );
      }
    } else {
      for (const [index, pkg] of packages.entries()) {
        const name = pkg.manifest.name;
        let listRes = runCaptured(npmBin, ["trust", "list", name, "--json", ...otpArgs]);
        let combined = `${listRes.stdout}\n${listRes.stderr}`;
        if (listRes.code !== 0 && /EOTP|one-time password/i.test(combined)) {
          if (process.stdin.isTTY && process.stdout.isTTY) {
            log(
              `2FA confirmation required for ${name}; check "Skip 2FA for the next 5 minutes" in the browser prompt.`,
            );
            const interactiveCode = runInherited(npmBin, ["trust", "list", name]);
            if (interactiveCode !== 0) fail(`failed 2FA confirmation for ${name}`);
            listRes = runCaptured(npmBin, ["trust", "list", name, "--json", ...otpArgs]);
            combined = `${listRes.stdout}\n${listRes.stderr}`;
          } else {
            let authUrl: string | undefined;
            try {
              const parsed = JSON.parse(listRes.stdout) as { error?: { authUrl?: string } };
              authUrl = parsed.error?.authUrl;
            } catch {
              // ignore non-JSON stdout
            }
            fail(
              `2FA (EOTP) required for ${name}.${authUrl ? ` Authenticate at ${authUrl} or pass --otp=<code>.` : " Run interactively in a TTY or pass --otp=<code>."}`,
            );
          }
        }
        if (listRes.code !== 0) {
          if (/E403|403 Forbidden/i.test(combined)) {
            fail(
              `npm trust endpoints returned 403 for ${name}. Granular Access Tokens that bypass 2FA cannot manage Trusted Publishing; log in interactively with \`npm login\` (with 2FA) and re-run \`bun run bootstrap:npm --trust-only\`.`,
            );
          }
          if (!/E404|404 Not Found/i.test(combined)) {
            fail(`npm trust list failed for ${name}:\n${combined}`);
          }
        }

        const existing = listRes.code === 0 ? parseTrustEntries(listRes.stdout) : [];
        if (existing.length === 1 && existing[0] && matchesDesiredTrust(existing[0])) {
          log(
            `${name} already trusts ${REPOSITORY} ${RELEASE_WORKFLOW} (environment ${RELEASE_ENVIRONMENT}), skipping`,
          );
          continue;
        }

        for (const entry of existing) {
          if (!entry.id) continue;
          log(`revoking mismatched trust configuration ${entry.id} on ${name}`);
          const revokeCode = runInherited(npmBin, ["trust", "revoke", name, "--id", entry.id, ...otpArgs]);
          if (revokeCode !== 0) fail(`failed to revoke trust ${entry.id} on ${name}`);
        }

        log(`configuring trust for ${name} -> ${REPOSITORY} ${RELEASE_WORKFLOW} (environment ${RELEASE_ENVIRONMENT})`);
        const trustCode = runInherited(npmBin, [
          "trust",
          "github",
          name,
          "--file",
          RELEASE_WORKFLOW,
          "--repo",
          REPOSITORY,
          "--env",
          RELEASE_ENVIRONMENT,
          "--allow-publish",
          "--yes",
          ...otpArgs,
        ]);
        if (trustCode !== 0) fail(`failed to configure trusted publishing for ${name}`);

        if (index < packages.length - 1) {
          await new Promise((resolve) => setTimeout(resolve, 2_000));
        }
      }
    }
  }
} finally {
  await rm(tempDir, { recursive: true, force: true });
}
