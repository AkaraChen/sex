import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";

export const ROOT = join(import.meta.dir, "..");
export const REPOSITORY = "AkaraChen/sex";
export const REPOSITORY_URL = `git+https://github.com/${REPOSITORY}.git`;
export const RELEASE_WORKFLOW = "release.yml";
export const RELEASE_ENVIRONMENT = "npm";

/** packages/searxng has its own Nuitka + OIDC workflow (searxng-release.yml / searxng-v* tags). */
export const EXCLUDED_PUBLISH_DIRS = new Set(["searxng"]);
export const EXCLUDED_PUBLISH_NAMES = new Set(["@searxng-js/searxng"]);

export type ExportValue = string | { types?: string; bun?: string; default?: string; [key: string]: unknown };

export interface PackageManifest {
  name: string;
  version: string;
  private?: boolean;
  license?: string;
  exports?: Record<string, ExportValue>;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

export interface WorkspacePackage {
  dirName: string;
  dir: string;
  manifestPath: string;
  manifest: PackageManifest;
  hasBuildConfig: boolean;
}

export function listWorkspacePackages(): WorkspacePackage[] {
  const packagesDir = join(ROOT, "packages");
  const result: WorkspacePackage[] = [];
  for (const dirName of readdirSync(packagesDir).sort()) {
    const dir = join(packagesDir, dirName);
    const manifestPath = join(dir, "package.json");
    if (!existsSync(manifestPath)) continue;
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as PackageManifest;
    result.push({
      dirName,
      dir,
      manifestPath,
      manifest,
      hasBuildConfig: existsSync(join(dir, "tsconfig.build.json")),
    });
  }
  return result;
}

/** Sorts packages so internal dependencies always appear before their dependents. */
export function toposortPackages(packages: readonly WorkspacePackage[]): WorkspacePackage[] {
  const byName = new Map(packages.map((pkg) => [pkg.manifest.name, pkg]));
  const ordered: WorkspacePackage[] = [];
  const visited = new Set<string>();
  const visiting = new Set<string>();

  function visit(name: string): void {
    const pkg = byName.get(name);
    if (!pkg || visited.has(name)) return;
    if (visiting.has(name)) throw new Error(`Dependency cycle through ${name}`);
    visiting.add(name);
    const deps = {
      ...pkg.manifest.dependencies,
      ...pkg.manifest.peerDependencies,
      ...pkg.manifest.optionalDependencies,
    };
    for (const dep of Object.keys(deps)) visit(dep);
    visiting.delete(name);
    visited.add(name);
    ordered.push(pkg);
  }

  for (const pkg of packages) visit(pkg.manifest.name);
  return ordered;
}

/** Packages published by the root release flow (explicitly excluding packages/searxng and private packages). */
export function listPublishablePackages(): WorkspacePackage[] {
  return toposortPackages(
    listWorkspacePackages().filter(
      (pkg) =>
        pkg.manifest.private !== true &&
        !EXCLUDED_PUBLISH_DIRS.has(pkg.dirName) &&
        !EXCLUDED_PUBLISH_NAMES.has(pkg.manifest.name),
    ),
  );
}

/** Packages with a TypeScript NodeNext build config (includes packages/searxng because sex-search imports it). */
export function listBuildablePackages(): WorkspacePackage[] {
  return toposortPackages(listWorkspacePackages().filter((pkg) => pkg.hasBuildConfig));
}

/** Relative `./dist/...` files declared in `exports` (`types` and `default`). */
export function exportTargets(manifest: PackageManifest): string[] {
  const targets = new Set<string>();
  for (const [subpath, entry] of Object.entries(manifest.exports ?? {})) {
    if (subpath === "./package.json") continue;
    if (typeof entry === "string") {
      if (entry.startsWith("./dist/")) targets.add(entry);
      continue;
    }
    if (entry && typeof entry === "object") {
      for (const condition of ["types", "default"]) {
        const value = entry[condition];
        if (typeof value === "string" && value.startsWith("./dist/")) targets.add(value);
      }
    }
  }
  return [...targets];
}

function which(name: string): string | undefined {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/** Resolves `npm` on PATH, or beside the resolved `node` binary (e.g., fnm symlink layouts). */
export function findNpm(): string {
  const npmNames = process.platform === "win32" ? ["npm.cmd", "npm"] : ["npm"];
  for (const name of npmNames) {
    const found = which(name);
    if (found) return found;
  }
  const nodeNames = process.platform === "win32" ? ["node.exe", "node"] : ["node"];
  for (const name of nodeNames) {
    const found = which(name);
    if (!found) continue;
    const dirs = [dirname(realpathSync(found)), dirname(found)];
    for (const dir of dirs) {
      for (const npmName of npmNames) {
        const candidate = join(dir, npmName);
        if (existsSync(candidate)) return candidate;
      }
    }
  }
  throw new Error("Could not find npm on PATH or alongside node");
}

export function runCaptured(
  cmd: string,
  args: readonly string[],
  cwd = ROOT,
): { code: number; stdout: string; stderr: string } {
  const res = spawnSync(cmd, args, {
    cwd,
    encoding: "utf8",
    shell: process.platform === "win32" && /\.(?:cmd|bat)$/i.test(cmd),
  });
  return {
    code: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

export function runInherited(cmd: string, args: readonly string[], cwd = ROOT): number {
  const res = spawnSync(cmd, args, {
    cwd,
    stdio: "inherit",
    shell: process.platform === "win32" && /\.(?:cmd|bat)$/i.test(cmd),
  });
  return res.status ?? 1;
}

/** Whether `name@version` is already published on the npm registry (404 = not yet). */
export function isPublished(npmBin: string, name: string, version: string): boolean {
  const res = runCaptured(npmBin, ["view", `${name}@${version}`, "version", "--json"]);
  if (res.code === 0) return res.stdout.trim() !== "";
  const combined = `${res.stdout}\n${res.stderr}`;
  if (/E404|404 Not Found/.test(combined)) return false;
  throw new Error(`npm view ${name}@${version} failed:\n${combined}`);
}
