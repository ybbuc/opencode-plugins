// Integration checks for the prepare/apply flow: `npm test`.
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { git, setup, write, baseCommit, subjects, prepare, apply } from "./apply-helpers.ts"

test("partial: refuses drift in a selected file without touching the real index", async (t) => {
  const { dir, cleanup } = setup()
  t.after(cleanup)
  baseCommit(dir)
  write(dir, "a", "one\n")
  write(dir, "b", "bee\n")
  const indexFile = path.join(dir, ".git", "index")
  const indexBefore = readFileSync(indexFile)

  const prepared = await prepare(dir, {
    message: "feat: add a",
    groups: [{ paths: ["a"] }],
  })
  assert.equal(prepared.ok, true)
  assert.deepEqual(prepared.groups?.[0]?.changed, ["a"])
  assert.deepEqual(readFileSync(indexFile), indexBefore)

  write(dir, "a", "two\n")
  const result = apply(dir, prepared.id ?? "", "1")
  assert.notEqual(result.status, 0)
  assert.match(result.output, /selected files changed since the preview/)
  assert.deepEqual(subjects(dir), ["chore: base"])
  assert.deepEqual(readFileSync(indexFile), indexBefore)
})

test("all: refuses a new file added after the preview", async (t) => {
  const { dir, cleanup } = setup()
  t.after(cleanup)
  baseCommit(dir)
  write(dir, "a", "one\n")

  const prepared = await prepare(dir, { message: "feat: add a" })
  assert.equal(prepared.ok, true)

  write(dir, "new", "surprise\n")
  const result = apply(dir, prepared.id ?? "", "1")
  assert.notEqual(result.status, 0)
  assert.match(result.output, /working tree changed since the preview/)
  assert.deepEqual(subjects(dir), ["chore: base"])
})

test("partial: refuses unrelated staged changes at preview and at apply", async (t) => {
  const { dir, cleanup } = setup()
  t.after(cleanup)
  baseCommit(dir)
  write(dir, "a", "one\n")
  write(dir, "b", "bee\n")
  git(dir, "add", "--", "b")

  await assert.rejects(
    prepare(dir, { message: "feat: add a", groups: [{ paths: ["a"] }] }),
    /staged changes outside the first group/,
  )

  git(dir, "reset", "-q", "--", "b")
  const prepared = await prepare(dir, {
    message: "feat: add a",
    groups: [{ paths: ["a"] }],
  })
  assert.equal(prepared.ok, true)

  write(dir, "c", "unrelated\n")
  const first = apply(dir, prepared.id ?? "", "1")
  assert.equal(first.status, 0)
  assert.match(git(dir, "show", "--format=", "--name-only", "HEAD"), /^a$/m)
  assert.doesNotMatch(git(dir, "show", "--format=", "--name-only", "HEAD"), /^(b|c)$/m)

  write(dir, "d", "dee\n")
  write(dir, "e", "eee\n")
  const second = await prepare(dir, {
    message: "feat: add d",
    groups: [{ paths: ["d"] }],
  })
  assert.equal(second.ok, true)
  git(dir, "add", "--", "e")

  const staged = apply(dir, second.id ?? "", "1")
  assert.notEqual(staged.status, 0)
  assert.match(staged.output, /staged changes outside the first selected group/)
  assert.deepEqual(subjects(dir), ["feat: add a", "chore: base"])
  assert.equal(git(dir, "diff", "--cached", "--name-only").trim(), "e")
})

test("refuses branch drift", async (t) => {
  const { dir, cleanup } = setup()
  t.after(cleanup)
  baseCommit(dir)
  write(dir, "a", "one\n")

  const prepared = await prepare(dir, {
    message: "feat: add a",
    groups: [{ paths: ["a"] }],
  })
  assert.equal(prepared.ok, true)

  git(dir, "checkout", "-q", "-b", "other")
  const result = apply(dir, prepared.id ?? "", "1")
  assert.notEqual(result.status, 0)
  assert.match(result.output, /HEAD moved since the preview/)
  assert.deepEqual(subjects(dir), ["chore: base"])

  const retry = apply(dir, prepared.id ?? "", "1")
  assert.match(retry.output, /not found/)
})

test("split: refuses a pre-staged later group at prepare and at apply", async (t) => {
  const { dir, cleanup } = setup()
  t.after(cleanup)
  baseCommit(dir)
  write(dir, "a", "one\n")
  write(dir, "b", "bee\n")
  const groups = [
    { paths: ["a"], message: "feat: add a" },
    { paths: ["b"], message: "feat: add b" },
  ]

  git(dir, "add", "--", "a")
  const firstStaged = await prepare(dir, { groups })
  assert.equal(firstStaged.ok, true)
  git(dir, "reset", "-q", "--", "a")

  git(dir, "add", "--", "b")
  await assert.rejects(prepare(dir, { groups }), /staged changes outside the first group/)

  git(dir, "reset", "-q", "--", "b")
  const prepared = await prepare(dir, { groups })
  assert.equal(prepared.ok, true)

  git(dir, "add", "--", "b")
  const result = apply(dir, prepared.id ?? "", "1", "2")
  assert.notEqual(result.status, 0)
  assert.match(result.output, /staged changes outside the first selected group/)
  assert.deepEqual(subjects(dir), ["chore: base"])
  assert.equal(git(dir, "diff", "--cached", "--name-only").trim(), "b")
})

test("split: refuses a later group edit before any commit", async (t) => {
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

  write(dir, "b", "changed\n")
  const result = apply(dir, prepared.id ?? "", "1", "2")
  assert.notEqual(result.status, 0)
  assert.match(result.output, /selected files changed since the preview \(group 2\)/)
  assert.deepEqual(subjects(dir), ["chore: base"])
})

test("refuses unfinished merge state at preview and at apply", async (t) => {
  const { dir, cleanup } = setup()
  t.after(cleanup)
  baseCommit(dir)
  write(dir, "a", "one\n")
  const prepared = await prepare(dir, { message: "feat: add a" })
  assert.equal(prepared.ok, true)
  writeFileSync(path.join(dir, ".git", "MERGE_HEAD"), `${git(dir, "rev-parse", "HEAD").trim()}\n`)

  await assert.rejects(prepare(dir, { message: "feat: add a" }), /unfinished work/)
  const result = apply(dir, prepared.id ?? "", "1")
  assert.notEqual(result.status, 0)
  assert.match(result.output, /unfinished work/)
  assert.deepEqual(subjects(dir), ["chore: base"])
})

test("a partial proposal refuses implicit deletions outside the selected paths", async (t) => {
  const { dir, cleanup } = setup()
  t.after(cleanup)
  const folder = path.join(dir, "nested")
  mkdirSync(folder)
  write(folder, "file", "tracked\n")
  git(dir, "add", "nested/file")
  git(dir, "commit", "-qm", "chore: add fixture")
  rmSync(folder, { recursive: true })
  write(dir, "nested", "replacement\n")

  await assert.rejects(
    prepare(dir, { message: "refactor: replace nested", groups: [{ paths: ["nested"] }] }),
    /would also change unselected paths:\nnested\/file/,
  )
  assert.equal(git(dir, "diff", "--cached", "--name-only"), "")
})
