// Integration checks for the prepare/apply flow: `npm test`.
import { test } from "node:test"
import assert from "node:assert/strict"
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { gitContext, prepareCommit, type PrepareInput } from "./index.ts"
import { git, setup, write, baseCommit, subjects, blobOid, hasObject, prepare, apply, hook } from "./apply-helpers.ts"

test("context snapshot binds content edits without filename changes", async (t) => {
  const { dir, cleanup } = setup()
  t.after(cleanup)
  baseCommit(dir)
  write(dir, "a", "one\n")

  const context = await gitContext({ cwd: dir })
  const token = /== Snapshot ==\n([0-9a-f]{64})/.exec(context)?.[1]
  assert.ok(token)

  const prepared = await prepareCommit({ cwd: dir, message: "feat: add a", snapshot: token ?? "" })
  assert.equal(prepared.ok, true)

  write(dir, "a", "two\n")
  await assert.rejects(
    prepareCommit({ cwd: dir, message: "feat: add a", snapshot: token ?? "" }),
    /changed since commit.context/,
  )
  await assert.rejects(
    prepareCommit({ cwd: dir, message: "feat: add a" } as unknown as PrepareInput),
    /missing snapshot/,
  )

  const fresh = await gitContext({ cwd: dir })
  const freshToken = /== Snapshot ==\n([0-9a-f]{64})/.exec(fresh)?.[1] ?? ""
  const again = await prepareCommit({ cwd: dir, message: "feat: add a", snapshot: freshToken })
  assert.equal(again.ok, true)
})

test("split: a hook rewriting the first commit halts before the second", async (t) => {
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
  hook(
    dir,
    "commit-msg",
    'if [ ! -f .git/hook-ran ]; then printf \'\\nRewritten\\n\' >> "$1"; touch .git/hook-ran; fi',
  )

  const result = apply(dir, prepared.id ?? "", "1", "2")
  assert.notEqual(result.status, 0)
  assert.match(result.output, /message differs from the approved message/)
  assert.deepEqual(subjects(dir), ["feat: add a", "chore: base"])
  assert.doesNotMatch(git(dir, "show", "--format=", "--name-only", "HEAD"), /^b$/m)
  assert.match(git(dir, "status", "--short"), /^\?\? b$/m)
})

test("a failing pre-commit hook keeps the index staged and reports the error", async (t) => {
  const { dir, cleanup } = setup()
  t.after(cleanup)
  baseCommit(dir)
  write(dir, "a", "one\n")

  const prepared = await prepare(dir, { message: "feat: add a" })
  assert.equal(prepared.ok, true)
  hook(dir, "pre-commit", "exit 1")

  const result = apply(dir, prepared.id ?? "", "1")
  assert.notEqual(result.status, 0)
  assert.deepEqual(subjects(dir), ["chore: base"])
  assert.equal(git(dir, "diff", "--cached", "--name-only").trim(), "a")
  assert.match(result.output, /working tree:/)
})

test("does not remove a foreign index lock", async (t) => {
  const { dir, cleanup } = setup()
  t.after(cleanup)
  baseCommit(dir)
  write(dir, "a", "one\n")

  const prepared = await prepare(dir, { message: "feat: add a" })
  assert.equal(prepared.ok, true)
  const oid = blobOid(dir, "a")
  assert.equal(hasObject(dir, oid), false)
  const lock = path.join(dir, ".git", "index.lock")
  writeFileSync(lock, "")

  const result = apply(dir, prepared.id ?? "", "1")
  assert.notEqual(result.status, 0)
  assert.match(result.output, /could not lock the Git index/)
  assert.deepEqual(subjects(dir), ["chore: base"])
  assert.equal(existsSync(lock), true)
  assert.equal(hasObject(dir, oid), false)
})

test("keeps exported global hook config in force", async (t) => {
  const { dir, cleanup } = setup()
  t.after(cleanup)
  baseCommit(dir)
  write(dir, "a", "one\n")
  const prepared = await prepare(dir, { message: "feat: add a" })
  assert.equal(prepared.ok, true)

  const hooks = mkdtempSync(path.join(os.tmpdir(), "commit-hooks-"))
  const previous = process.env.GIT_CONFIG_GLOBAL
  try {
    writeFileSync(path.join(hooks, "pre-commit"), "#!/bin/sh\ntouch hook-ran\nexit 1\n")
    chmodSync(path.join(hooks, "pre-commit"), 0o755)
    const config = path.join(hooks, "gitconfig")
    writeFileSync(config, `[core]\n\thooksPath = ${hooks}\n`)
    process.env.GIT_CONFIG_GLOBAL = config

    const result = apply(dir, prepared.id ?? "", "1")
    assert.notEqual(result.status, 0)
    assert.deepEqual(subjects(dir), ["chore: base"])
    assert.equal(existsSync(path.join(dir, "hook-ran")), true)
  } finally {
    if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL
    else process.env.GIT_CONFIG_GLOBAL = previous
    rmSync(hooks, { recursive: true, force: true })
  }
})

test("previews and stale applies keep untracked blobs out of the real object store", async (t) => {
  const { dir, cleanup } = setup()
  t.after(cleanup)
  baseCommit(dir)
  write(dir, "a", "one\n")
  write(dir, ".env", "TOKEN=unique-preview-secret\n")
  const oid = blobOid(dir, ".env")
  assert.equal(hasObject(dir, oid), false)

  await gitContext({ cwd: dir })
  assert.equal(hasObject(dir, oid), false)

  const prepared = await prepare(dir, { message: "feat: add a and the env file" })
  assert.equal(prepared.ok, true)
  assert.match((prepared.groups?.[0]?.changed ?? []).join("\n"), /^\.env$/m)
  assert.equal(hasObject(dir, oid), false)

  write(dir, "a", "two\n")
  const stale = apply(dir, prepared.id ?? "", "1")
  assert.notEqual(stale.status, 0)
  assert.equal(hasObject(dir, oid), false)

  write(dir, "a", "one\n")
  const fresh = await prepare(dir, { message: "feat: add a and the env file" })
  assert.equal(fresh.ok, true)
  const result = apply(dir, fresh.id ?? "", "1")
  assert.equal(result.status, 0)
  assert.equal(hasObject(dir, oid), true)
  assert.match(git(dir, "show", "--format=", "--name-only", "HEAD"), /^\.env$/m)
})

test("older previews are superseded and age alone does not invalidate a proposal", async (t) => {
  const { dir, home, cleanup } = setup()
  t.after(cleanup)
  baseCommit(dir)
  write(dir, "a", "one\n")

  const first = await prepare(dir, { message: "feat: add a" })
  const second = await prepare(dir, { message: "feat: add a" })
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)

  const superseded = apply(dir, first.id ?? "", "1")
  assert.notEqual(superseded.status, 0)
  assert.match(superseded.output, /not found/)

  const file = path.join(home, `${second.id}.json`)
  const proposal = JSON.parse(readFileSync(file, "utf8"))
  proposal.createdAt = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString()
  proposal.expiresAt = new Date(0).toISOString()
  writeFileSync(file, JSON.stringify(proposal))
  const result = apply(dir, second.id ?? "", "1")
  assert.equal(result.status, 0, result.output)
  assert.deepEqual(subjects(dir), ["feat: add a", "chore: base"])
})

test("preparing sweeps abandoned proposals from other sessions", async (t) => {
  const { dir, home, cleanup } = setup()
  t.after(cleanup)
  baseCommit(dir)
  write(dir, "a", "one\n")

  const recent = await prepare(dir, { message: "feat: add a", session: "recent" })
  const abandoned = await prepare(dir, { message: "feat: add a", session: "abandoned" })
  const file = path.join(home, `${abandoned.id}.json`)
  const proposal = JSON.parse(readFileSync(file, "utf8"))
  proposal.createdAt = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString()
  writeFileSync(file, JSON.stringify(proposal))
  const staleMessage = path.join(home, `${abandoned.id}.msg`)
  const recentMessage = path.join(home, `${recent.id}.msg`)
  writeFileSync(staleMessage, "stale\n")
  writeFileSync(recentMessage, "recent\n")
  const old = new Date(Date.now() - 25 * 60 * 60 * 1000)
  utimesSync(staleMessage, old, old)
  const malformed = path.join(home, "malformed.json")
  writeFileSync(malformed, JSON.stringify({ version: 1, id: "../not-an-id" }))

  const next = await prepare(dir, { message: "feat: add a", session: "other" })
  assert.equal(next.ok, true)
  assert.equal(existsSync(file), false)
  assert.equal(existsSync(staleMessage), false)
  assert.equal(existsSync(malformed), false)
  assert.equal(existsSync(path.join(home, `${recent.id}.json`)), true)
  assert.equal(existsSync(recentMessage), true)
})

test("refuses a symlinked proposal directory", async (t) => {
  const { dir, home, cleanup } = setup()
  t.after(cleanup)
  baseCommit(dir)
  write(dir, "a", "one\n")
  const target = mkdtempSync(path.join(os.tmpdir(), "commit-target-"))
  t.after(() => rmSync(target, { recursive: true, force: true }))
  symlinkSync(target, home)

  await assert.rejects(prepare(dir, { message: "feat: add a" }), /symlinked proposal directory/)
})

test("commits on a detached HEAD without changing the ref", async (t) => {
  const { dir, cleanup } = setup()
  t.after(cleanup)
  baseCommit(dir)
  git(dir, "checkout", "-q", "--detach")
  write(dir, "a", "one\n")

  const prepared = await prepare(dir, { message: "feat: add a" })
  assert.equal(prepared.ok, true)
  assert.equal(prepared.detached, true)

  const result = apply(dir, prepared.id ?? "", "1")
  assert.equal(result.status, 0)
  assert.deepEqual(subjects(dir), ["feat: add a", "chore: base"])
  assert.equal(git(dir, "rev-parse", "--abbrev-ref", "HEAD").trim(), "HEAD")
})

test("works in a linked worktree with its own index", async (t) => {
  const { dir, cleanup } = setup()
  t.after(cleanup)
  baseCommit(dir)
  const linked = mkdtempSync(path.join(os.tmpdir(), "commit-wt-"))
  rmSync(linked, { recursive: true, force: true })
  t.after(() => rmSync(linked, { recursive: true, force: true }))
  git(dir, "worktree", "add", "-q", linked, "-b", "linked")
  write(linked, "a", "one\n")

  const prepared = await prepare(linked, { message: "feat: add a" })
  assert.equal(prepared.ok, true)
  assert.equal(prepared.worktree, realpathSync(linked))

  const result = apply(linked, prepared.id ?? "", "1")
  assert.equal(result.status, 0)
  assert.deepEqual(subjects(linked), ["feat: add a", "chore: base"])
  assert.equal(git(dir, "status", "--short").trim(), "")
})
