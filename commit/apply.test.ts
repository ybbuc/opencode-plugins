// Integration checks for the prepare/apply flow: `npm test`.
import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import { commitMessage, openRepo, worktreeSnapshotToken } from "./git.ts"
import { gitContext, prepareCommit, type PrepareInput } from "./index.ts"

const applyScript = path.join(import.meta.dirname, "apply.ts")

function git(dir: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: dir, encoding: "utf8" })
}

function setup(): { dir: string; home: string; cleanup: () => void } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "commit-it-"))
  const tmp = mkdtempSync(path.join(os.tmpdir(), "commit-tmp-"))
  const previousTmp = process.env.TMPDIR
  process.env.TMPDIR = tmp
  const home = path.join(tmp, `opencode-commit-${process.getuid?.() ?? "user"}`)
  git(dir, "init", "-q", "-b", "main")
  git(dir, "config", "user.email", "test@example.com")
  git(dir, "config", "user.name", "Test")
  git(dir, "config", "commit.gpgsign", "false")
  git(dir, "config", "core.excludesFile", "/dev/null")
  return {
    dir,
    home,
    cleanup: () => {
      rmSync(dir, { recursive: true, force: true })
      rmSync(tmp, { recursive: true, force: true })
      if (previousTmp === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = previousTmp
    },
  }
}

function write(dir: string, name: string, content: string): void {
  writeFileSync(path.join(dir, name), content)
}

function baseCommit(dir: string): void {
  write(dir, "base.txt", "base\n")
  git(dir, "add", "--", "base.txt")
  git(dir, "commit", "-q", "-m", "chore: base")
}

function subjects(dir: string): string[] {
  return git(dir, "log", "--format=%s").trim().split("\n").filter(Boolean)
}

function blobOid(dir: string, file: string): string {
  return execFileSync("git", ["hash-object", "--", file], { cwd: dir, encoding: "utf8" }).trim()
}

function hasObject(dir: string, oid: string): boolean {
  return spawnSync("git", ["cat-file", "-e", oid], { cwd: dir, encoding: "utf8" }).status === 0
}

async function snapshot(dir: string): Promise<string> {
  return worktreeSnapshotToken(await openRepo(dir))
}

async function prepare(dir: string, input: Omit<PrepareInput, "cwd" | "snapshot">) {
  return prepareCommit({ ...input, cwd: dir, snapshot: await snapshot(dir) })
}

function apply(dir: string, id: string, ...selectors: string[]) {
  const result = spawnSync(process.execPath, [applyScript, id, ...selectors], {
    cwd: dir,
    env: { ...process.env },
    encoding: "utf8",
  })
  return { status: result.status, output: `${result.stdout ?? ""}${result.stderr ?? ""}` }
}

function hook(dir: string, name: string, body: string): void {
  const file = path.join(dir, ".git", "hooks", name)
  writeFileSync(file, `#!/bin/sh\n${body}\n`)
  chmodSync(file, 0o755)
}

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
