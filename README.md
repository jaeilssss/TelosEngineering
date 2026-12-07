# Telos V2

> A spec-driven harness that keeps implementation and evaluation looping until an approved goal is verified.

Telos is an open-source development harness for Codex and Claude Code. It turns a human goal into a concrete contract and manages implementation, testing, and evaluation until the contract is verified.

Telos does not replace specialist skills or run its own keyword router. The active coding harness selects an implementation capability. Telos keeps that work tied to the frozen Spec, auditable run state, deterministic verification, and an independent final decision.

## Why Telos

Generated code alone is not a completed change. A completed change needs a clear goal, bounded scope, tests, evidence, and a reliable decision about whether it is actually done.

```text
Human goal → Spec → Harness-selected capability → Implement → Eval
                                                        ↑          │
                                                        └── Retry ─┘
```

The user owns the goal. Telos owns the workflow, state, and final evaluation.

## Harness-selected capabilities

Installed skills, plugins, and agents are optional, replaceable capabilities. Telos does not depend on a specific provider and does not score capability names with keywords.

- The current Codex or Claude Code harness selects a suitable capability from the Spec and repository context.
- Telos records the selected capability as audit information; it does not run a second competing selector.
- Without a suitable external skill, Telos continues with the current Codex or Claude Code session and its built-in tools.
- After a rejected Eval, the harness may select a different capability for the next iteration.

## Install

Node.js 20+ is required.

```bash
npx telos-kit install all
# or
npm install -g telos-kit
telos install all
```

Use `codex` or `claude` instead of `all` to install one integration. Restart the relevant client after installation.

Remove only Telos-owned plugin files and catalog entries with `telos uninstall codex|claude|all`.

## Update

```bash
# npx
npx telos-kit@latest update all

# global installation
npm update -g telos-kit
telos update all
```

`telos update codex` updates the local Codex marketplace and re-registers Telos. Restart Codex completely before using the updated skills.

`telos update claude` copies the updated Claude marketplace, but Claude Code runs marketplace plugins from its own cache. After updating, run the following inside Claude Code, then reload plugins (or restart Claude Code):

```text
/plugin marketplace update telos-kit
/plugin update telos@telos-kit
/reload-plugins
```

If the plugin still shows an earlier version, use `/plugin` to verify that `telos@telos-kit` is installed and enabled.

## Workflow

```text
discover → spec → run → eval → doc
```

1. `$discover` / `/telos:discover` turns a planning document into a reviewable technical PRD at `<workspace>/discoveries/<slug>/<slug>.prd.md` without changing code.
2. `$spec` / `/telos:spec` creates one or more frozen Feature SPECs at `<workspace>/specs/<slug>/<slug>.spec.md` with measurable acceptance criteria.
3. `$run` / `/telos:run` manages the implementation → test → evaluation loop.
4. `$eval` / `/telos:eval` approves, rejects, or marks the result uncertain using evidence from the frozen Spec.
5. `$doc` / `/telos:doc` updates project documentation in `docs/` or `doc/` (created as `doc/` when neither exists). Pass one or more SPEC slugs to document finished work, or a topic such as `$doc checkout` to document an existing feature from its code. It shows a `File | Action | Section | Change summary | Sources` plan and writes only after approval, follows the existing documents' style, edits only Markdown, and never commits. Eval suggests it after approval but never runs it automatically.

Telos stores every project artifact in one workspace per project, `<workspace>` = `~/.telos/projects/<id>/` (or `$TELOS_HOME/projects/<id>/`): `project.yml`, `discoveries/`, `specs/`, `runs/`, `evals/`, `active`, `run-state.json`, and hook warnings. Nothing is written inside the project directory. `telos workspace --project-root .` prints the path.

`<id>` is `<repo-name>-<12-char hash>`. The hash comes from the normalized `origin` remote URL, so HTTPS and SSH forms of the same repository, its worktrees, and its clones share one workspace. A repository without a remote uses its absolute path. On first use, before `<workspace>/project.yml` exists, Telos merges every earlier location in one pass: `<project-root>/.telos/`, the workspace under the pre-normalization remote id, and the workspace under the path-based id. Existing files are never overwritten. A source whose files were all copied is deleted (commit the removal if `.telos/` was tracked); a source with conflicting files outside `hook-warnings/` is kept and reported as `Kept <source>` for a manual merge. If both exist, Telos uses `<workspace>` and warns about the leftover project directory.

When `$spec` or `/telos:spec` starts in a new project, it runs `telos init` if `project.yml` is missing.

`$discover` keeps its PRD at `draft` until the user explicitly says `OK`, `approved`, or `승인`. A draft PRD can still seed a SPEC when the user chooses to continue; approval is a review signal, not a hard gate.

The PRD compares each feature candidate with existing APIs, UI, code, and tests. Evidence-backed `REUSE` candidates are excluded from new development; `MODIFY` candidates create SPECs only for the missing behavior. For multiple SPECs, Telos groups common blocking decisions, batches per-SPEC blocking questions, and creates ready SPECs without waiting for unrelated blocked work.

SPECs created from a PRD are linked in its `Related SPECs` table. `$spec` checks that in-scope development candidates are represented by SPEC responsibilities and acceptance criteria, distinguishes intentional deferrals from gaps, and detects duplicate implementation ownership. It resolves duplicates from an existing decision or asks the developer to choose an owner, then checks again.

When a policy or scope changes within the same initiative, `$discover` can revise the existing PRD. A frozen SPEC with no Run can return to draft for revision; a completed SPEC remains as the historical contract and a new SPEC carries the changed behavior.

Keep feature-specific decisions in their SPEC and decisions that apply to multiple SPECs in the PRD's `Shared Decisions`. View the linked SPEC progress and next action with:

```bash
telos prd status --prd <workspace>/discoveries/order-flow/order-flow.prd.md --project-root .
```

Use `--spec <slug>` to inspect only one linked SPEC.

Start every feature run with an explicit slug. Its local state and Eval reports stay separate from other feature contracts.

```bash
telos run start --spec payment-flow --project-root . --capability implementation
telos run record --spec payment-flow --project-root . --status approved --summary "all acceptance criteria pass"
telos run status --spec payment-flow --project-root .
```

`run` records iterations in `<workspace>/runs/<slug>.json` and Eval results in `<workspace>/evals/<slug>/<iteration>.md`. It stops for user direction when scope must expand, the Spec conflicts with the repository, no suitable capability is available, or the iteration limit is reached.

`telos run start` records its slug in `<workspace>/active`. The installed hooks use that pointer to gate only paths declared by `<workspace>/project.yml` against the active Feature SPEC.

## Project verification and scope evidence

`<workspace>/project.yml` keeps repository-specific checks out of prompts. Optional `risks` run only for matching changed paths; `scopes` declares coverage dimensions used by acceptance criteria.

```yaml
modules:
  - name: web
    paths: ["src/**"]
    verify: ["npm test"]
risks:
  - id: secret-literal
    when: ["src/**"]
    check: grep -rnE '(token|secret)=' src/
    fail_when: found
scopes: ["ios", "android"]
```

For a scoped criterion, provide evidence for every scope, then validate its presence. Telos Eval still decides whether that evidence is sufficient.

```markdown
- [ ] AC1 [scopes: ios, android] Login succeeds.
  - Evidence [ios]: iOS end-to-end test passed.
  - Evidence [android]: Android end-to-end test passed.
```

```bash
telos verify --changed --project-root .
telos evidence check --spec <workspace>/specs/payment-flow/payment-flow.spec.md --project-root .
```

Projects can make mechanical verification deterministic with `<workspace>/project.yml`. `telos verify --changed` combines tracked changes from `HEAD` with untracked, non-ignored files, selects every matching module, then runs only that module's declared commands. An empty `verify` list requires manual verification and cannot pass automatically.

The commands in `verify` and `risks[].check` run with your permissions. Review changes to `project.yml` before executing them, especially changes from an untrusted pull request.

```yaml
modules:
  - name: web
    paths: ["src/**"]
    verify: ["npm test", "npm run lint"]
```

```bash
telos verify --changed --project-root .
telos run status --spec payment-flow --project-root .
```

For first-time setup and diagnostics:

```bash
telos init --project-root .
telos doctor --project-root .
```

`init` creates one `paths: ["**"]` module and infers at most one verification command from repository markers. It writes `verify: []` when detection is uncertain and never edits `.gitignore`. `doctor` parses the configuration, reports module path matches, checks every configured command, and warns about a leftover project `.telos/` directory.

## History and review

`verify --changed` stores a worktree fingerprint on an active run. Eval recording refuses a missing or stale snapshot, so code changed after verification cannot be approved accidentally. Reusing a completed slug archives its prior state and Markdown reports.

```bash
telos history --since 7d --project-root .
```

`$review` / `/telos:review` turns repeated rejection history into report-only prevention proposals. It prefers regression tests, then tool-managed lint/type rules, then an expressible risk check. It never edits `project.yml`. Optional risk metadata (`added`, `origin`, `caught`) supports this human review; a stale risk with `caught: 0` is a review candidate, never an automatic deletion.


## Principles

- **Spec before execution** — work begins with an explicit completion contract.
- **Capabilities over providers** — choose skills by what they can do, not their name or installation order.
- **Evidence over intent** — implementation is complete only when evaluation evidence supports the acceptance criteria.
- **Safe, bounded loops** — do not retry blindly; stop when user judgment or a new capability is required.
- **Codex and Claude Code together** — the same V2 workflow ships for both environments.

## Development

```bash
npm ci
npm test
npm run check:release
npm pack --dry-run
```

The npm package ships the Node CLI and both plugin bundles. GitHub Actions tests Node 20, 22, and 24; GitHub Releases can publish verified versions to npm through Trusted Publishing.
