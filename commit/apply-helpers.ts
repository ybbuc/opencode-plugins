// Shared helpers for the apply integration tests.
import { execFileSync, spawnSync } from "node:child_process"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { openRepo, worktreeSnapshotToken } from "./git.ts"
import { prepareCommit, type PrepareInput } from "./index.ts"

export const applyScript = path.join(import.meta.dirname, "apply.ts")

export function git(dir: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: dir, encoding: "utf8" })
}

export function setup(): { dir: string; home: string; cleanup: () => void } {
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

export function write(dir: string, name: string, content: string): void {
  writeFileSync(path.join(dir, name), content)
}

export function baseCommit(dir: string): void {
  write(dir, "base.txt", "base\n")
  git(dir, "add", "--", "base.txt")
  git(dir, "commit", "-q", "-m", "chore: base")
}

export function subjects(dir: string): string[] {
  return git(dir, "log", "--format=%s").trim().split("\n").filter(Boolean)
}

export function blobOid(dir: string, file: string): string {
  return execFileSync("git", ["hash-object", "--", file], { cwd: dir, encoding: "utf8" }).trim()
}

export function hasObject(dir: string, oid: string): boolean {
  return spawnSync("git", ["cat-file", "-e", oid], { cwd: dir, encoding: "utf8" }).status === 0
}

export async function snapshot(dir: string): Promise<string> {
  return worktreeSnapshotToken(await openRepo(dir))
}

export async function prepare(dir: string, input: Omit<PrepareInput, "cwd" | "snapshot">) {
  return prepareCommit({ ...input, cwd: dir, snapshot: await snapshot(dir) })
}

export function apply(dir: string, id: string, ...selectors: string[]) {
  const result = spawnSync(process.execPath, [applyScript, id, ...selectors], {
    cwd: dir,
    env: { ...process.env },
    encoding: "utf8",
  })
  return { status: result.status, output: `${result.stdout ?? ""}${result.stderr ?? ""}` }
}

export function hook(dir: string, name: string, body: string): void {
  const file = path.join(dir, ".git", "hooks", name)
  writeFileSync(file, `#!/bin/sh\n${body}\n`)
  chmodSync(file, 0o755)
}
