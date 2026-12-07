import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";

let parseYaml;
try { ({ parse: parseYaml } = await import("yaml")); }
catch { ({ parse: parseYaml } = await import("../vendor/yaml/dist/index.js")); }

const input = (() => { try { return JSON.parse(readFileSync(0, "utf8")); } catch { return {}; } })();
const root = resolve(input.cwd ?? process.env.CLAUDE_PROJECT_DIR ?? process.cwd());
function normalizeRemote(remote) {
  let value = remote.trim().replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, "").replace(/^[^@/]+@/, "").replace(":", "/");
  value = value.replace(/\/+$/, "").replace(/\.git$/, "").replace(/\/+$/, "");
  const slash = value.indexOf("/");
  return slash < 0 ? value.toLowerCase() : `${value.slice(0, slash).toLowerCase()}${value.slice(slash)}`;
}
function workspaceFor(projectRoot) {
  let source = projectRoot; let label = basename(projectRoot) || "project";
  try { const remote = execFileSync("git", ["config", "--get", "remote.origin.url"], { cwd: projectRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); if (remote) { source = normalizeRemote(remote); label = basename(source); } } catch {}
  const id = `${label.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "project"}-${createHash("sha256").update(source).digest("hex").slice(0, 12)}`;
  return join(resolve(process.env.TELOS_HOME || join(homedir(), ".telos")), "projects", id);
}
const workspace = workspaceFor(root);
const configPath = join(workspace, "project.yml");
let problem;
if (!existsSync(configPath)) problem = "Telos project.yml is missing; run `telos init --project-root .` (or `telos workspace --project-root .` to move an existing project .telos)";
else {
  try {
    const config = parseYaml(readFileSync(configPath, "utf8"));
    if (!config || !Array.isArray(config.modules) || config.modules.length === 0) problem = "Telos project.yml must define at least one module";
    else {
      const invalid = config.modules.find((module) => !Array.isArray(module?.paths) || module.paths.length === 0 || module.paths.some((item) => typeof item !== "string" || !item.trim()));
      if (invalid) problem = `Telos project.yml module ${invalid.name ?? "<unnamed>"} paths must contain non-empty strings`;
    }
  } catch (error) { problem = `Telos project.yml is invalid YAML: ${error.message}`; }
}
if (problem) {
  const session = input.session_id ?? input.sessionId;
  let shouldWarn = true;
  if (session) {
    const directory = join(workspace, "hook-warnings"); mkdirSync(directory, { recursive: true });
    const marker = join(directory, createHash("sha256").update(`${session}:project-config`).digest("hex"));
    try { writeFileSync(marker, "", { flag: "wx" }); } catch (error) { if (error.code === "EEXIST") shouldWarn = false; }
  }
  if (shouldWarn) console.log(`spec-first: ${problem}`);
}
console.log(`Telos spec-first context:
- Feature contracts live in the Telos workspace; use \`telos workspace --project-root .\` to locate them.
- Use /telos:spec to freeze a contract, /telos:run for the bounded loop, /telos:eval for evidence-based judgment, /telos:review for report-only history proposals, and /telos:doc to update project docs after approval.
- The current harness selects implementation capabilities. Eval owns mechanical verification and runs it once per iteration.`);
