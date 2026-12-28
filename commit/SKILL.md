---
name: commit
description: Create a conventional-commit-style git commit from the current uncommitted changes, selecting all or a subset and splitting into multiple commits when needed. Use when the user asks to commit changes, write/generate a commit message, or make a conventional commit.
---

# Commit

Write and create a professional, conventional-commit-style commit from the changes in the working tree. The working tree is the source of truth: modified, deleted, and untracked files all count as "changes to commit". The git index is not consulted; staging is an internal step performed by the apply tool immediately before committing. Use the diff plus this session's context and reasoning to produce the message.

## Workflow

1. **Collect context.** Call the `tools.commit.context` tool (`amend: true` only if the user asks to amend the last commit). To commit a nested repository or submodule, pass `directory` (a folder inside the session's directory) and pass the same `directory` to `prepare`; commit inside the submodule first, then collect the parent repo's context again (the submodule commit changes the parent's pointer, so an earlier parent snapshot is stale) and commit the pointer. A linked git worktree inside the session shares refs and objects with its main repository, which may live outside the session; committing there updates that repository's branch. Read the branch, recent commit subjects (to match house style), working-tree status, the diff summary and diff, and untracked files. Paths are relative to the repo root. Keep the final `Snapshot` value: `prepare` requires it. If the working tree is clean, say so and stop, unless amending, where a message-only amend is valid. If it prints a **possible secret files** warning, ask the user before including those files.

2. **Resolve selection.** Default to **all** uncommitted changes.
   - If the user names files or asks to leave some out, select accordingly.
   - Otherwise, present the modified/untracked file list and proceed with all of it — no staging decision is required from the user. Only ask when the purpose is genuinely ambiguous.
   - If the user asks for a git-ignored file, pass it in that group's `force` list. Do not add it yourself.

3. **Decide whether to split.** If the changes mix unrelated concerns (e.g. a feature plus an unrelated chore, or several features), propose splitting into separate commits rather than one mixed commit. Skip this if the user asks for one commit. If the user asks to split, propose it even when the changes are cohesive; otherwise prefer a single commit for cohesive changes and do not split trivially. Splits are by whole file; if one file mixes concerns, ask the user rather than splitting hunks. If split:
   - Draft every message (steps 4–7), then bind all groups in one `prepare` call and confirm the numbered plan once in step 9, so the user picks which commits to make in their next reply.
   - Then run one apply invocation that selects the approved group numbers in preview order.

4. **Use two sources of truth.** Combine:
   - the **working-tree diff** — what is actually being committed, and
   - **this session's context** — what the user asked for, which files you changed, and why.

   Never invent intent the diff does not support. If the purpose is unclear, ask the user rather than guessing.

5. **Choose the type:** the type of the single dominant change, or `none` when recent subjects mostly have no type. Follow a type the user names (`type=none`, or "fix the parser" means `fix`). Add a scope when a clear module/area emerges, and a ticket prefix when recent subjects use one. See `references/message-format.md` for types, scope, and subject rules.

6. **Draft the message**, following `references/message-format.md`, which decides between brief and detailed. Honor a brief or detailed request from the user. Detailed is: subject line → blank line → `- ` bullets for distinct changes, if any → blank line → a one- or two-sentence paragraph explaining **why**.

7. **Reflow, then validate.** Pass each draft to the `tools.commit.check` tool with `noType: true` when the message has no type prefix. It reflows, validates, and returns `ok`, `problems`, and the final `message`. Fix every problem and call it again until `ok` is true.

8. **Bind the proposal.** Call `tools.commit.prepare` with the validated message, the `Snapshot` value from step 1 as `snapshot`, the same `noType` setting, and the same `directory` you passed to `context`, if any. Without `snapshot`, or if the worktree or HEAD changed since context, `prepare` refuses.
   - **single commit, all changes**: `{ message, snapshot }`.
   - **single commit, selected files**: `{ message, snapshot, groups: [{ paths }] }`, or the top-level `force` list for ignored files alongside all changes.
   - **split**: one `groups` array in commit order, each `{ message, paths, force? }`. One prepare call covers the whole plan.
   - **message-only amend**: `{ message, amend: true, messageOnly: true, snapshot }`. It refuses when anything is staged or the branch has no commits.
   - **amend with changes**: add `amend: true` and one group.

   `prepare` is read-only for the real index and stages into a temporary object directory, so preview blobs are not written to the repository's permanent object database. Apply copies approved objects there only after revalidation. Git clean filters (for example Git LFS) can still have their own side effects; this is not a no-filter guarantee. It returns either `ok: false` with `problems` (fix them and call it again) or a proposal with `id`, the exact messages, groups, each group's actual changed paths and stats, `possibleSecretFiles`, `remainingPaths`, and a base `applyCommand`. **Its preview is authoritative**: if the prepared changed paths or stats differ from the context you drafted against, stop and run `commit.context` again; do not proceed as if the drift were harmless. If it reports possible secret files, ask the user before step 10. Preparing again replaces older proposals from this session and worktree; the next prepare deletes unused proposals older than 24 hours. Age alone never invalidates a proposal. A group with no changes is refused (amends may keep a no-op group).

9. **Confirm.** Show the exact prepared message in a fenced `text` block, list each numbered group's actual changed paths and its `stat`, list `remainingPaths` that the proposal leaves uncommitted, note any secret-file warning, print the proposal's `worktree` (the repository being committed, so a parent repo can be told from a submodule), print the proposal `id`, and end the turn. Preparing in a different worktree does not invalidate an earlier proposal for another worktree. Wait for the user's response before any further tool calls.
   - **message field**: for a regular commit (single or split), the exact message is each group's `message` (`groups[0].message` for a single commit); the top-level `message` is `null`. A message-only amend is the opposite: it has no groups and its exact message is the top-level `message`.
   - **single commit**: list the prepared changed paths, print `groups[0].message` unchanged, and finish with: "Commit with this message?"
   - **split plan**: number each commit exactly as `prepare` numbered it, list its changed paths, and print its group `message` unchanged. Ask which numbered groups to make. Only selected groups are committed, in preview order.

   Wait for clear approval of the previewed message or selected commits before applying.

   If the user requests changes, apply them, re-run steps 7–8, then show the revised preview and end the turn again. The new prepare call invalidates the previous proposal.

10. **Apply.** After approval, run the proposal's `applyCommand` from the proposal's `worktree` (apply refuses a different repo). Set the shell tool's working directory (`workdir`) to the proposal's `worktree`, or prefix the command with `cd '<worktree>' &&`, and append the approved group numbers in preview order:

    ```bash
    cd '<worktree>' && node '/absolute/plugin/dir/apply.ts' <proposal id> <group numbers...>
    ```

    `applyCommand` is the base command with the proposal id and no selectors. For a single commit or a message-only amend, run it unchanged (do not alter its arguments); for a split, append only the approved group numbers, for example `1 2`. Selectors are required when the proposal has more than one group. The user's shell permission prompt is the final gate. Do not add Git options, do not run `git add` or `git commit` yourself, and never pass `--no-verify`. `apply.ts` re-checks the branch, HEAD, and staged content, then commits the selected groups with `git commit --cleanup=verbatim -F` and normal hooks. It refuses when the ref or selected files changed, when staged changes fall outside the first selected group, when a group's content changed, when Git has an unfinished merge/rebase/cherry-pick/revert/am or unmerged paths, or when the proposal was already used or no longer exists.

    If it fails, show its error and working-tree status verbatim and stop. Do not retry blindly: a used proposal stays used, so re-run the workflow and preview a fresh proposal. A multi-commit apply keeps commits that already landed before a failure.

    Because hooks run normally, a hook that rewrites the commit message or tree is detected after that commit exists: apply reports the deviation and stops, leaving earlier commits in place. The real index is compared under its lock before replacement, but another Git process or the working tree can still change between the final staged-tree check and `git commit`; that race window is small and documented.

11. **Report.** Show the apply output (it prints each commit and the resulting working-tree state). If the commit fails (hook rejection, nothing to commit, lock file), show the error verbatim and stop.

## Guardrails

- The default selection is every uncommitted change; do not commit only part of it silently. When splitting or when the user limits the selection, pass exactly that subset to `prepare` and keep files out of a commit they don't belong to.
- Only `apply.ts` writes the index and creates commits, after the user approves the preview. Never stage or commit before approval in step 9.
- Never add `Co-Authored-By`, sign-off, or tool/agent attribution unless the user explicitly asks.
- Never put secrets, tokens, or `.env` contents in the message; if the diff contains them, warn the user instead.
- If the user asks for a non-conventional message, set `type=none`, skip the type prefix, keep the subject/body structure, and validate with `noType: true`.
- Never run `push`, `reset`, `stash`, `checkout`, `restore`, or `tag`, even after approval: approval covers the commit, nothing else.

## Files

- `index.ts` — the plugin: `tools.commit.context` (`gitContext`), `tools.commit.check` (`reflow` + `checkMessage`), and `tools.commit.prepare` (`prepareCommit`).
- `apply.ts` — the guarded CLI that re-verifies a proposal and creates the commits.
- `cli.ts` — the same tools as shell commands, for agents and apps other than OpenCode.
- `git.ts`, `proposal.ts` — shared Git plumbing and the private proposal store.
- `references/message-format.md` — types, scope, subject, brief vs detailed.

Run `npm test` and `npm run typecheck` after editing.
