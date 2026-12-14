// Integration checks for the prepare/apply flow: `npm test`.
import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { commitMessage } from "./git.ts"
import { applyScript, git, setup, write, baseCommit, subjects, prepare, apply } from "./apply-helpers.ts"

test("split: applies approved groups in preview order and prints a base command", async (t) => {
  const { dir, cleanup } = setup()
  t.after(cleanup)
  baseCommit(dir)
  write(dir, "a", "one\n")
  write(dir, "b", "bee\n")
  write(dir, "c", "see\n")

  const prepared = await prepare(dir, {
    groups: [
      { paths: ["a"], message: "feat: add a" },
      { paths: ["b"], message: "feat: add b" },
    ],
  })
  assert.equal(prepared.ok, true)
  assert.deepEqual(
    prepared.groups?.map((group) => group.number),
    [1, 2],
  )
  assert.equal(prepared.applyCommand, `node '${applyScript}' ${prepared.id}`)
  assert.deepEqual(prepared.remainingPaths, ["c"])

  const noSelectors = apply(dir, prepared.id ?? "")
  assert.notEqual(noSelectors.status, 0)
  assert.match(noSelectors.output, /select the approved groups: 1, 2/)

  const result = apply(dir, prepared.id ?? "", "2", "1")
  assert.equal(result.status, 0)
  assert.deepEqual(subjects(dir), ["feat: add b", "feat: add a", "chore: base"])
  assert.match(git(dir, "show", "--format=", "--name-only", "HEAD~1"), /^a$/m)
  assert.match(git(dir, "show", "--format=", "--name-only", "HEAD"), /^b$/m)
  assert.match(git(dir, "status", "--short"), /^\?\? c$/m)

  const reuse = apply(dir, prepared.id ?? "", "1")
  assert.notEqual(reuse.status, 0)
  assert.match(reuse.output, /not found/)
})

test("split: approved later group alone commits only that group", async (t) => {
  const { dir, cleanup } = setup()
  t.after(cleanup)
  baseCommit(dir)
  write(dir, "a", "one\n")
  write(dir, "b", "bee\n")

  const prepared = await prepare(dir, {
    groups: [
      { paths: ["a"], message: "feat: add a" },
      { paths: ["b"], message: "feat: add b" },
    ],
  })
  assert.equal(prepared.ok, true)

  const result = spawnSync("sh", ["-c", `${prepared.applyCommand} 2`], { cwd: dir, encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(subjects(dir), ["feat: add b", "chore: base"])
  assert.match(git(dir, "show", "--format=", "--name-only", "HEAD"), /^b$/m)
  assert.doesNotMatch(git(dir, "show", "--format=", "--name-only", "HEAD"), /^a$/m)
  assert.match(git(dir, "status", "--short"), /^\?\? a$/m)
})

test("prepare: no-op groups are refused and changed paths are actual", async (t) => {
  const { dir, cleanup } = setup()
  t.after(cleanup)
  baseCommit(dir)
  write(dir, "clean.txt", "clean\n")
  git(dir, "add", "--", "clean.txt")
  git(dir, "commit", "-q", "-m", "chore: clean")
  write(dir, "a", "one\n")

  const single = await prepare(dir, {
    message: "feat: add a",
    groups: [{ paths: ["a", "base.txt"] }],
  })
  assert.equal(single.ok, true)
  assert.deepEqual(single.groups?.[0]?.changed, ["a"])
  assert.match(single.groups?.[0]?.stat ?? "", /a \|/)

  await assert.rejects(
    prepare(dir, {
      groups: [
        { paths: ["a"], message: "feat: add a" },
        { paths: ["clean.txt"], message: "chore: nothing" },
      ],
    }),
    /group 2 has no changes/,
  )
})

test("moves a gitlink tracked in HEAD even if it was removed from the index", async (t) => {
  const { dir, cleanup } = setup()
  t.after(cleanup)
  const sub = mkdtempSync(path.join(os.tmpdir(), "commit-submodule-"))
  t.after(() => rmSync(sub, { recursive: true, force: true }))
  git(sub, "init", "-q", "-b", "main")
  git(sub, "config", "user.email", "test@example.com")
  git(sub, "config", "user.name", "Test")
  write(sub, "s", "one\n")
  git(sub, "add", "--", "s")
  git(sub, "commit", "-q", "-m", "chore: sub base")

  baseCommit(dir)
  git(dir, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "sub")
  git(dir, "commit", "-q", "-m", "chore: add submodule")
  write(path.join(dir, "sub"), "s", "two\n")
  git(path.join(dir, "sub"), "add", "--", "s")
  git(path.join(dir, "sub"), "commit", "-q", "-m", "chore: sub move")
  const subHead = git(path.join(dir, "sub"), "rev-parse", "HEAD").trim()
  git(dir, "rm", "--cached", "--", "sub")

  const prepared = await prepare(dir, {
    groups: [{ paths: ["sub"], message: "feat: move the submodule pointer" }],
  })
  assert.equal(prepared.ok, true)
  const result = apply(dir, prepared.id ?? "", "1")
  assert.equal(result.status, 0, result.output)
  assert.match(
    git(dir, "ls-tree", "HEAD", "sub"),
    new RegExp(`^160000 commit ${subHead}\\tsub$`, "m"),
  )
})

test("commits in an unborn repo and is single-use", async (t) => {
  const { dir, cleanup } = setup()
  t.after(cleanup)
  write(dir, "a", "one\n")

  const prepared = await prepare(dir, { message: "feat: add a" })
  assert.equal(prepared.ok, true)
  assert.equal(prepared.unborn, true)

  const result = apply(dir, prepared.id ?? "", "1")
  assert.equal(result.status, 0)
  assert.deepEqual(subjects(dir), ["feat: add a"])

  const reuse = apply(dir, prepared.id ?? "", "1")
  assert.notEqual(reuse.status, 0)
  assert.match(reuse.output, /not found/)
})

test("stages deletions and rename pairs as whole files", async (t) => {
  const { dir, cleanup } = setup()
  t.after(cleanup)
  baseCommit(dir)
  rmSync(path.join(dir, "base.txt"))
  write(dir, "moved.txt", "base\n")

  const prepared = await prepare(dir, {
    message: "refactor: move the base fixture",
    groups: [{ paths: ["base.txt", "moved.txt"] }],
  })
  assert.equal(prepared.ok, true)
  const result = apply(dir, prepared.id ?? "", "1")
  assert.equal(result.status, 0)
  assert.match(git(dir, "show", "--name-status", "--format=", "HEAD"), /^R100\tbase\.txt\tmoved\.txt$/m)
  assert.equal(git(dir, "status", "--short").trim(), "")
})

test("commits an explicitly selected deletion that is already staged", async (t) => {
  const { dir, cleanup } = setup()
  t.after(cleanup)
  baseCommit(dir)
  git(dir, "rm", "base.txt")
  write(dir, "unrelated", "keep out\n")

  const prepared = await prepare(dir, { message: "chore: remove base", groups: [{ paths: ["base.txt"] }] })
  const result = apply(dir, prepared.id ?? "")
  assert.equal(result.status, 0, result.output)
  assert.match(git(dir, "show", "--format=", "--name-status", "HEAD"), /^D\tbase\.txt$/m)
  assert.equal(git(dir, "status", "--short"), "?? unrelated\n")
})

test("forced ignored files are committed only when listed", async (t) => {
  const { dir, cleanup } = setup()
  t.after(cleanup)
  baseCommit(dir)
  write(dir, ".gitignore", "id_rsa\n")
  git(dir, "add", "--", ".gitignore")
  git(dir, "commit", "-q", "-m", "chore: ignore secret")
  write(dir, "a", "one\n")
  write(dir, "id_rsa", "sensitive\n")

  const prepared = await prepare(dir, {
    message: "feat: add a and the ignored fixture",
    force: ["id_rsa"],
  })
  assert.equal(prepared.ok, true)
  assert.deepEqual(prepared.possibleSecretFiles, ["id_rsa"])

  const result = apply(dir, prepared.id ?? "", "1")
  assert.equal(result.status, 0)
  assert.match(git(dir, "show", "--format=", "--name-only", "HEAD"), /^id_rsa$/m)
})

test("stores the approved message verbatim", async (t) => {
  const { dir, cleanup } = setup()
  t.after(cleanup)
  baseCommit(dir)
  write(dir, "a", "one\n")

  const message = "feat: keep this exactly\n\n# comment-like line\n\nwhy it matters.\n"
  const prepared = await prepare(dir, { message })
  assert.equal(prepared.ok, true)
  assert.equal(prepared.groups?.[0]?.message, message)

  const result = apply(dir, prepared.id ?? "", "1")
  assert.equal(result.status, 0)
  assert.equal(await commitMessage(dir, "HEAD"), message)
})

test("all-mode with force: a tracked-but-ignored file removed from the index leaves nothing remaining", async (t) => {
  const { dir, cleanup } = setup()
  t.after(cleanup)
  baseCommit(dir)
  write(dir, "ignored.txt", "ignored\n")
  git(dir, "add", "--", "ignored.txt")
  git(dir, "commit", "-q", "-m", "chore: add ignored fixture")
  write(dir, ".gitignore", "ignored.txt\n")
  git(dir, "add", "--", ".gitignore")
  git(dir, "commit", "-q", "-m", "chore: ignore the fixture")
  // Staged removal; the file stays on disk with its HEAD contents.
  git(dir, "rm", "--cached", "--", "ignored.txt")
  write(dir, "base.txt", "changed\n")

  const prepared = await prepare(dir, {
    message: "feat: change base and force the ignored fixture",
    force: ["ignored.txt"],
  })
  assert.equal(prepared.ok, true)
  assert.deepEqual(prepared.remainingPaths, [])

  const result = apply(dir, prepared.id ?? "", "1")
  assert.equal(result.status, 0, result.output)
  assert.doesNotMatch(git(dir, "status", "--porcelain"), /(^|\n).*ignored\.txt/)
})

test("prepare: a single all-mode group leaves no remaining paths", async (t) => {
  const { dir, cleanup } = setup()
  t.after(cleanup)
  baseCommit(dir)
  write(dir, "a", "one\n")
  write(dir, "b", "bee\n")

  const all = await prepare(dir, { message: "feat: add a and b" })
  assert.equal(all.ok, true)
  assert.deepEqual(all.remainingPaths, [])

  const split = await prepare(dir, {
    groups: [{ paths: ["a"], message: "feat: add a" }],
  })
  assert.equal(split.ok, true)
  assert.deepEqual(split.remainingPaths, ["b"])
})
