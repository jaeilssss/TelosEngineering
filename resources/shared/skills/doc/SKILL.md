---
name: doc
description: "Create or update project documentation in docs/ or doc/ from completed Feature SPECs or from a topic, after the user approves a plan. Use when the user writes $doc, or asks to document a finished SPEC or an existing feature."
---

# Project Documentation

Run `telos workspace --project-root .` first. This skill writes project documentation for people who read the repository. It never edits a SPEC, run state, eval report, or code, and it never commits.

## Modes

Choose the mode from the arguments after `$doc` / `/telos:doc`:

- **SPEC mode**: every argument is an existing SPEC slug in the Telos workspace. One or more slugs are allowed; combine them into one plan so a shared document is updated only once.
- **Topic mode**: any other text, such as `$doc 출고`. If any argument is not an existing SPEC slug, use Topic mode for the whole input and read the arguments that are existing slugs as related SPECs.
- If no argument is given, ask for a SPEC slug or a topic.

State the chosen mode on the first line of the plan.

## Workflow

1. Run `telos update-status codex --project-root .` in Codex or `telos update-status claude --project-root .` in Claude Code when the CLI is available. Show an update recommendation before continuing when one is returned.
2. Collect sources.
   - SPEC mode: for each slug, read `<workspace>/specs/<slug>/<slug>.spec.md` (fall back to legacy `SPEC.md` in the same directory). Read the PRD named in its `Discovery source` and the reports in `<workspace>/evals/<slug>/` when they exist. Run `telos run status --spec <slug> --project-root .`. If a SPEC's run status is not `complete` (including `idle`, `running`, `rejected`, `uncertain`, and `blocked`), tell the user that status and ask whether to continue before planning.
   - Topic mode: find related code by searching the topic, its English identifiers, and synonyms in file paths, class and function names, and test names. Read the related code, its tests, and the existing documents. Also read related SPECs and PRDs in the workspace when they exist. List the search terms and the code files you read in the plan. If no related code is found, do not create a document; report the search terms you used and stop.
3. Verify against the code. Do not document behavior that the current code does not confirm. When a SPEC or PRD describes behavior the code does not implement, leave it out of the documents and report the mismatch. Do not guess intent or business background that the code cannot confirm; mark it `Needs confirmation` (`확인 필요` in Korean documents) or ask the user.
4. Select the docs directory.
   - If only `docs/` exists, use `docs/`.
   - If only `doc/` exists, use `doc/`.
   - If neither exists, create `doc/`.
   - If both exist, ask the user which one to use.
5. Choose target documents. A matching document is a Markdown file in the docs directory whose title or headings cover the same feature area or ontology term. Update the heading section of a matching document that covers the feature. Create a new document named for the topic only when no matching document exists. Never create one document per SPEC slug.
6. Show the plan and wait. Present this table, then any `Needs confirmation` items and mismatches:

   | File | Action | Section | Change summary | Sources |
   |---|---|---|---|---|

   `Action` is `create` or `update`. `Sources` names the SPEC, PRD, eval report, existing document, or code files behind the change. Write only after the user approves the plan. When the user rejects or changes the plan, revise it and present it again without writing.
7. Write the approved changes, then check them (see Writing rules).

## Writing rules

- Only create or edit Markdown (`.md`) files inside the docs directory. Leave other files, such as `.html` or images, unchanged.
- Follow the existing document's style when updating it: heading structure, tone (for example `합니다` or `한다`), terminology, table and list usage, and code block conventions. Use the same language as that document.
- For a new document, follow the style and file naming of the nearest existing document in the same directory, including its language. Use the user's language when the directory has no documents.
- Use the default template only when the docs directory has no Markdown documents: Overview, Key concepts, How it works, Usage and configuration, Constraints and exceptions, Related code. Write the headings in the document's language.
- Give each document one purpose: concept explanation, how-to, or reference. State the intended reader and scope in the first paragraph.
- Replace outdated statements instead of appending. When behavior changed, edit or delete the old description. Keep unrelated sections unchanged.
- Do not include Telos process details such as AC numbers, iterations, run status, or workspace paths. Documents describe the system, not how it was built.
- Copy commands, configuration keys, API paths, and code examples from the current code.
- Do not include secrets, credentials, internal hostnames, or personal data.
- When you create a new document and the docs directory has an index (`README.md` or `index.md`), add a link to it from the existing index. Do not create an index that does not exist.

## After writing

Check that every relative link and referenced code path exists, and fix any that do not. Then report the changed files and the remaining Needs confirmation items. Do not commit; the user reviews the diff.
