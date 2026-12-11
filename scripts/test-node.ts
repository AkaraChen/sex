// Runs Node 24 compatibility tests against the built dist/ outputs and verifies packed npm tarballs.
//
//   bun run build:packages && bun run test:node
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EXCLUDED_PUBLISH_DIRS,
  EXCLUDED_PUBLISH_NAMES,
  exportTargets,
  listBuildablePackages,
  listPublishablePackages,
  ROOT,
  runCaptured,
  runInherited,
} from "./packages.ts";

for (const pkg of listBuildablePackages()) {
  for (const target of exportTargets(pkg.manifest)) {
    if (!existsSync(join(pkg.dir, target))) {
      console.error(
        `Missing built artifact ${target} in packages/${pkg.dirName}; run \`bun run build:packages\` first`,
      );
      process.exit(1);
    }
  }
}

const testCode = runInherited("node", ["--test", join(ROOT, "scripts", "node-compat.test.mjs")], ROOT);
if (testCode !== 0) process.exit(testCode);

const publishable = listPublishablePackages();
assert.ok(
  publishable.every((pkg) => !EXCLUDED_PUBLISH_DIRS.has(pkg.dirName) && !EXCLUDED_PUBLISH_NAMES.has(pkg.manifest.name)),
  "packages/searxng must be excluded from publishable packages",
);
assert.deepEqual(publishable.map((pkg) => pkg.dirName).sort(), ["local", "parse", "search", "searchkit"]);

const packDir = mkdtempSync(join(tmpdir(), "sex-pack-check-"));
try {
  for (const pkg of publishable) {
    const before = new Set(readdirSync(packDir));
    const pack = runCaptured("bun", ["pm", "pack", "--destination", packDir], pkg.dir);
    if (pack.code !== 0) {
      throw new Error(`bun pm pack failed for ${pkg.manifest.name}:\n${pack.stdout}\n${pack.stderr}`);
    }
    const tarball = readdirSync(packDir).find((file) => file.endsWith(".tgz") && !before.has(file));
    if (!tarball) throw new Error(`bun pm pack wrote no tarball for ${pkg.manifest.name}`);
    const tgzPath = join(packDir, tarball);

    const list = runCaptured("tar", ["-tzf", tgzPath]);
    if (list.code !== 0) throw new Error(`tar -tzf failed for ${tarball}:\n${list.stderr}`);
    const entries = new Set(list.stdout.split("\n").map((line) => line.trim()));

    const required = [
      "package/package.json",
      "package/LICENSE",
      "package/README.md",
      ...exportTargets(pkg.manifest).map((target) => `package/${target.replace(/^\.\//, "")}`),
    ];
    if (pkg.dirName === "searchkit") required.push("package/NOTICE");
    for (const file of required) {
      assert.ok(entries.has(file), `${pkg.manifest.name} tarball is missing ${file}`);
    }

    const pkgJsonOut = runCaptured("tar", ["-xOzf", tgzPath, "package/package.json"]);
    if (pkgJsonOut.code !== 0) throw new Error(`tar -xOzf failed for ${tarball}:\n${pkgJsonOut.stderr}`);
    const packedManifest = JSON.parse(pkgJsonOut.stdout) as {
      private?: boolean;
      dependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
    };
    assert.notEqual(packedManifest.private, true, `${pkg.manifest.name} packed manifest must not be private`);

    for (const section of ["dependencies", "peerDependencies", "optionalDependencies"] as const) {
      for (const [dep, range] of Object.entries(packedManifest[section] ?? {})) {
        assert.ok(!range.startsWith("workspace:"), `${pkg.manifest.name} packed ${dep} kept workspace range: ${range}`);
      }
    }
    console.log(`[test:node] pack ok: ${pkg.manifest.name}@${pkg.manifest.version} (${tarball})`);
  }
} finally {
  rmSync(packDir, { recursive: true, force: true });
}
