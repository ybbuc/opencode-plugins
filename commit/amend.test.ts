// Integration checks for the prepare/apply flow: `npm test`.
import { test } from "node:test"
import assert from "node:assert/strict"
import { git, setup, write, baseCommit, subjects, prepare, apply } from "./apply-helpers.ts"

test("message-only amend rewrites the message only and refuses staged changes", async (t) => {
  const { dir, cleanup } = setup()
  t.after(cleanup)
  baseCommit(dir)
  const tree = git(dir, "rev-parse", "HEAD^{tree}").trim()
  write(dir, "dirty", "not staged\n")

  const prepared = await prepare(dir, {
    amend: true,
    messageOnly: true,
    message: "docs: reword the base commit",
  })
  assert.equal(prepared.ok, true)
  const result = apply(dir, prepared.id ?? "")
  assert.equal(result.status, 0)
  assert.deepEqual(subjects(dir), ["docs: reword the base commit"])
  assert.equal(git(dir, "rev-parse", "HEAD^{tree}").trim(), tree)
  assert.equal(git(dir, "diff", "--cached", "--name-only").trim(), "")

  git(dir, "add", "--", "dirty")
  await assert.rejects(
    prepare(dir, { amend: true, messageOnly: true, message: "docs: again" }),
    /message-only amend requires no staged changes/,
  )
})

test("amend refuses an unborn branch and multiple groups", async (t) => {
  const { dir, cleanup } = setup()
  t.after(cleanup)
  await assert.rejects(
    prepare(dir, { amend: true, messageOnly: true, message: "chore: nothing" }),
    /no commits yet/,
  )
  baseCommit(dir)
  write(dir, "a", "one\n")
  write(dir, "b", "bee\n")
  await assert.rejects(
    prepare(dir, {
      amend: true,
      groups: [{ paths: ["a"], message: "feat: a" }, { paths: ["b"], message: "feat: b" }],
    }),
    /amend takes a single group/,
  )
})

test("amend with selected changes keeps the commit count and parent", async (t) => {
  const { dir, cleanup } = setup()
  t.after(cleanup)
  baseCommit(dir)
  write(dir, "a", "one\n")

  const prepared = await prepare(dir, {
    amend: true,
    groups: [{ paths: ["a"], message: "feat: add a to the base" }],
  })
  assert.equal(prepared.ok, true)
  const result = apply(dir, prepared.id ?? "", "1")
  assert.equal(result.status, 0)
  assert.deepEqual(subjects(dir), ["feat: add a to the base"])
  assert.match(git(dir, "show", "--format=", "--name-only", "HEAD"), /^(a|base\.txt)$/m)
  assert.equal(git(dir, "rev-list", "--count", "HEAD").trim(), "1")
})
