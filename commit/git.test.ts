// Unit checks for gitLimited and newline-safe repo discovery: `npm test`.
import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { assertNotInProgress, git, gitLimited, openRepo } from "./git.ts"

function rawGit(dir: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: dir, encoding: "utf8" })
}

function initRepo(dir: string): void {
  mkdirSync(dir, { recursive: true })
  rawGit(dir, "init", "-q", "-b", "main")
  rawGit(dir, "config", "user.email", "test@example.com")
  rawGit(dir, "config", "user.name", "Test")
  rawGit(dir, "config", "commit.gpgsign", "false")
}

async function tempDir(t: TestContext): Promise<string> {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "commit-git-")))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  return base
}

async function createCommittedRepo(t: TestContext, content: string): Promise<string> {
  const dir = path.join(await tempDir(t), "repo")
  initRepo(dir)
  writeFileSync(path.join(dir, "file.txt"), content)
  rawGit(dir, "add", "--", "file.txt")
  rawGit(dir, "commit", "-q", "-m", "chore: base")
  return dir
}

test("gitLimited: output under the limit is identical to git()", { timeout: 10_000 }, async (t) => {
  const dir = await createCommittedRepo(t, "hello\n")
  const limited = await gitLimited(dir, ["show", "HEAD:file.txt"], {}, 1000)
  assert.equal(limited.truncated, false)
  assert.equal(limited.text, await git(dir, ["show", "HEAD:file.txt"]))
})

test("gitLimited: ASCII output is truncated to exactly maxChars", { timeout: 10_000 }, async (t) => {
  const dir = await createCommittedRepo(t, "a".repeat(100) + "\n")
  const limited = await gitLimited(dir, ["show", "HEAD:file.txt"], {}, 10)
  assert.equal(limited.truncated, true)
  assert.equal(limited.text, "a".repeat(10))
})

test("gitLimited: the cut does not split a surrogate pair", { timeout: 10_000 }, async (t) => {
  // Emoji occupies UTF-16 units 4-5; cutting at 5 would leave its high surrogate last.
  const dir = await createCommittedRepo(t, "abcd\u{1f600}xyz\n")
  const limited = await gitLimited(dir, ["show", "HEAD:file.txt"], {}, 5)
  assert.equal(limited.truncated, true)
  const last = limited.text.charCodeAt(limited.text.length - 1)
  assert.ok(!(last >= 0xd800 && last <= 0xdbff), `lone high surrogate in ${JSON.stringify(limited.text)}`)
  assert.equal(limited.text, "abcd")
})

test("gitLimited: a failing command rejects with stderr in the message", { timeout: 10_000 }, async (t) => {
  const dir = await createCommittedRepo(t, "hello\n")
  // "fatal: Not a valid object name" appears only in Git's stderr, not in the args.
  await assert.rejects(gitLimited(dir, ["cat-file", "-p", "deadbeef"], {}, 1000), /fatal: Not a valid object name/)
})

test("gitLimited: decoder.end() on close cannot push text past maxChars", { timeout: 10_000 }, async (t) => {
  const dir = path.join(await tempDir(t), "repo")
  initRepo(dir)
  // Exactly maxChars ASCII bytes, then a lone 0xE2: decoder.write holds it back,
  // and decoder.end() would add U+FFFD past the cap unless the close path chops.
  writeFileSync(path.join(dir, "file.txt"), Buffer.concat([Buffer.from("a".repeat(10), "utf8"), Buffer.from([0xe2])]))
  rawGit(dir, "add", "--", "file.txt")
  rawGit(dir, "commit", "-q", "-m", "chore: base")
  const limited = await gitLimited(dir, ["show", "HEAD:file.txt"], {}, 10)
  assert.equal(limited.truncated, true)
  assert.ok(limited.text.length <= 10, `length ${limited.text.length}`)
  assert.equal(limited.text, "a".repeat(10))
})

test("gitLimited: an already-aborted signal rejects", { timeout: 10_000 }, async (t) => {
  const dir = await createCommittedRepo(t, "hello\n")
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(gitLimited(dir, ["rev-parse", "HEAD"], { signal: controller.signal }, 1000))
})

test("gitLimited: a nonexistent cwd rejects", { timeout: 10_000 }, async () => {
  await assert.rejects(gitLimited("/nonexistent-commit-test-dir", ["rev-parse", "HEAD"], {}, 1000))
})

test("gitLimited: truncation kills an external diff helper, not just git", { timeout: 15_000 }, async (t) => {
  const base = await tempDir(t)
  const dir = path.join(base, "repo")
  initRepo(dir)
  writeFileSync(path.join(dir, "file.txt"), "one\n")
  rawGit(dir, "add", "--", "file.txt")
  rawGit(dir, "commit", "-q", "-m", "chore: base")

  const pidFile = path.join(base, "helper.pid")
  const helper = path.join(base, "external-diff.sh")
  writeFileSync(
    helper,
    `#!/bin/sh\necho $$ > ${pidFile}\nhead -c 5000 /dev/zero | tr '\\0' 'x'\necho\nsleep 30\n`,
  )
  chmodSync(helper, 0o755)
  rawGit(dir, "config", "diff.external", helper)
  writeFileSync(path.join(dir, "file.txt"), "two\n")

  let helperPid: number | undefined
  t.after(() => {
    if (helperPid !== undefined) {
      try {
        process.kill(helperPid, "SIGKILL")
      } catch {
        // Already gone.
      }
    }
  })

  const started = Date.now()
  const limited = await gitLimited(dir, ["--no-pager", "diff", "HEAD"], { readOnly: true }, 100)
  const elapsed = Date.now() - started
  assert.equal(limited.truncated, true)
  assert.ok(elapsed < 2000, `took ${elapsed}ms`)

  // The helper writes its PID before sleeping; poll until the OS reports it gone.
  const deadline = Date.now() + 2000
  let gone = false
  while (Date.now() < deadline) {
    if (existsSync(pidFile)) {
      helperPid = Number(readFileSync(pidFile, "utf8").trim())
      try {
        process.kill(helperPid, 0)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") gone = true
      }
      if (gone) break
    }
    await new Promise((done) => setTimeout(done, 50))
  }
  assert.ok(gone, `external diff helper ${helperPid} still alive after truncation`)
})

test("openRepo and assertNotInProgress handle a newline in the repo path", { timeout: 20_000 }, async (t) => {
  const base = await tempDir(t)
  const plain = path.join(base, "repo")
  const newlineRepo = path.join(base, "repo\nname")
  initRepo(plain)
  initRepo(newlineRepo)

  const opened = await openRepo(newlineRepo)
  assert.equal(opened.root, realpathSync(newlineRepo))
  assert.ok(opened.gitDir.startsWith(opened.root + path.sep), opened.gitDir)
  assert.equal(opened.index, path.join(opened.gitDir, "index"))
  assert.equal(opened.objects, path.join(opened.root, ".git", "objects"))

  const subdir = path.join(newlineRepo, "sub")
  mkdirSync(subdir)
  assert.equal((await openRepo(subdir)).root, opened.root)

  await assertNotInProgress(opened.root)
  writeFileSync(path.join(opened.gitDir, "MERGE_HEAD"), "")
  await assert.rejects(assertNotInProgress(opened.root), /unfinished work.*MERGE_HEAD/)
  rmSync(path.join(opened.gitDir, "MERGE_HEAD"))

  writeFileSync(path.join(newlineRepo, "file.txt"), "hello\n")
  rawGit(newlineRepo, "add", "--", "file.txt")
  rawGit(newlineRepo, "commit", "-q", "-m", "chore: base")
  const linked = path.join(base, "linked")
  rawGit(newlineRepo, "worktree", "add", "-q", linked, "HEAD")
  const fromWorktree = await openRepo(linked)
  assert.equal(fromWorktree.root, realpathSync(linked))
  assert.equal(fromWorktree.index, path.join(fromWorktree.gitDir, "index"))
  assert.notEqual(fromWorktree.index, path.join(opened.gitDir, "index"))
  assert.equal(fromWorktree.objects, path.join(opened.root, ".git", "objects"))

  writeFileSync(path.join(fromWorktree.gitDir, "MERGE_HEAD"), "")
  await assert.rejects(assertNotInProgress(fromWorktree.root), /unfinished work.*MERGE_HEAD/)
  await assertNotInProgress(opened.root)
  rmSync(path.join(fromWorktree.gitDir, "MERGE_HEAD"))

  // A trailing newline in the directory name must not resolve to the sibling "repo".
  const trailing = path.join(base, "repo\n")
  initRepo(trailing)
  const fromTrailing = await openRepo(trailing)
  assert.equal(fromTrailing.root, realpathSync(trailing))
  assert.equal(fromTrailing.gitDir, path.join(fromTrailing.root, ".git"))
  assert.equal(fromTrailing.index, path.join(fromTrailing.root, ".git", "index"))
  assert.equal(fromTrailing.objects, path.join(fromTrailing.root, ".git", "objects"))
  await assertNotInProgress(fromTrailing.root)
})
