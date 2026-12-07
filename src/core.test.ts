import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { extendRun, loadRunState, recordResult, retryRun, RunStateError, startRun, storeVerificationSnapshot, supersedeRun, unblockRun } from "./run-state.js";
import { checkEvidence, parseProjectConfig, runConfiguredCommand, VerificationError, verifyChanged } from "./verification.js";
import { doctorProject, initProject } from "./project-setup.js";
import { historySince } from "./history.js";
import { prdStatus } from "./prd-status.js";
import { install, uninstall } from "./installers.js";
import { legacyWorkspacePath, normalizeRemote, pathWorkspacePath, workspaceFor, workspaceId } from "./storage.js";
import { featureSpecPath, featureSpecPaths } from "./document-paths.js";

process.env.TELOS_HOME = mkdtempSync(join(tmpdir(), "telos-test-home-"));
const ws = (root: string) => workspaceFor(root).path;

function featureSpec(root: string, slug: string, content = "# Feature SPEC\n", format: "new" | "legacy" = "new") {
  const paths = featureSpecPaths(root, slug);
  const path = format === "new" ? paths.preferred : paths.legacy;
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
  return path;
}

function verifiedRun(root: string, slug: string, maxIterations = 2) {
  const project = join(ws(root), "project.yml");
  if (!existsSync(project)) {
    mkdirSync(join(ws(root)), { recursive: true });
    writeFileSync(project, "modules:\n  - name: all\n    paths: [\"**\"]\n    verify: [\"node -e \\\"process.exit(0)\\\"\"]\n");
  }
  featureSpec(root, slug);
  startRun(root, slug, [], maxIterations);
  storeVerificationSnapshot(root, verifyChanged(root));
}

test("keeps runs independent for feature SPEC slugs", () => {
  const root = repository({ "README.md": "initial" }, "modules:\n  - name: all\n    paths: [\"**\"]\n    verify: [\"node -e \\\"process.exit(0)\\\"\"]\n");
  featureSpec(root, "first-feature"); featureSpec(root, "second-feature");
  startRun(root, "first-feature", ["testing"], 2);
  startRun(root, "second-feature", ["debugging"], 2);
  writeFileSync(join(ws(root), "active"), "first-feature\n");
  storeVerificationSnapshot(root, verifyChanged(root));
  recordResult(root, "first-feature", "rejected", "AC1 | test failed | npm test | Stage1: yes");
  assert.equal(retryRun(root, "first-feature", ["testing"]).iteration, 2);
  assert.equal(loadRunState(root, "second-feature")?.status, "running");
  assert.equal(existsSync(join(ws(root), "runs", "first-feature.json")), true);
  assert.equal(existsSync(join(ws(root), "runs", "second-feature.json")), true);
});

test("rejects invalid slugs and missing Feature SPECs", () => {
  const root = mkdtempSync(join(tmpdir(), "telos-"));
  assert.throws(() => startRun(root, "Invalid_slug", [], 1), (error: unknown) => error instanceof RunStateError && /slug/.test(error.message));
  assert.throws(() => startRun(root, "missing-spec", [], 1), (error: unknown) => error instanceof RunStateError && /feature SPEC is missing/.test(error.message));
  assert.throws(() => loadRunState(root, "missing-spec"), (error: unknown) => error instanceof RunStateError && /feature SPEC is missing/.test(error.message));
  assert.throws(() => execFileSync(process.execPath, [join(process.cwd(), "dist", "cli.js"), "run", "start", "--project-root", root], { encoding: "utf8", stdio: "pipe" }), (error: unknown) => /--spec <slug> is required/.test((error as { stderr: string }).stderr));
});

function gitRoot(prefix: string, remote?: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  execFileSync("git", ["init", "--quiet"], { cwd: root });
  if (remote) execFileSync("git", ["remote", "add", "origin", remote], { cwd: root });
  return root;
}
const projectYml = "modules:\n  - name: all\n    paths: [\"**\"]\n    verify: []\n";

test("stores the Telos workspace under TELOS_HOME and never creates a project .telos", () => {
  const root = gitRoot("telos-workspace-");
  const workspace = workspaceFor(root);
  assert.equal(workspace.path, join(process.env.TELOS_HOME!, "projects", workspace.id));
  assert.equal(existsSync(workspace.path), true);
  initProject(root); assert.equal(existsSync(join(workspace.path, "project.yml")), true);
  doctorProject(root);
  const cliWorkspace = JSON.parse(execFileSync(process.execPath, [join(process.cwd(), "dist", "cli.js"), "workspace", "--project-root", root], { encoding: "utf8" }));
  assert.equal(cliWorkspace.path, workspace.path);
  assert.equal(existsSync(join(root, ".telos")), false);
});

test("derives one workspace id per repository regardless of remote URL form", () => {
  assert.equal(normalizeRemote("https://github.com/Owner/Repo.git"), "github.com/Owner/Repo");
  assert.equal(normalizeRemote("git@GitHub.com:Owner/Repo.git"), "github.com/Owner/Repo");
  assert.equal(normalizeRemote("ssh://git@github.com/Owner/Repo/"), "github.com/Owner/Repo");
  const ids = ["https://github.com/a/b.git", "git@github.com:a/b.git", "ssh://git@github.com/a/b"].map((remote) => workspaceId(gitRoot("telos-id-", remote)));
  assert.equal(new Set(ids).size, 1); assert.match(ids[0], /^b-[0-9a-f]{12}$/);
  const local = gitRoot("telos-id-local-");
  assert.notEqual(workspaceId(local), workspaceId(gitRoot("telos-id-local-")));
  assert.match(workspaceId(local), /^telos-id-local-[A-Za-z0-9_-]+-[0-9a-f]{12}$/);
});

test("moves a project .telos into the global workspace and deletes the original", () => {
  const root = gitRoot("telos-move-", "git@github.com:a/move-me.git");
  mkdirSync(join(root, ".telos", "specs", "moved"), { recursive: true });
  writeFileSync(join(root, ".telos", "project.yml"), projectYml);
  writeFileSync(join(root, ".telos", "specs", "moved", "moved.spec.md"), "# moved\n");
  const target = join(process.env.TELOS_HOME!, "projects", workspaceId(root));
  mkdirSync(join(target, "hook-warnings"), { recursive: true }); writeFileSync(join(target, "hook-warnings", "marker"), "");
  const workspace = workspaceFor(root);
  assert.deepEqual(workspace.migratedFrom, [join(root, ".telos")]);
  assert.equal(readFileSync(join(workspace.path, "specs", "moved", "moved.spec.md"), "utf8"), "# moved\n");
  assert.equal(existsSync(join(workspace.path, "project.yml")), true);
  assert.equal(existsSync(join(workspace.path, "hook-warnings", "marker")), true);
  assert.equal(existsSync(join(root, ".telos")), false);
  assert.deepEqual(workspace.warnings, [`Moved ${join(root, ".telos")} to ${workspace.path}; commit the removal of tracked .telos files.`]);
  assert.equal(workspaceFor(root).migratedFrom, undefined);
  const doctorRoot = repository({ "README.md": "initial" }, "", false);
  mkdirSync(join(doctorRoot, ".telos"), { recursive: true }); writeFileSync(join(doctorRoot, ".telos", "project.yml"), projectYml);
  const doctorTarget = join(process.env.TELOS_HOME!, "projects", workspaceId(doctorRoot));
  assert.deepEqual(doctorProject(doctorRoot).warnings, [`Moved ${join(doctorRoot, ".telos")} to ${doctorTarget}; commit the removal of tracked .telos files.`]);
});

test("moves a 2026-09-14 workspace id folder to the normalized id", () => {
  const root = gitRoot("telos-legacy-id-", "https://github.com/a/legacy-id.git");
  const legacy = legacyWorkspacePath(root);
  assert.notEqual(legacy, join(process.env.TELOS_HOME!, "projects", workspaceId(root)));
  mkdirSync(join(legacy, "specs", "old"), { recursive: true });
  writeFileSync(join(legacy, "project.yml"), projectYml); writeFileSync(join(legacy, "specs", "old", "SPEC.md"), "# old\n");
  const workspace = workspaceFor(root);
  assert.deepEqual(workspace.migratedFrom, [legacy]);
  assert.deepEqual(workspace.warnings, [`Moved ${legacy} to ${workspace.path}.`]);
  assert.equal(readFileSync(join(workspace.path, "specs", "old", "SPEC.md"), "utf8"), "# old\n");
  assert.equal(existsSync(legacy), false);
});

test("merges project .telos, 2026-09-14 id and path id folders in one call", () => {
  const root = gitRoot("telos-merge-three-", "https://github.com/a/merge-three.git");
  const legacy = legacyWorkspacePath(root); const byPath = pathWorkspacePath(root);
  mkdirSync(join(root, ".telos", "hook-warnings"), { recursive: true }); writeFileSync(join(root, ".telos", "hook-warnings", "m"), "");
  mkdirSync(join(root, ".telos", "specs", "a"), { recursive: true }); writeFileSync(join(root, ".telos", "specs", "a", "a.spec.md"), "a");
  mkdirSync(join(legacy, "specs", "b"), { recursive: true }); writeFileSync(join(legacy, "project.yml"), projectYml); writeFileSync(join(legacy, "specs", "b", "b.spec.md"), "b");
  mkdirSync(join(byPath, "runs"), { recursive: true }); writeFileSync(join(byPath, "runs", "c.json"), "{}");
  const workspace = workspaceFor(root);
  assert.deepEqual(workspace.migratedFrom, [join(root, ".telos"), legacy, byPath]);
  assert.deepEqual(workspace.warnings, [`Moved ${join(root, ".telos")} to ${workspace.path}; commit the removal of tracked .telos files.`, `Moved ${legacy} to ${workspace.path}.`, `Moved ${byPath} to ${workspace.path}.`]);
  for (const file of [["specs", "a", "a.spec.md"], ["project.yml"], ["specs", "b", "b.spec.md"], ["runs", "c.json"], ["hook-warnings", "m"]]) assert.equal(existsSync(join(workspace.path, ...file)), true, file.join("/"));
  for (const source of [join(root, ".telos"), legacy, byPath]) assert.equal(existsSync(source), false, source);
  assert.equal(workspaceFor(root).migratedFrom, undefined);
});

test("keeps a source with conflicting files and deletes one whose only conflicts are hook warnings", () => {
  const root = gitRoot("telos-merge-conflict-", "git@github.com:a/merge-conflict.git");
  const legacy = legacyWorkspacePath(root); const byPath = pathWorkspacePath(root);
  mkdirSync(join(root, ".telos", "hook-warnings"), { recursive: true }); writeFileSync(join(root, ".telos", "hook-warnings", "m"), "local");
  mkdirSync(join(legacy, "hook-warnings"), { recursive: true }); writeFileSync(join(legacy, "hook-warnings", "m"), "legacy"); writeFileSync(join(legacy, "project.yml"), projectYml);
  mkdirSync(join(byPath, "specs", "p"), { recursive: true }); writeFileSync(join(byPath, "project.yml"), "path"); writeFileSync(join(byPath, "specs", "p", "p.spec.md"), "p");
  const workspace = workspaceFor(root);
  assert.equal(existsSync(legacy), false);
  assert.equal(readFileSync(join(workspace.path, "hook-warnings", "m"), "utf8"), "local");
  assert.equal(readFileSync(join(workspace.path, "project.yml"), "utf8"), projectYml);
  assert.equal(readFileSync(join(workspace.path, "specs", "p", "p.spec.md"), "utf8"), "p");
  assert.equal(readFileSync(join(byPath, "project.yml"), "utf8"), "path");
  assert.equal(workspace.warnings.at(-1), `Kept ${byPath}: 1 file(s) already exist in ${workspace.path}; merge them manually.`);
});

test("keeps a project .telos and warns when the global workspace is already initialized", () => {
  const root = gitRoot("telos-both-");
  const path = ws(root); writeFileSync(join(path, "project.yml"), projectYml);
  mkdirSync(join(root, ".telos"), { recursive: true }); writeFileSync(join(root, ".telos", "project.yml"), "local");
  const expected = `Project-local ${join(root, ".telos")} is ignored; Telos uses ${path}. Remove ${join(root, ".telos")} after checking its contents.`;
  const workspace = workspaceFor(root);
  assert.equal(workspace.path, path); assert.equal(workspace.migratedFrom, undefined);
  assert.deepEqual(workspace.warnings, [expected]);
  assert.equal(readFileSync(join(root, ".telos", "project.yml"), "utf8"), "local");
  const diagnosis = doctorProject(root);
  assert.equal(diagnosis.status, "warning"); assert.deepEqual(diagnosis.warnings, [expected]);
});

test("never treats TELOS_HOME itself as a project .telos", () => {
  const previous = process.env.TELOS_HOME;
  const root = gitRoot("telos-home-root-"); process.env.TELOS_HOME = join(root, ".telos");
  try {
    mkdirSync(join(root, ".telos", "plugins"), { recursive: true }); writeFileSync(join(root, ".telos", "plugins", "keep"), "keep");
    const workspace = workspaceFor(root);
    assert.equal(workspace.migratedFrom, undefined); assert.deepEqual(workspace.warnings, []);
    assert.equal(readFileSync(join(root, ".telos", "plugins", "keep"), "utf8"), "keep");
  } finally { process.env.TELOS_HOME = previous; }
});

test("all hook scripts resolve the same global workspace as the CLI", () => {
  const root = gitRoot("telos-hook-path-", "git@github.com:a/hook-path.git"); mkdirSync(join(root, "src")); writeFileSync(join(root, "src", "app.ts"), "code");
  writeFileSync(join(ws(root), "project.yml"), "modules: [\n");
  const scripts = [join(process.cwd(), "resources", "codex", "telos", "scripts", "spec_gate.mjs"), join(process.cwd(), "resources", "claude-marketplace", "plugins", "telos", "scripts", "spec_gate.mjs"), join(process.cwd(), "resources", "claude-marketplace", "plugins", "telos", "scripts", "session_context.mjs")];
  for (const script of scripts) {
    const output = execFileSync(process.execPath, [script], { input: JSON.stringify({ cwd: root, tool_input: { file_path: "src/app.ts" } }), encoding: "utf8", env: { ...process.env, CLAUDE_PLUGIN_ROOT: join(process.cwd(), "resources", "claude-marketplace", "plugins", "telos") } });
    assert.match(output, /invalid YAML/, script);
  }
  assert.equal(existsSync(join(root, ".telos")), false);
});


test("prefers searchable Feature SPEC filenames and falls back to legacy files", () => {
  const root = mkdtempSync(join(tmpdir(), "telos-document-paths-"));
  const legacy = featureSpec(root, "legacy-only", "legacy", "legacy");
  assert.equal(featureSpecPath(root, "legacy-only"), legacy);
  const newPath = featureSpec(root, "mixed", "new");
  const oldPath = featureSpec(root, "mixed", "legacy", "legacy");
  assert.equal(featureSpecPath(root, "mixed"), newPath);
  assert.equal(readFileSync(featureSpecPath(root, "mixed"), "utf8"), "new");
  assert.equal(existsSync(oldPath), true);
  assert.equal(featureSpecPaths(root, "created").preferred, join(ws(root), "specs", "created", "created.spec.md"));
});

test("keeps Run and Eval state paths unchanged for a legacy Feature SPEC", () => {
  const root = repository({ "README.md": "initial" }, "modules:\n  - name: all\n    paths: [\"**\"]\n    verify: [\"node -e \\\"process.exit(0)\\\"\"]\n");
  featureSpec(root, "legacy-run", "Status: frozen\n", "legacy");
  startRun(root, "legacy-run", [], 1);
  assert.equal(existsSync(join(ws(root), "runs", "legacy-run.json")), true);
  storeVerificationSnapshot(root, verifyChanged(root));
  recordResult(root, "legacy-run", "approved", "complete");
  assert.equal(existsSync(join(ws(root), "evals", "legacy-run", "1.md")), true);
});

test("reports PRD-linked SPEC progress and next actions", () => {
  const root = repository({ "README.md": "initial" });
  const prd = join(ws(root), "discoveries", "orders", "orders.prd.md");
  mkdirSync(join(prd, ".."), { recursive: true });
  featureSpec(root, "draft-order", "Status: draft\n"); featureSpec(root, "frozen-order", "Status: frozen\n"); featureSpec(root, "done-order", "Status: frozen\n"); featureSpec(root, "legacy-order", "Status: frozen\n", "legacy");
  mkdirSync(join(ws(root), "runs"), { recursive: true });
  writeFileSync(join(ws(root), "runs", "done-order.json"), JSON.stringify({ status: "complete" }));
  writeFileSync(prd, "# PRD\n\n## 9. Related SPECs\n\n| SPEC | Responsibility |\n|---|---|\n| [Draft](../../specs/draft-order/draft-order.spec.md) | Draft work |\n| [Frozen](../../specs/frozen-order/frozen-order.spec.md) | Frozen work |\n| [Done](../../specs/done-order/done-order.spec.md) | Done work |\n| [Legacy](../../specs/legacy-order/SPEC.md) | Legacy work |\n| [Missing](../../specs/missing-order/missing-order.spec.md) | Missing work |\n");
  assert.deepEqual(prdStatus(root, join(ws(root), "discoveries", "orders", "orders.prd.md")).specs.map((spec) => [spec.status, spec.nextAction]), [["draft", "resolve open questions"], ["frozen", "start run"], ["complete", "none"], ["frozen", "start run"], ["missing", "fix link or create SPEC"]]);
  writeFileSync(join(ws(root), "runs", "frozen-order.json"), JSON.stringify({ status: "rejected", iteration: 5, maxIterations: 5 }));
  assert.deepEqual(prdStatus(root, join(ws(root), "discoveries", "orders", "orders.prd.md"), ["frozen-order"]).specs.map((spec) => [spec.status, spec.nextAction]), [["rejected", "request direction and extend run"]]);
});

test("supersedes a non-complete Run before revising its SPEC", () => {
  const root = repository({ "README.md": "initial" }); featureSpec(root, "revised-feature", "Status: frozen\n"); startRun(root, "revised-feature", [], 2);
  const state = supersedeRun(root, "revised-feature", "PRD revision requires a new contract");
  assert.equal(state.history.at(-1)?.status, "superseded");
  assert.equal(existsSync(join(ws(root), "runs", "revised-feature.json")), false);
  assert.equal(existsSync(join(ws(root), "runs", "archive")), true);
  assert.equal(existsSync(join(ws(root), "active")), false);
  writeFileSync(featureSpecPath(root, "revised-feature"), "Status: frozen\nRevision: 2\n");
  assert.equal(startRun(root, "revised-feature", [], 2).iteration, 1);
});

test("never overwrites an active running slug", () => {
  const root = repository({ "README.md": "initial" }); featureSpec(root, "active-run"); startRun(root, "active-run", [], 2);
  const before = readFileSync(join(ws(root), "runs", "active-run.json"), "utf8");
  assert.throws(() => startRun(root, "active-run", [], 3), /already active/);
  assert.equal(readFileSync(join(ws(root), "runs", "active-run.json"), "utf8"), before);
});

test("blocks state transitions when the Feature SPEC changes", () => {
  const root = mkdtempSync(join(tmpdir(), "telos-")); featureSpec(root, "changed-spec", "original");
  startRun(root, "changed-spec", [], 2); writeFileSync(featureSpecPath(root, "changed-spec"), "changed");
  assert.throws(() => recordResult(root, "changed-spec", "rejected", "AC1 | failed | npm test | Stage1: yes"), /SPEC changed/);
  const state = loadRunState(root, "changed-spec")!; state.status = "rejected"; writeFileSync(join(ws(root), "runs", "changed-spec.json"), JSON.stringify(state));
  assert.throws(() => retryRun(root, "changed-spec", []), /SPEC changed/);
  state.status = "blocked"; writeFileSync(join(ws(root), "runs", "changed-spec.json"), JSON.stringify(state));
  assert.throws(() => unblockRun(root, "changed-spec", "user confirmed"), /SPEC changed/);
});

test("unblocks only a matching blocked run and writes Eval reports", () => {
  const root = repository({ "README.md": "initial" }); verifiedRun(root, "blocked-feature");
  recordResult(root, "blocked-feature", "blocked", "waiting for access");
  const report = readFileSync(join(ws(root), "evals", "blocked-feature", "1.md"), "utf8");
  assert.match(report, /Slug: blocked-feature/); assert.match(report, /Iteration: 1/); assert.match(report, /Status: blocked/); assert.match(report, /Summary: waiting for access/); assert.match(report, /SPEC hash: [a-f0-9]{64}/); assert.match(report, /Timestamp:/);
  assert.equal(unblockRun(root, "blocked-feature", "access granted").iteration, 2);
  storeVerificationSnapshot(root, verifyChanged(root)); recordResult(root, "blocked-feature", "approved", "complete");
  assert.equal(existsSync(join(ws(root), "evals", "blocked-feature", "2.md")), true);
  assert.match(JSON.stringify(loadRunState(root, "blocked-feature")!.history), /access granted/);
  assert.throws(() => unblockRun(root, "blocked-feature", "again"), /blocked Telos run/);
});

test("records the active Feature SPEC and both hooks gate matching module paths", () => {
  const root = mkdtempSync(join(tmpdir(), "telos-hook-"));
  featureSpec(root, "hook-feature", "Status: frozen\nTest strategy: test-after\n");
  mkdirSync(join(ws(root)), { recursive: true });
  writeFileSync(join(ws(root), "project.yml"), "modules:\n  - name: app\n    paths: [\"src/**\"]\n    verify: [\"npm test\"]\n");
  startRun(root, "hook-feature", [], 1);
  assert.equal(readFileSync(join(ws(root), "active"), "utf8"), "hook-feature\n");
  const input = JSON.stringify({ cwd: root, tool_input: { file_path: "src/App.kt" } });
  for (const script of [join(process.cwd(), "resources", "codex", "telos", "scripts", "spec_gate.mjs"), join(process.cwd(), "resources", "claude-marketplace", "plugins", "telos", "scripts", "spec_gate.mjs")]) assert.equal(execFileSync(process.execPath, [script], { input, encoding: "utf8" }), "");
  writeFileSync(featureSpecPath(root, "hook-feature"), "Status: draft\nTest strategy: test-after\n");
  for (const script of [join(process.cwd(), "resources", "codex", "telos", "scripts", "spec_gate.mjs"), join(process.cwd(), "resources", "claude-marketplace", "plugins", "telos", "scripts", "spec_gate.mjs")]) assert.match(execFileSync(process.execPath, [script], { input, encoding: "utf8" }), /not frozen/);
  const unrelated = JSON.stringify({ cwd: root, tool_input: { file_path: "docs/readme.md" } });
  for (const script of [join(process.cwd(), "resources", "codex", "telos", "scripts", "spec_gate.mjs"), join(process.cwd(), "resources", "claude-marketplace", "plugins", "telos", "scripts", "spec_gate.mjs")]) assert.equal(execFileSync(process.execPath, [script], { input: unrelated, encoding: "utf8" }), "");
  featureSpec(root, "legacy-hook", "Status: frozen\nTest strategy: test-after\n", "legacy");
  writeFileSync(join(ws(root), "active"), "legacy-hook\n");
  for (const script of [join(process.cwd(), "resources", "codex", "telos", "scripts", "spec_gate.mjs"), join(process.cwd(), "resources", "claude-marketplace", "plugins", "telos", "scripts", "spec_gate.mjs")]) assert.equal(execFileSync(process.execPath, [script], { input, encoding: "utf8" }), "");
});

test("hooks report project configuration problems once per session", () => {
  const root = mkdtempSync(join(tmpdir(), "telos-hook-config-")); mkdirSync(join(root, "src")); writeFileSync(join(root, "src", "app.ts"), "code");
  const codex = join(process.cwd(), "resources", "codex", "telos", "scripts", "spec_gate.mjs");
  const event = JSON.stringify({ cwd: root, session_id: "session-a", tool_input: { file_path: "src/app.ts" } });
  assert.match(execFileSync(process.execPath, [codex], { input: event, encoding: "utf8" }), /project.yml is missing.*telos init/);
  assert.equal(execFileSync(process.execPath, [codex], { input: event, encoding: "utf8" }), "");
  const withoutSession = JSON.stringify({ cwd: root, tool_input: { file_path: "src/app.ts" } });
  assert.match(execFileSync(process.execPath, [codex], { input: withoutSession, encoding: "utf8" }), /project.yml is missing/);
  mkdirSync(join(ws(root)), { recursive: true }); writeFileSync(join(ws(root), "project.yml"), "modules: [\n");
  assert.match(execFileSync(process.execPath, [codex], { input: withoutSession, encoding: "utf8" }), /invalid YAML/);
  writeFileSync(join(ws(root), "project.yml"), "modules:\n  - name: app\n    paths: []\n    verify: []\n");
  assert.match(execFileSync(process.execPath, [codex], { input: withoutSession, encoding: "utf8" }), /paths must contain/);

  const claudeRoot = join(process.cwd(), "resources", "claude-marketplace", "plugins", "telos");
  const claude = join(claudeRoot, "scripts", "session_context.mjs");
  const sessionEvent = JSON.stringify({ cwd: root, session_id: "claude-a" });
  const first = execFileSync(process.execPath, [claude], { input: sessionEvent, encoding: "utf8", env: { ...process.env, CLAUDE_PLUGIN_ROOT: claudeRoot } });
  const second = execFileSync(process.execPath, [claude], { input: sessionEvent, encoding: "utf8", env: { ...process.env, CLAUDE_PLUGIN_ROOT: claudeRoot } });
  assert.match(first, /paths must contain/); assert.doesNotMatch(second, /paths must contain/);
});

function repository(files: Record<string, string>, project = "", ignoreRuntimeState = true) {
  const root = mkdtempSync(join(tmpdir(), "telos-verify-"));
  if (ignoreRuntimeState) files = { ".gitignore": ".telos/runs/\n.telos/evals/\n.telos/active\n.telos/hook-warnings/\n", ...files };
  for (const [path, content] of Object.entries(files)) {
    const target = join(root, path); mkdirSync(join(target, ".."), { recursive: true }); writeFileSync(target, content);
  }
  if (project) { mkdirSync(join(ws(root)), { recursive: true }); writeFileSync(join(ws(root), "project.yml"), project); }
  execFileSync("git", ["init", "--quiet"], { cwd: root });
  execFileSync("git", ["add", "."], { cwd: root });
  execFileSync("git", ["-c", "user.name=Telos", "-c", "user.email=telos@example.test", "commit", "--quiet", "-m", "initial"], { cwd: root });
  return root;
}

test("requires a fresh verification snapshot before recording a result", () => {
  const root = repository({ "src/app.ts": "initial" }, "modules:\n  - name: app\n    paths: [\"src/**\"]\n    verify: [\"node -e \\\"process.exit(0)\\\"\"]\n");
  featureSpec(root, "fresh-proof"); startRun(root, "fresh-proof", [], 2);
  assert.throws(() => recordResult(root, "fresh-proof", "approved", "all good"), /verification snapshot/);
  writeFileSync(join(root, "src", "app.ts"), "changed"); storeVerificationSnapshot(root, verifyChanged(root));
  writeFileSync(join(root, "src", "app.ts"), "changed again");
  assert.throws(() => recordResult(root, "fresh-proof", "approved", "all good"), /worktree changed/);
});

test("records successfully when only unignored Telos runtime state changes after verification", () => {
  const root = repository({ "src/app.ts": "initial" }, "modules:\n  - name: app\n    paths: [\"src/**\"]\n    verify: [\"node -e \\\"process.exit(0)\\\"\"]\n", false);
  featureSpec(root, "runtime-only"); startRun(root, "runtime-only", [], 2);
  storeVerificationSnapshot(root, verifyChanged(root));
  assert.equal(recordResult(root, "runtime-only", "approved", "all good").status, "complete");
});

test("keeps source changes after verification blocked and identifies the changed path", () => {
  const root = repository({ "src/app.ts": "initial" }, "modules:\n  - name: app\n    paths: [\"src/**\"]\n    verify: [\"node -e \\\"process.exit(0)\\\"\"]\n");
  featureSpec(root, "source-change"); startRun(root, "source-change", [], 2);
  writeFileSync(join(root, "src", "app.ts"), "verified"); storeVerificationSnapshot(root, verifyChanged(root));
  writeFileSync(join(root, "src", "app.ts"), "changed after verification");
  assert.throws(() => recordResult(root, "source-change", "approved", "all good"), /Changed paths since verification:\n- src\/app.ts/);
});

test("persists a failed Stage 1 snapshot so the rejection can be recorded", () => {
  const root = repository({ "src/app.ts": "initial" }, "modules:\n  - name: app\n    paths: [\"src/**\"]\n    verify: [\"node -e \\\"process.exit(3)\\\"\"]\n");
  featureSpec(root, "stage1-failure"); startRun(root, "stage1-failure", [], 2); writeFileSync(join(root, "src", "app.ts"), "changed");
  assert.throws(() => execFileSync(process.execPath, [join(process.cwd(), "dist", "cli.js"), "verify", "--changed", "--project-root", root], { encoding: "utf8", stdio: "pipe" }), /verification command failed/);
  assert.equal(loadRunState(root, "stage1-failure")?.latestVerification?.result.status, "failed");
  assert.equal(recordResult(root, "stage1-failure", "rejected", "AC1 | test failed | npm test | Stage1: yes").status, "rejected");
});

test("validates rejected summaries without mutating run state", () => {
  const root = repository({ "README.md": "initial" }); verifiedRun(root, "summary-format");
  const before = readFileSync(join(ws(root), "runs", "summary-format.json"), "utf8");
  for (const summary of ["tests failed", "AC1 |   | npm test | Stage1: yes", "AC1 | missing |   | Stage1: no", "AC1 | missing | extra | npm test | Stage1: yes"]) {
    assert.throws(() => recordResult(root, "summary-format", "rejected", summary), /rejected summary/);
    assert.equal(readFileSync(join(ws(root), "runs", "summary-format.json"), "utf8"), before);
  }
  assert.equal(existsSync(join(ws(root), "evals", "summary-format")), false);
});

test("archives an earlier run and its Eval reports before restarting", () => {
  const root = repository({ "README.md": "initial" }); verifiedRun(root, "archive-run");
  recordResult(root, "archive-run", "rejected", "AC1 | incomplete | npm test | Stage1: yes");
  retryRun(root, "archive-run", []); storeVerificationSnapshot(root, verifyChanged(root)); recordResult(root, "archive-run", "approved", "complete");
  startRun(root, "archive-run", [], 3);
  const runArchives = readdirSync(join(ws(root), "runs", "archive"));
  const evalArchives = readdirSync(join(ws(root), "evals", "archive"));
  assert.equal(runArchives.length, 1); assert.equal(evalArchives.length, 1);
  assert.equal(runArchives[0].replace(/\.json$/, ""), evalArchives[0]);
  assert.deepEqual(readdirSync(join(ws(root), "evals", "archive", evalArchives[0])).sort(), ["1.md", "2.md"]);
  assert.equal((JSON.parse(readFileSync(join(ws(root), "runs", "archive", runArchives[0]), "utf8")) as { history: unknown[] }).history.length, 4);
  assert.equal(loadRunState(root, "archive-run")?.iteration, 1);
});

test("unblock advances the iteration and respects the run limit", () => {
  const root = repository({ "README.md": "initial" }); verifiedRun(root, "bounded-unblock", 1);
  recordResult(root, "bounded-unblock", "blocked", "waiting");
  assert.throws(() => unblockRun(root, "bounded-unblock", "ready"), /iteration limit/);
});

test("extends only an exhausted SPEC run and resumes at the next iteration", () => {
  const root = repository({ "README.md": "initial" }); verifiedRun(root, "extend-run", 1);
  recordResult(root, "extend-run", "rejected", "AC1 | incomplete | npm test | Stage1: yes");
  assert.throws(() => extendRun(root, "extend-run", 0), /at least 1/);
  const extended = extendRun(root, "extend-run", 2);
  assert.equal(extended.maxIterations, 3);
  assert.equal(extended.iteration, 1);
  assert.equal(extended.history.at(-1)?.status, "extended");
  const resumed = retryRun(root, "extend-run", ["implementation"]);
  assert.equal(resumed.status, "running");
  assert.equal(resumed.iteration, 2);
  assert.throws(() => extendRun(root, "extend-run", 1), /completed iteration limit/);
});

test("aggregates current and archived rejection history by Stage 1 result", () => {
  const root = repository({ "README.md": "initial" }); verifiedRun(root, "history-run");
  recordResult(root, "history-run", "rejected", "AC1 | behavior missing | npm test | Stage1: yes\nAC2 | evidence missing | manual check | Stage1: no");
  retryRun(root, "history-run", []); storeVerificationSnapshot(root, verifyChanged(root)); recordResult(root, "history-run", "approved", "complete");
  startRun(root, "history-run", [], 2);
  const summary = historySince(root, "7d");
  assert.equal(summary.runs, 2); assert.equal(summary.iterations, 3); assert.equal(summary.rejections, 2);
  assert.equal(summary.stage1Caught[0].ac, "AC1"); assert.equal(summary.stage1Missed[0].verifiedBy, "manual check");
});

test("rejects an invalid history duration before reading the project", () => {
  const missing = join(tmpdir(), "telos-history-does-not-exist");
  assert.throws(() => historySince(missing, "0d"), /positive duration/);
  assert.throws(() => historySince(missing, "seven-days"), /positive duration/);
});

function expectVerificationError(action: () => unknown, message: RegExp) {
  assert.throws(action, (error: unknown) => error instanceof VerificationError && message.test(error.message));
}

test("verifies each matching module once and in configuration order", () => {
  const root = repository({ "src/app.ts": "initial", "shared/value.ts": "initial" }, `modules:
  - name: app
    paths: ["src/**", "shared/**"]
    verify: ["node -e \\"require('node:fs').appendFileSync('commands.log', 'app\\\\n')\\""]
  - name: shared
    paths: ["shared/**"]
    verify: ["node -e \\"require('node:fs').appendFileSync('commands.log', 'shared\\\\n')\\""]
`);
  writeFileSync(join(root, "shared", "value.ts"), "changed");
  const result = verifyChanged(root);
  assert.deepEqual(result.modules, ["app", "shared"]);
  assert.equal(result.status, "passed");
  assert.equal(readFileSync(join(root, "commands.log"), "utf8"), "app\nshared\n");
});

test("selects only the module matching a single changed path", () => {
  const root = repository({ "src/app.ts": "initial", "docs/readme.md": "initial" }, `modules:
  - name: app
    paths: ["src/**"]
    verify: ["node -e \\"require('node:fs').writeFileSync('app-ran', '')\\""]
  - name: docs
    paths: ["docs/**"]
    verify: ["node -e \\"require('node:fs').writeFileSync('docs-ran', '')\\""]
`);
  writeFileSync(join(root, "src", "app.ts"), "changed");
  assert.deepEqual(verifyChanged(root).modules, ["app"]);
  assert.equal(existsSync(join(root, "app-ran")), true);
  assert.equal(existsSync(join(root, "docs-ran")), false);
});

test("stops at the first failed verification command", () => {
  const root = repository({ "src/app.ts": "initial" }, `modules:
  - name: app
    paths: ["src/**"]
    verify: ["node -e \\"process.exit(3)\\"", "node -e \\"require('node:fs').writeFileSync('should-not-exist', '')\\""]
`);
  writeFileSync(join(root, "src", "app.ts"), "changed");
  expectVerificationError(() => verifyChanged(root), /verification command failed/);
  assert.equal(existsSync(join(root, "should-not-exist")), false);
});

test("requires manual verification for an empty verify list", () => {
  const root = repository({ "infra/schema.sql": "initial" }, `modules:
  - name: infra
    paths: ["infra/**"]
    verify: []
`);
  writeFileSync(join(root, "infra", "schema.sql"), "changed");
  expectVerificationError(() => verifyChanged(root), /manual verification is required/);
});

test("rejects invalid configuration and returns no-op for no matching module", () => {
  const invalid = repository({ "src/app.ts": "initial" }, "modules:\n  - name: app\n    paths: []\n    verify: []\n");
  writeFileSync(join(invalid, "src", "app.ts"), "changed");
  expectVerificationError(() => verifyChanged(invalid), /paths/);

  const unmatched = repository({ "src/app.ts": "initial" }, "modules:\n  - name: app\n    paths: [\"other/**\"]\n    verify: []\n");
  writeFileSync(join(unmatched, "src", "app.ts"), "changed");
  assert.deepEqual(verifyChanged(unmatched), { status: "no-op", reason: "no-matching-module", changedPaths: ["src/app.ts"], modules: [], commands: [], risks: [] });
});

test("returns no-op when the worktree has no changes", () => {
  const root = repository({ "src/app.ts": "initial" }, "modules:\n  - name: app\n    paths: [\"src/**\"]\n    verify: []\n");
  assert.equal(verifyChanged(root).reason, "no-changes");
  assert.match(execFileSync(process.execPath, [join(process.cwd(), "dist", "cli.js"), "verify", "--changed", "--project-root", root], { encoding: "utf8" }), /no-changes/);
  assert.equal(existsSync(join(ws(root), "runs")), false);
});

test("includes untracked files in changed module selection", () => {
  const root = repository({ "README.md": "initial" }, `modules:
  - name: app
    paths: ["src/**"]
    verify:
      - 'node -e ''require("node:fs").writeFileSync("untracked-ran", "")'''
`);
  mkdirSync(join(root, "src")); writeFileSync(join(root, "src", "new.ts"), "new");
  assert.deepEqual(verifyChanged(root).modules, ["app"]); assert.equal(existsSync(join(root, "untracked-ran")), true);
});

test("parses YAML comments and optional risk metadata", () => {
  const config = parseProjectConfig(`modules:
  - name: app
    paths: ["src/**"] # source files
    verify: [] # manual
risks:
  - id: unsafe
    when: ["src/**"]
    check: node -e "process.exit(1)"
    fail_when: found
    added: 2026-09-10
    origin: "AC1 regression"
    caught: 0
scopes: [web, mobile] # platforms
`);
  assert.equal(config.modules[0].verify.length, 0); assert.equal(config.risks[0].origin, "AC1 regression"); assert.deepEqual(config.scopes, ["web", "mobile"]);
});

test("reports command output tails and distinguishes risk checker errors", () => {
  const root = repository({ "src/app.ts": "initial" }, `modules:
  - name: app
    paths: ["src/**"]
    verify:
      - 'node -e "console.error(\"useful failure\"); process.exit(3)"'
`);
  writeFileSync(join(root, "src", "app.ts"), "changed"); expectVerificationError(() => verifyChanged(root), /useful failure/);
  writeFileSync(join(ws(root), "project.yml"), `modules:
  - name: app
    paths: ["src/**"]
    verify:
      - 'node -e "process.exit(0)"'
risks:
  - id: broken-checker
    when: ["src/**"]
    check: node -e "console.error('bad regex'); process.exit(2)"
    fail_when: found
`);
  expectVerificationError(() => verifyChanged(root), /risk check errored.*bad regex/s);
});

test("bounds failure output and distinguishes timeout and launch errors", () => {
  const root = repository({ "README.md": "initial" });
  const failed = runConfiguredCommand("node -e \"for(let i=1;i<=45;i++) console.error('line-'+i); process.exit(2)\"", root);
  assert.equal(failed.status, 2); assert.doesNotMatch(failed.detail, /line-5(?:\n|$)/); assert.match(failed.detail, /line-6/); assert.match(failed.detail, /line-45/);
  assert.throws(() => runConfiguredCommand("node -e \"setTimeout(()=>{}, 1000)\"", root, 20), /timed out/);
  assert.throws(() => runConfiguredCommand("telos-command-that-does-not-exist", root), /could not start/);
});

test("applies nonzero risk semantics", () => {
  const root = repository({ "src/app.ts": "initial" }, `modules:
  - name: app
    paths: ["src/**"]
    verify: ["node -e \\"process.exit(0)\\""]
risks:
  - id: nonzero-risk
    when: ["src/**"]
    check: node -e "process.exit(2)"
    fail_when: nonzero
`);
  writeFileSync(join(root, "src", "app.ts"), "changed"); expectVerificationError(() => verifyChanged(root), /risk check failed/);
});

test("initializes and diagnoses project configuration", () => {
  const root = repository({ "package.json": JSON.stringify({ scripts: { test: "node --test" } }) });
  const created = initProject(root); assert.deepEqual(created.verify, ["npm test"]); assert.match(created.config, /paths: \["\*\*"\]/);
  assert.equal(created.path, join(ws(root), "project.yml")); assert.throws(() => initProject(root), /already exists/); const diagnosis = doctorProject(root); assert.equal(diagnosis.status, "passed"); assert.deepEqual(diagnosis.warnings, []); assert.equal(diagnosis.modules[0].commands[0].status, "passed");
});

test("initialization leaves .gitignore untouched and rejects --storage", () => {
  const root = repository({ "README.md": "initial" }, "", false);
  const created = initProject(root);
  assert.deepEqual(Object.keys(created).sort(), ["config", "created", "path", "verify"]);
  assert.equal(existsSync(join(root, ".gitignore")), false);
  assert.throws(() => execFileSync(process.execPath, [join(process.cwd(), "dist", "cli.js"), "init", "--project-root", root, "--storage", "repository"], { encoding: "utf8", stdio: "pipe" }), /--storage is no longer supported/);
  const trailing = repository({ "README.md": "initial" }, "", false);
  assert.throws(() => execFileSync(process.execPath, [join(process.cwd(), "dist", "cli.js"), "init", "--project-root", trailing, "--storage"], { encoding: "utf8", stdio: "pipe" }), /--storage is no longer supported/);
  assert.equal(existsSync(join(ws(trailing), "project.yml")), false);
});

test("doctor reports path counts and risk metadata and fails clearly", () => {
  const root = repository({ "src/app.ts": "initial" }, `modules:
  - name: app
    paths: ["src/**"]
    verify: ["node -e \\"process.exit(0)\\""]
risks:
  - id: historical-risk
    when: ["src/**"]
    check: node -e "process.exit(1)"
    fail_when: found
    added: "2026-09-10"
    origin: "AC1"
    caught: 0
`);
  const result = doctorProject(root); assert.equal(result.modules[0].matchedPaths, 1); assert.equal(result.risks[0].origin, "AC1"); assert.equal(result.risks[0].caught, 0);
  writeFileSync(join(ws(root), "project.yml"), `modules:
  - name: app
    paths: ["src/**"]
    verify:
      - node -e 'for(let i=1;i<=45;i++) console.error("line-"+i); process.exit(2)'
`);
  assert.throws(() => doctorProject(root), (error: unknown) => { assert.ok(error instanceof VerificationError); assert.doesNotMatch(error.message, /line-5(?:\n|$)/); assert.match(error.message, /line-6/); assert.match(error.message, /line-45/); return true; });
  writeFileSync(join(ws(root), "project.yml"), "modules:\n  - name: app\n    paths: [\"src/**\"]\n    verify: [\"node -e \\\"setTimeout(()=>{}, 1000)\\\"\"]\n");
  assert.throws(() => doctorProject(root, 20), /timed out/);
  writeFileSync(join(ws(root), "project.yml"), "modules:\n  - name: app\n    paths: [\"src/**\"]\n    verify: [\"missing-doctor-command\"]\n");
  assert.throws(() => doctorProject(root), /could not start/);
});

test("initialization follows toolchain precedence and supports force and manual fallback", () => {
  const root = repository({ "gradlew": "", "mvnw": "", "package.json": JSON.stringify({ scripts: { test: "x" } }), "pyproject.toml": "", "go.mod": "", "Cargo.toml": "" });
  assert.deepEqual(initProject(root).verify, ["./gradlew test"]);
  assert.deepEqual(initProject(root, true).verify, ["./gradlew test"]);
  const empty = repository({ "README.md": "x" }); const result = initProject(empty);
  assert.deepEqual(result.verify, []); assert.match(result.config, /manual verification required/); assert.doesNotMatch(result.config, /risks:|scopes:/);
});

test("initialization detects each supported toolchain marker", () => {
  const cases: Array<[Record<string, string>, string]> = [
    [{ gradlew: "" }, "./gradlew test"],
    [{ mvnw: "" }, "./mvnw test"],
    [{ "package.json": JSON.stringify({ scripts: { test: "x" } }) }, "npm test"],
    [{ "pyproject.toml": "" }, "pytest -q"],
    [{ "go.mod": "" }, "go test ./..."],
    [{ "Cargo.toml": "" }, "cargo test"]
  ];
  for (const [files, command] of cases) assert.deepEqual(initProject(repository(files)).verify, [command]);
});

test("requires a Git worktree with HEAD", () => {
  const root = mkdtempSync(join(tmpdir(), "telos-no-git-"));
  mkdirSync(join(ws(root)), { recursive: true });
  writeFileSync(join(ws(root), "project.yml"), "modules:\n  - name: app\n    paths: [\"src/**\"]\n    verify: []\n");
  expectVerificationError(() => verifyChanged(root), /Git worktree/);
});

test("requires project configuration", () => {
  const root = repository({ "src/app.ts": "initial" });
  writeFileSync(join(root, "src", "app.ts"), "changed");
  expectVerificationError(() => verifyChanged(root), /project.yml is missing/);
});

test("runs only matching risks and applies found semantics", () => {
  const root = repository({ "src/app.ts": "initial", "docs/a.md": "initial" }, `modules:
  - name: app
    paths: ["src/**", "docs/**"]
    verify: ["node -e \\"process.exit(0)\\""]
risks:
  - id: source-risk
    when: ["src/**"]
    check: node -e "process.exit(1)"
    fail_when: found
  - id: docs-risk
    when: ["docs/**"]
    check: node -e "process.exit(0)"
    fail_when: found
`);
  writeFileSync(join(root, "src", "app.ts"), "changed");
  assert.deepEqual(verifyChanged(root).risks, ["source-risk"]);
  writeFileSync(join(root, "docs", "a.md"), "changed");
  expectVerificationError(() => verifyChanged(root), /risk detected/);
});

test("requires evidence for every declared scope", () => {
  const root = repository({ "src/app.ts": "initial" }, "modules:\n  - name: app\n    paths: [\"src/**\"]\n    verify: []\nscopes: [\"ios\", \"android\"]\n");
  const spec = join(root, "feature.md");
  writeFileSync(spec, "- [ ] AC1 [scopes: ios, android] works\n  - Evidence [ios]: test passed\n  - Evidence [android]: test passed\n");
  assert.equal(checkEvidence(root, spec).status, "passed");
  writeFileSync(spec, "- [ ] AC1 [scopes: ios, android] works\n  - Evidence [ios]: test passed\n");
  expectVerificationError(() => checkEvidence(root, spec), /scope evidence is missing/);
  writeFileSync(spec, "- [ ] AC1 [scopes: ios, ios] works\n  - Evidence [ios]: test passed\n");
  expectVerificationError(() => checkEvidence(root, spec), /invalid or undeclared/);
  writeFileSync(spec, "- [ ] AC1 [scopes: web] works\n  - Evidence [web]: test passed\n");
  expectVerificationError(() => checkEvidence(root, spec), /invalid or undeclared/);
  writeFileSync(spec, "- [ ] AC1 [scopes: ios works\n");
  expectVerificationError(() => checkEvidence(root, spec), /malformed scope tag/);
  writeFileSync(spec, "- [ ] AC1 [scopes: ios] works\n  - Evidence [ios]: TODO\n");
  expectVerificationError(() => checkEvidence(root, spec), /placeholder/);
  for (const value of ["TBD", "N/A", "NA", "없음", "미확인", "-"]) {
    writeFileSync(spec, `- [ ] AC1 [scopes: ios] works\n  - Evidence [ios]: ${value}\n`);
    expectVerificationError(() => checkEvidence(root, spec), /placeholder/);
  }
});

test("supports an isolated install, reinstall, and uninstall round trip", () => {
  const root = mkdtempSync(join(tmpdir(), "telos-install-")); const home = join(root, "home");
  const legacy = join(home, ".telos", "plugins", "telos", ".codex-plugin"); mkdirSync(legacy, { recursive: true }); writeFileSync(join(legacy, "plugin.json"), JSON.stringify({ name: "telos" }));
  const marketplace = join(home, ".telos", "claude-marketplace"); mkdirSync(join(marketplace, "plugins", "other"), { recursive: true }); writeFileSync(join(marketplace, "plugins", "other", "keep.txt"), "keep");
  mkdirSync(join(marketplace, ".claude-plugin"), { recursive: true }); writeFileSync(join(marketplace, ".claude-plugin", "marketplace.json"), JSON.stringify({ name: "personal", plugins: [{ name: "other", version: "1.0.0" }] }));
  install("all", home); install("all", home);
  assert.equal(existsSync(join(marketplace, "plugins", "other", "keep.txt")), true);
  assert.equal(existsSync(join(marketplace, "plugins", "telos", "skills", "run", "SKILL.md")), true);
  assert.equal(existsSync(join(marketplace, "plugins", "telos", "skills", "review", "SKILL.md")), true);
  assert.equal(existsSync(join(marketplace, "plugins", "telos", "skills", "discover", "assets", "PRD.template.md")), true);
  assert.equal(existsSync(join(marketplace, "plugins", "telos", "agents")), false);
  for (const skill of ["discover", "spec", "run", "eval", "review", "doc"]) assert.equal(
    readFileSync(join(marketplace, "plugins", "telos", "skills", skill, "SKILL.md"), "utf8"),
    readFileSync(join(home, "plugins", "telos", "skills", skill, "SKILL.md"), "utf8")
  );
  assert.match(readFileSync(join(marketplace, "plugins", "telos", "hooks", "hooks.json"), "utf8"), /"command": "node"/);
  const codexPlugin = join(home, "plugins", "telos");
  assert.equal(existsSync(join(home, ".telos", "plugins", "telos")), false);
  assert.match(readFileSync(join(codexPlugin, "hooks", "hooks.json"), "utf8"), /"command": "node/);
  const codexCatalog = join(home, ".agents", "plugins", "marketplace.json");
  assert.match(readFileSync(codexCatalog, "utf8"), /\.\/plugins\/telos/);
  const project = join(root, "project"); mkdirSync(join(project, "src"), { recursive: true });
  const installedHook = execFileSync(process.execPath, [join(codexPlugin, "scripts", "spec_gate.mjs")], { input: JSON.stringify({ cwd: project, tool_input: { file_path: "src/app.ts" } }), encoding: "utf8" });
  assert.match(installedHook, /project.yml is missing/);
  uninstall("all", home);
  assert.equal(existsSync(codexPlugin), false); assert.equal(existsSync(join(marketplace, "plugins", "telos")), false);
  assert.equal(existsSync(join(marketplace, "plugins", "other", "keep.txt")), true);
  assert.doesNotMatch(readFileSync(codexCatalog, "utf8"), /"name": "telos"/);
  assert.match(readFileSync(join(marketplace, ".claude-plugin", "marketplace.json"), "utf8"), /"name": "other"/);
});

test("uses project configuration for distinct frontend and JVM-style module paths", () => {
  const root = repository({ "web/App.tsx": "initial", "core/App.kt": "initial" }, `modules:
  - name: web
    paths: ["web/**"]
    verify: ["node -e \\"require('node:fs').appendFileSync('commands.log', 'web\\\\n')\\""]
  - name: core
    paths: ["core/**"]
    verify: ["node -e \\"require('node:fs').appendFileSync('commands.log', 'core\\\\n')\\""]
`);
  writeFileSync(join(root, "web", "App.tsx"), "changed"); assert.deepEqual(verifyChanged(root).modules, ["web"]);
  writeFileSync(join(root, "core", "App.kt"), "changed"); assert.deepEqual(verifyChanged(root).modules, ["web", "core"]);
});

test("doc skill documents SPECs or topics only after an approved plan", () => {
  const root = process.cwd();
  const doc = readFileSync(join(root, "resources", "shared", "skills", "doc", "SKILL.md"), "utf8");
  assert.match(doc, /^---\r?\nname: doc\r?\n/);
  for (const phrase of [
    "SPEC mode", "Topic mode",
    "If any argument is not an existing SPEC slug, use Topic mode",
    "If no argument is given, ask for a SPEC slug or a topic",
    "List the search terms and the code files you read",
    "If no related code is found, do not create a document",
    "Needs confirmation",
    "If only `docs/` exists", "If only `doc/` exists", "If neither exists, create `doc/`", "If both exist, ask the user",
    "Never create one document per SPEC slug",
    "| File | Action | Section | Change summary | Sources |", "Write only after the user approves the plan",
    "Only create or edit Markdown (`.md`) files inside the docs directory",
    "Follow the existing document's style",
    "For a new document, follow the style and file naming of the nearest existing document in the same directory",
    "Use the default template only when the docs directory has no Markdown documents",
    "State the intended reader and scope in the first paragraph",
    "Replace outdated statements instead of appending", "Keep unrelated sections unchanged",
    "Do not include Telos process details such as AC numbers, iterations, run status, or workspace paths",
    "Copy commands, configuration keys, API paths, and code examples from the current code",
    "Do not include secrets, credentials, internal hostnames, or personal data",
    "add a link to it from the existing index",
    "Check that every relative link and referenced code path exists",
    "report the changed files and the remaining Needs confirmation items",
    "Do not document behavior that the current code does not confirm",
    "If a SPEC's run status is not `complete`",
  ]) assert.ok(doc.includes(phrase), `doc skill is missing: ${phrase}`);
  const evalSkill = readFileSync(join(root, "resources", "shared", "skills", "eval", "SKILL.md"), "utf8");
  assert.ok(evalSkill.includes("When every acceptance criterion is approved, end the Summary with: Recommended next step: `$doc <slug>` (or `/telos:doc <slug>`) to update project docs. Do not create or edit project docs during Eval."));
  const plugin = JSON.parse(readFileSync(join(root, "resources", "codex", "telos", ".codex-plugin", "plugin.json"), "utf8"));
  assert.ok(plugin.interface.shortDescription.includes("$doc"));
  assert.ok(plugin.interface.longDescription.includes("$doc"));
  assert.ok(plugin.interface.defaultPrompt.some((prompt: string) => prompt.includes("$doc")));
  assert.ok(readFileSync(join(root, "resources", "claude-marketplace", "plugins", "telos", "scripts", "session_context.mjs"), "utf8").includes("/telos:doc"));
  for (const readme of ["README.md", "README_KR.md"]) assert.ok(readFileSync(join(root, readme), "utf8").includes("`$doc` / `/telos:doc`"), readme);
});

test("shared skills preserve Run and Eval workflow invariants", () => {
  const shared = join(process.cwd(), "resources", "shared", "skills");
  const discover = readFileSync(join(shared, "discover", "SKILL.md"), "utf8");
  const prdTemplate = readFileSync(join(shared, "discover", "assets", "PRD.template.md"), "utf8");
  const spec = readFileSync(join(shared, "spec", "SKILL.md"), "utf8");
  const distributedSpec = readFileSync(join(process.cwd(), "dist", "resources", "codex", "telos", "skills", "spec", "SKILL.md"), "utf8");
  const specTemplate = readFileSync(join(shared, "spec", "assets", "SPEC.template.md"), "utf8");
  const distributedSpecTemplate = readFileSync(join(process.cwd(), "dist", "resources", "codex", "telos", "skills", "spec", "assets", "SPEC.template.md"), "utf8");
  const prdWorkflow = readFileSync(join(shared, "spec", "references", "prd-workflow.md"), "utf8");
  const run = readFileSync(join(shared, "run", "SKILL.md"), "utf8");
  const distributedRun = readFileSync(join(process.cwd(), "dist", "resources", "codex", "telos", "skills", "run", "SKILL.md"), "utf8");
  const evalSkill = readFileSync(join(shared, "eval", "SKILL.md"), "utf8");
  const distributedEval = readFileSync(join(process.cwd(), "dist", "resources", "codex", "telos", "skills", "eval", "SKILL.md"), "utf8");
  const review = readFileSync(join(shared, "review", "SKILL.md"), "utf8");
  assert.match(run, /Ensure the workspace `project.yml` exists.*run `telos init --project-root \.`/); assert.match(run, /Eval owns `telos verify --changed`/); assert.match(run, /Never retry `uncertain` automatically/); assert.doesNotMatch(run, /rejected or uncertain.*retry/i);
  assert.match(run, /`telos run record` closes an iteration; it does \*\*not\*\* necessarily close this\r?\nrequest/);
  assert.match(run, /`rejected` is an iteration result, not a terminal run result/);
  assert.match(run, /End\r?\nthe response only when the final result is `approved`, `uncertain`, `blocked`,\r?\nor the CLI iteration limit has been reached/);
  assert.match(run, /### Human review recommendations/);
  assert.match(run, /`\$eval` is the sole producer of the Human review conclusion/);
  assert.match(run, /Include that conclusion exactly once in every final completion handoff/);
  assert.match(run, /copy either its `Human review: none` conclusion or its `Human review recommended` table/);
  assert.match(run, /Do not rescan the diff, add rows, reclassify priorities, or duplicate the table/);
  assert.equal(distributedRun, run);
  assert.match(evalSkill, /Run `telos verify --changed --project-root \.` exactly once/); assert.match(evalSkill, /A `no-op` result continues to semantic evaluation/); assert.match(evalSkill, /Ensure the workspace `project.yml` exists/); assert.match(evalSkill, /another model or profile/);
  assert.match(evalSkill, /## Human review recommendations/);
  assert.match(evalSkill, /After successful mechanical verification and acceptance-criteria evaluation/);
  assert.match(evalSkill, /current uncommitted Git worktree diff, including staged and unstaged changes/);
  assert.match(evalSkill, /surrounding code, callers, and tests/);
  assert.match(evalSkill, /Always return a `Human review` conclusion/);
  assert.match(evalSkill, /`Human review: none`/);
  assert.match(evalSkill, /\| Priority \| File and class\/function\/symbol or line range \| Matched signal \| Why human review is needed \| Review focus \|/);
  assert.match(evalSkill, /`critical`: both a high-impact domain.*failure-prone mechanism/s);
  assert.match(evalSkill, /`high`: a high-impact domain or a failure-prone mechanism/);
  assert.match(evalSkill, /`medium`: persistence\/query behavior, a public API or response-contract change/);
  assert.match(evalSkill, /`low`: a localized behavior or test change/);
  assert.match(evalSkill, /must name the most precise stable class, function, method, or symbol available/);
  assert.match(evalSkill, /concurrency, async ordering.*idempotency/s);
  assert.match(evalSkill, /transactions, persistence.*cache invalidation/s);
  assert.match(evalSkill, /authentication, authorization, tenancy, or permissions/);
  assert.match(evalSkill, /money, entitlements, quotas, inventory, or other irreversible state/);
  assert.match(evalSkill, /external APIs, webhooks, message brokers, background jobs/);
  assert.match(evalSkill, /privacy, secrets, logging, or cryptography/);
  assert.match(evalSkill, /public APIs, CLI behavior, configuration defaults, or dependencies/);
  assert.match(evalSkill, /test-only changes around one of these risk areas/);
  assert.match(evalSkill, /terms from the active SPEC together with changed public interfaces or state-changing code/);
  assert.match(evalSkill, /Do not create a recommendation from a filename, function length, or generic keyword alone/);
  assert.match(evalSkill, /No rule-based human review recommendations were found; this is not a guarantee that review is unnecessary/);
  assert.match(evalSkill, /If it finds evidence of a defect, apply the normal Eval decision rules/);
  assert.match(evalSkill, /Recommendations never change the Eval result, block completion.*collect reviewer identity, persist acknowledgment, or require project-specific configuration/s);
  assert.match(evalSkill, /A proven defect is evaluation evidence, not an advisory finding/);
  assert.equal(distributedEval, evalSkill);
  assert.match(discover, /Do not modify implementation code, tests, dependencies, or project configuration/);
  assert.match(discover, /`path\/discoveries\/<slug>\/<slug>\.prd\.md`/);
  assert.match(discover, /`Status: draft`/); assert.match(discover, /`Status: approved`/);
  assert.match(discover, /REUSE.*excluded from development and Feature SPEC candidates/s);
  assert.match(discover, /Write for a developer reviewing the document/);
  assert.match(discover, /one conclusion per sentence/);
  assert.match(discover, /increment `Revision`/); assert.match(discover, /different user problem, domain responsibility, or independently deliverable outcome/);
  assert.match(prdTemplate, /Existing capability evidence/); assert.match(prdTemplate, /REUSE.*EXCLUDE/s);
  assert.match(prdTemplate, /Writing rules: put the decision before its evidence/);
  assert.match(prdTemplate, /Revision History/);
  assert.match(spec, /A draft PRD does not block SPEC creation/); assert.match(spec, /one or more Feature SPECs/);
  assert.match(spec, /`path\/specs\/<slug>\/<slug>\.spec\.md`/); assert.match(spec, /fall back to legacy `SPEC\.md`/);
  assert.match(spec, /Common blocking decisions/); assert.match(spec, /Per-SPEC blocking questions/); assert.match(spec, /Non-blocking questions/); assert.match(spec, /ready SPECs/); assert.match(spec, /distinct domain responsibilities/);
  assert.match(spec, /Write for the developer who will implement and review the SPEC/);
  assert.match(spec, /one testable requirement per sentence/);
  assert.match(spec, /AC count.*2 or fewer.*expected change surface.*3 or fewer.*no source PRD/s);
  assert.match(spec, /inline ambiguity check/); assert.match(spec, /Ambiguity <= 0\.2/);
  assert.match(spec, /one-line notice/); assert.match(spec, /classification is uncertain.*heavy path/s);
  assert.match(spec, /source PRD always forces the heavy path/);
  assert.match(spec, /references\/prd-workflow\.md/);
  assert.doesNotMatch(spec, /^## PRD Traceability/m); assert.doesNotMatch(spec, /^## SPEC Change Handling/m); assert.doesNotMatch(spec, /^## PRD Coverage Review/m);
  assert.match(prdWorkflow, /^## PRD Traceability/m); assert.match(prdWorkflow, /^## SPEC Change Handling/m); assert.match(prdWorkflow, /^## PRD Coverage Review/m);
  assert.match(prdWorkflow, /covered.*intentionally deferred.*needs review/s); assert.match(prdWorkflow, /A SPEC that calls or depends on another SPEC's capability is a valid dependency, not a duplicate/);
  assert.ok(prdWorkflow.split(/\s+/).length >= 500);
  assert.match(prdWorkflow, /not call an explicitly unrequested candidate missing/);
  assert.match(prdWorkflow, /Run status is `complete`/); assert.match(prdWorkflow, /stored SPEC hash would no longer match/);
  assert.match(spec, /If the workspace has no `project.yml`, run `telos init --project-root \.`/);
  assert.match(spec, /run an edge-case discovery pass/);
  assert.match(spec, /observable behavior, policy, safety, data integrity, or verification/);
  assert.match(spec, /approved PRD decisions, repository code, tests, and documentation/);
  assert.match(spec, /ask it through the existing 1-3 focused question groups; do not invent the rule/);
  assert.match(spec, /boundary values, empty or missing input, duplicate requests, ordering or retry behavior, authorization differences, state transitions, compatibility with existing data, and external failure/);
  assert.match(spec, /No material edge cases identified/);
  assert.match(specTemplate, /## 8\. Edge Cases/);
  assert.match(specTemplate, /\| Scenario \| Expected behavior \| Resolution source \| Verification \|/);
  assert.equal(distributedSpec, spec);
  assert.equal(distributedSpecTemplate, specTemplate);
  assert.match(review, /Never edit the Telos workspace `project.yml` directly/); assert.match(review, /Never empty a module's `verify` list/);
  const promptText = [discover, run, evalSkill, review, spec, specTemplate].join("\n");
  assert.doesNotMatch(promptText, /gradlew|mvnw|npm (?:test|run)|pytest|go test|cargo test|Gradle|Maven/);
});
