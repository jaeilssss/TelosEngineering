import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve, sep } from "node:path";

export interface TelosWorkspace { projectRoot: string; path: string; id: string; migratedFrom?: string; warnings: string[]; }

const telosHome = () => resolve(process.env.TELOS_HOME || join(homedir(), ".telos"));
const safeLabel = (label: string) => label.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "project";
const idFor = (label: string, source: string) => `${safeLabel(label)}-${createHash("sha256").update(source).digest("hex").slice(0, 12)}`;

function originUrl(projectRoot: string): string {
  try { return execFileSync("git", ["config", "--get", "remote.origin.url"], { cwd: projectRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); }
  catch { return ""; }
}

/** https://host/a/b.git, git@host:a/b.git and ssh://git@host/a/b all become host/a/b. */
export function normalizeRemote(remote: string): string {
  let value = remote.trim().replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, "").replace(/^[^@/]+@/, "").replace(":", "/");
  value = value.replace(/\/+$/, "").replace(/\.git$/, "").replace(/\/+$/, "");
  const slash = value.indexOf("/");
  return slash < 0 ? value.toLowerCase() : `${value.slice(0, slash).toLowerCase()}${value.slice(slash)}`;
}

export function workspaceId(projectRoot: string): string {
  const root = resolve(projectRoot);
  const remote = originUrl(root);
  if (!remote) return idFor(basename(root) || "project", root);
  const source = normalizeRemote(remote);
  return idFor(basename(source), source);
}

/** Workspace id used by the 2026-09-14 storage (raw remote URL hash). Kept only for migration. */
export function legacyWorkspacePath(projectRoot: string): string {
  const root = resolve(projectRoot);
  const remote = originUrl(root);
  const id = remote ? idFor(basename(remote).replace(/\.git$/, ""), remote) : idFor(basename(root) || "project", root);
  return join(telosHome(), "projects", id);
}

function move(source: string, destination: string): void {
  mkdirSync(destination, { recursive: true });
  cpSync(source, destination, { recursive: true, force: false, errorOnExist: false });
  rmSync(source, { recursive: true, force: true });
}

export function workspaceFor(projectRoot: string): TelosWorkspace {
  const root = resolve(projectRoot);
  const home = telosHome();
  const id = workspaceId(root);
  const path = join(home, "projects", id);
  const local = join(root, ".telos");
  const localIsProjectData = existsSync(local) && local !== home && !(home + sep).startsWith(local + sep);
  const warnings: string[] = [];
  let migratedFrom: string | undefined;
  if (!existsSync(join(path, "project.yml"))) {
    const legacy = legacyWorkspacePath(root);
    if (localIsProjectData) {
      move(local, path); migratedFrom = local;
      warnings.push(`Moved ${local} to ${path}; commit the removal of tracked .telos files.`);
    } else if (legacy !== path && existsSync(legacy)) {
      move(legacy, path); migratedFrom = legacy;
    }
  } else if (localIsProjectData) {
    warnings.push(`Project-local ${local} is ignored; Telos uses ${path}. Remove ${local} after checking its contents.`);
  }
  mkdirSync(path, { recursive: true });
  return { projectRoot: root, path, id, ...(migratedFrom ? { migratedFrom } : {}), warnings };
}
