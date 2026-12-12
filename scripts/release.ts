// Publishes every publishable library package (explicitly excluding packages/searxng and private packages) whose
// package.json version is not on npm yet.
//
//   bun run release            # publish missing versions (CI: npm trusted publishing via OIDC + provenance)
//   bun run release --dry-run  # pack, validate dependencies, and run npm publish --dry-run
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  exportTargets,
  findNpm,
  isPublished,
  listPublishablePackages,
  listWorkspacePackages,
  ROOT,
  runCaptured,
  runInherited,
} from "./packages.ts";

const dryRun = process.argv.includes("--dry-run");
const ci = process.env.GITHUB_ACTIONS === "true";
const npmBin = findNpm();

const ordered = listPublishablePackages();
const allByName = new Map(listWorkspacePackages().map((pkg) => [pkg.manifest.name, pkg]));

const missing = ordered.filter((pkg) => !isPublished(npmBin, pkg.manifest.name, pkg.manifest.version));
if (missing.length === 0) {
  console.log("Every publishable package's version is already on npm; nothing to do.");
  process.exit(0);
}

for (const pkg of missing) {
  for (const target of exportTargets(pkg.manifest)) {
    if (!existsSync(join(pkg.dir, target))) {
      throw new Error(`${pkg.manifest.name}: missing ${target} — run \`bun run build:packages\` first`);
    }
  }
}

// Verify workspace dependencies that are not published in this run (for example @searxng-js/searxng) are already on npm.
const scheduled = new Set(missing.map((pkg) => pkg.manifest.name));
for (const pkg of missing) {
  const deps = { ...pkg.manifest.dependencies, ...pkg.manifest.peerDependencies };
  for (const [depName, range] of Object.entries(deps)) {
    if (!range.startsWith("workspace:")) continue;
    const target = allByName.get(depName);
    if (!target) throw new Error(`${pkg.manifest.name}: workspace dependency ${depName} not found in packages/`);
    if (scheduled.has(depName)) continue;
    if (!isPublished(npmBin, depName, target.manifest.version)) {
      throw new Error(
        `${pkg.manifest.name} depends on ${depName}@${target.manifest.version} (${range}), which is not published on npm yet`,
      );
    }
  }
}

const ACCEPT = "application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8, */*";

async function resolvesOnRegistry(name: string, version: string): Promise<boolean> {
  try {
    const url = `https://registry.npmjs.org/${name.replace("/", "%2f")}?t=${Date.now()}-${Math.random()}`;
    const res = await fetch(url, {
      headers: { accept: ACCEPT, "cache-control": "no-cache" },
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) return false;
    const doc = (await res.json()) as { versions?: Record<string, unknown> };
    return Boolean(doc.versions?.[version]);
  } catch {
    return false;
  }
}

async function waitForPackage(name: string, version: string, timeoutMs = 600_000): Promise<void> {
  let streak = 0;
  const deadline = Date.now() + timeoutMs;
  while (streak < 2) {
    streak = (await resolvesOnRegistry(name, version)) ? streak + 1 : 0;
    if (streak >= 2) return;
    if (Date.now() > deadline) {
      throw new Error(`${name}@${version} did not become resolvable on npm within ${timeoutMs / 1000}s`);
    }
    console.log(`waiting for ${name}@${version} to propagate on npm...`);
    await new Promise((resolve) => setTimeout(resolve, 10_000));
  }
}

const out = mkdtempSync(join(tmpdir(), "sex-release-"));
const done: string[] = [];
const publishedNow = new Map<string, string>();
try {
  for (const pkg of missing) {
    const { name, version } = pkg.manifest;
    if (!dryRun) {
      const deps = { ...pkg.manifest.dependencies, ...pkg.manifest.peerDependencies };
      for (const [depName, range] of Object.entries(deps)) {
        if (!range.startsWith("workspace:")) continue;
        const justVersion = publishedNow.get(depName);
        if (justVersion) await waitForPackage(depName, justVersion);
      }
    }

    const before = new Set(readdirSync(out));
    const pack = runCaptured("bun", ["pm", "pack", "--destination", out], pkg.dir);
    if (pack.code !== 0) throw new Error(`bun pm pack failed for ${name}:\n${pack.stdout}\n${pack.stderr}`);
    const tarball = readdirSync(out).find((file) => file.endsWith(".tgz") && !before.has(file));
    if (!tarball) throw new Error(`bun pm pack wrote no tarball for ${name}`);
    const tgzPath = join(out, tarball);

    const packedPkg = runCaptured("tar", ["-xOzf", tgzPath, "package/package.json"]);
    if (packedPkg.code !== 0) throw new Error(`Failed to inspect packed manifest for ${name}:\n${packedPkg.stderr}`);
    const packed = JSON.parse(packedPkg.stdout) as {
      dependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
    };
    for (const [dep, range] of Object.entries({ ...packed.dependencies, ...packed.peerDependencies })) {
      if (range.startsWith("workspace:")) {
        throw new Error(`${name} packed tarball still has unresolved workspace dependency ${dep}: ${range}`);
      }
    }

    const tag = version.includes("-") ? "next" : "latest";
    const args = ["publish", tgzPath, "--access", "public", "--tag", tag];
    if (ci && !dryRun) args.push("--provenance");
    if (dryRun) args.push("--dry-run");
    console.log(`${dryRun ? "[dry run] " : ""}publishing ${name}@${version} (tag ${tag})`);
    const code = runInherited(npmBin, args, ROOT);
    if (code !== 0) throw new Error(`npm publish failed for ${name}@${version}`);
    done.push(`${name}@${version}`);
    publishedNow.set(name, version);
  }
} finally {
  rmSync(out, { recursive: true, force: true });
}

if (ci && !dryRun && done.length > 0) {
  const created: string[] = [];
  for (const tag of done) {
    const exists = runCaptured("git", ["rev-parse", "-q", "--verify", `refs/tags/${tag}`], ROOT);
    if (exists.code === 0) continue;
    const tagged = runCaptured("git", ["tag", tag], ROOT);
    if (tagged.code === 0) created.push(tag);
    else console.warn(`could not tag ${tag}: ${tagged.stderr}`);
  }
  if (created.length > 0) {
    const pushed = runCaptured("git", ["push", "origin", ...created.map((tag) => `refs/tags/${tag}`)], ROOT);
    if (pushed.code !== 0) console.warn(`could not push tags: ${pushed.stderr}`);
  }
}

console.log(`${dryRun ? "would publish" : "published"}: ${done.join(", ")}`);
