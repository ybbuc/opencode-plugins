// Self-check for the commit plugin: `npm test`.
import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { check, checkMessage, gitContext, prepareCommit, reflow, resolveDirectory, resolveRepoDirectory } from "./index.ts"
import { apply, baseCommit, git, setup, subjects, write } from "./apply-helpers.ts"

test("checkMessage: subjects over 72 chars fail, with or without noType", () => {
  assert.match(checkMessage("x".repeat(80) + "\n", { noType: true })[0] ?? "", /80 chars/)
  assert.deepEqual(checkMessage("feat: add x\n"), [])
})

test("checkMessage: ticket prefixes are allowed before the type, or alone with noType", () => {
  assert.deepEqual(checkMessage("MYSECURITY-1629: fix(status): make link real\n"), [])
  assert.deepEqual(checkMessage("MYSECURITY-1547/1548: Address review findings\n", { noType: true }), [])
})

test("reflow: bullets wrap with a two-space indent; trailers stay on their own lines", () => {
  const message = `feat: x\n\n- one two three four five six seven eight nine ten eleven twelve thirteen\n\nwhy.\n\nRefs: #1\nCloses: #2\n`
  const expected = `feat: x

- one two three four five six
  seven eight nine ten eleven
  twelve thirteen

why.

Refs: #1
Closes: #2
`
  assert.equal(reflow(message, 30), expected)
})

test("gitContext: works in a repo with no commits", async () => {
  const repo = mkdtempSync(path.join(os.tmpdir(), "commit-test-"))
  execFileSync("git", ["init", "-q", repo])
  writeFileSync(path.join(repo, "a"), "hi\n")
  const context = await gitContext({ cwd: repo })
  assert.match(context, /empty tree \(no commits yet\)/)
  assert.match(context, /--- a\nhi/)
})

test("resolveDirectory: no input returns base", async () => {
  assert.equal(await resolveDirectory("/tmp/base"), "/tmp/base")
})

test("resolveDirectory: accepts a nested directory relative and absolute", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "commit-test-")))
  const base = path.join(root, "b")
  const nested = path.join(base, "nested", "deep")
  mkdirSync(nested, { recursive: true })
  assert.equal(await resolveDirectory(base, "nested/deep"), nested)
  assert.equal(await resolveDirectory(base, nested), nested)
  assert.equal(await resolveDirectory(base, "."), base)
})

test("resolveDirectory: refuses .. escape", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "commit-test-")))
  const base = path.join(root, "b")
  mkdirSync(base)
  await assert.rejects(resolveDirectory(base, ".."), /directory must be inside the session directory/)
  await assert.rejects(resolveDirectory(base, "../b/.."), /directory must be inside the session directory/)
})

test("resolveDirectory: refuses sibling with shared prefix", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "commit-test-")))
  const base = path.join(root, "b")
  const sibling = path.join(root, "bc")
  mkdirSync(base)
  mkdirSync(sibling)
  await assert.rejects(resolveDirectory(base, "../bc"), /directory must be inside the session directory/)
  await assert.rejects(resolveDirectory(base, sibling), /directory must be inside the session directory/)
})

test("resolveDirectory: refuses symlink pointing outside base", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "commit-test-")))
  const base = path.join(root, "b")
  const outside = path.join(root, "outside")
  mkdirSync(base)
  mkdirSync(outside)
  symlinkSync(outside, path.join(base, "link"))
  await assert.rejects(resolveDirectory(base, "link"), /directory must be inside the session directory/)
})

test("resolveDirectory: accepts symlink pointing inside base", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "commit-test-")))
  const base = path.join(root, "b")
  const target = path.join(base, "target")
  mkdirSync(target, { recursive: true })
  symlinkSync(target, path.join(base, "link"))
  assert.equal(await resolveDirectory(base, "link"), target)
})

test("resolveDirectory: refuses nonexistent path and non-directory", async () => {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "commit-test-")))
  writeFileSync(path.join(base, "file"), "x\n")
  await assert.rejects(resolveDirectory(base, "missing"), /directory does not exist/)
  await assert.rejects(resolveDirectory(base, "file"), /not a directory/)
})

test("resolveDirectory: refuses outside paths with the inside error even when missing or a file", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "commit-test-")))
  const base = path.join(root, "b")
  const outside = path.join(root, "outside")
  mkdirSync(base)
  mkdirSync(outside)
  writeFileSync(path.join(outside, "file"), "x\n")
  await assert.rejects(resolveDirectory(base, "../outside/missing"), /directory must be inside the session directory/)
  await assert.rejects(resolveDirectory(base, path.join(outside, "file")), /directory must be inside the session directory/)
})

test("resolveDirectory: refuses non-string input", async () => {
  await assert.rejects(
    resolveDirectory("/tmp/base", 42 as unknown as string),
    /directory must be a string/,
  )
})

test("resolveDirectory: refuses ~ paths", async () => {
  assert.equal(await resolveDirectory("/tmp/base", undefined), "/tmp/base")
  await assert.rejects(resolveDirectory("/tmp/base", "~"), /directory does not expand ~; use a path inside the session directory/)
  await assert.rejects(resolveDirectory("/tmp/base", "~/x"), /directory does not expand ~; use a path inside the session directory/)
})

test("resolveRepoDirectory: a subfolder of a nested repo resolves to that nested repo", async () => {
  const parent = realpathSync(mkdtempSync(path.join(os.tmpdir(), "commit-test-")))
  const nested = path.join(parent, "nested")
  const sub = path.join(nested, "sub")
  mkdirSync(sub, { recursive: true })
  execFileSync("git", ["init", "-q", parent])
  execFileSync("git", ["init", "-q", nested])
  const cwd = await resolveRepoDirectory(parent, "nested/sub")
  assert.equal(cwd, sub)
  const context = await gitContext({ cwd })
  assert.match(context, new RegExp("== Repo root ==\\n" + nested.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\n"))
})

test("resolveRepoDirectory: refuses a nested repo whose core.worktree points outside the session", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "commit-test-")))
  const session = path.join(root, "session")
  const nested = path.join(session, "nested")
  mkdirSync(nested, { recursive: true })
  execFileSync("git", ["init", "-q", nested])
  execFileSync("git", ["-C", nested, "config", "core.worktree", root])
  await assert.rejects(resolveRepoDirectory(session, "nested"))
})

test("prepareCommit: refuses a snapshot from a different repository and names it", async (t) => {
  const { dir, cleanup } = setup()
  t.after(cleanup)
  const parent = realpathSync(dir)
  baseCommit(parent)
  const nested = path.join(parent, "nested")
  mkdirSync(nested)
  git(nested, "init", "-q", "-b", "main")
  git(nested, "config", "user.email", "test@example.com")
  git(nested, "config", "user.name", "Test")
  git(nested, "config", "commit.gpgsign", "false")
  write(nested, "s", "base\n")
  git(nested, "add", "--", "s")
  git(nested, "commit", "-q", "-m", "chore: nested base")
  write(nested, "a", "one\n")
  const context = await gitContext({ cwd: nested })
  const token = /== Snapshot ==\n([0-9a-f]{64})/.exec(context)?.[1]
  assert.ok(token)
  await assert.rejects(
    prepareCommit({ cwd: parent, message: "feat: add a", snapshot: token ?? "" }),
    (error: Error) => {
      assert.match(error.message, /^the working tree or HEAD changed since commit.context; collect context again/)
      assert.match(error.message, /different repository/)
      assert.ok(error.message.includes(parent))
      return true
    },
  )
})

test("nested repo: apply is bound to the prepared worktree and commits only there", async (t) => {
  const { dir, cleanup } = setup()
  t.after(cleanup)
  const parent = realpathSync(dir)
  baseCommit(parent)
  const nested = path.join(parent, "nested")
  mkdirSync(nested)
  git(nested, "init", "-q", "-b", "main")
  git(nested, "config", "user.email", "test@example.com")
  git(nested, "config", "user.name", "Test")
  git(nested, "config", "commit.gpgsign", "false")
  write(nested, "s", "base\n")
  git(nested, "add", "--", "s")
  git(nested, "commit", "-q", "-m", "chore: nested base")
  write(nested, "a", "one\n")

  const cwd = await resolveRepoDirectory(parent, "nested")
  const context = await gitContext({ cwd })
  const token = /== Snapshot ==\n([0-9a-f]{64})/.exec(context)?.[1]
  assert.ok(token)
  const prepared = await prepareCommit({
    cwd,
    message: "feat: add a",
    snapshot: token ?? "",
    session: "nested-test",
  })
  assert.equal(prepared.ok, true)
  assert.equal(prepared.worktree, nested)

  const parentHead = git(parent, "rev-parse", "HEAD")
  const wrong = apply(parent, prepared.id ?? "", "1")
  assert.notEqual(wrong.status, 0)
  assert.match(wrong.output, /was prepared for/)

  const right = apply(nested, prepared.id ?? "", "1")
  assert.equal(right.status, 0, right.output)
  assert.deepEqual(subjects(nested), ["feat: add a", "chore: nested base"])
  assert.equal(git(parent, "rev-parse", "HEAD"), parentHead)
  assert.deepEqual(subjects(parent), ["chore: base"])
})

test("check: returns problems and the reflowed message", async () => {
  const bad = await check({ message: "x".repeat(80), noType: true })
  assert.equal(bad.ok, false)
  assert.equal(bad.message, "x".repeat(80) + "\n")

  const good = await check({ message: "feat: add x" })
  assert.deepEqual(good, { ok: true, problems: [], message: "feat: add x\n" })
})
