// Tests for the shell commands other agents and apps use.
import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { existsSync, realpathSync } from "node:fs"
import path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { baseCommit, hook, setup, subjects, write } from "./apply-helpers.ts"

const script = path.join(import.meta.dirname, "cli.ts")

function cli(dir: string, args: string[], input?: unknown) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: dir,
    encoding: "utf8",
    input: input === undefined ? "" : JSON.stringify(input),
  })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

function snapshotOf(context: string): string {
  return /== Snapshot ==\n(.+)/.exec(context)?.[1] ?? ""
}

function prepare(dir: string, input: Record<string, unknown>) {
  const snapshot = snapshotOf(cli(dir, ["context"]).stdout)
  return JSON.parse(cli(dir, ["prepare"], { ...input, snapshot }).stdout)
}

test("cli: context, prepare, show, and apply commit the approved group", () => {
  const { dir, cleanup } = setup()
  try {
    baseCommit(dir)
    write(dir, "a.txt", "a\n")
    write(dir, "b.txt", "b\n")
    const proposal = prepare(dir, { message: "feat: add a", groups: [{ paths: ["a.txt"] }] })
    assert.equal(proposal.ok, true)

    const shown = JSON.parse(cli(dir, ["show", proposal.id]).stdout)
    assert.equal(shown.worktree, realpathSync(dir))
    assert.equal(shown.groups[0].message, proposal.groups[0].message)
    assert.match(shown.groups[0].nameStatus, /a\.txt/)
    assert.deepEqual(shown.remainingPaths, ["b.txt"])
    assert.deepEqual(JSON.parse(cli(dir, ["show"]).stdout), shown)

    const applied = cli(dir, ["apply", proposal.id])
    assert.equal(applied.status, 0, applied.stdout)
    assert.match(applied.stdout, /\?\? b\.txt/)
    assert.deepEqual(subjects(dir), ["feat: add a", "chore: base"])
    assert.equal(JSON.parse(cli(dir, ["show"]).stdout), null)
  } finally {
    cleanup()
  }
})

test("cli: check reports problems; bad usage and failed applies exit nonzero", () => {
  const { dir, cleanup } = setup()
  try {
    baseCommit(dir)
    assert.equal(JSON.parse(cli(dir, ["check"], { message: "x".repeat(80), noType: true }).stdout).ok, false)
    assert.match(cli(dir, ["push"]).stderr, /usage:/)
    const applied = cli(dir, ["apply", "0".repeat(24)])
    assert.equal(applied.status, 1)
    assert.match(applied.stdout, /not found; preview it again/)
  } finally {
    cleanup()
  }
})

test("cli: apply finishes the commit after its caller is killed", async () => {
  const { dir, cleanup } = setup()
  try {
    baseCommit(dir)
    hook(dir, "pre-commit", "touch .git/hook-started\nsleep 1")
    write(dir, "a.txt", "a\n")
    const proposal = prepare(dir, { message: "feat: add a" })
    const child = spawn(process.execPath, [script, "apply", proposal.id], { cwd: dir, detached: true, stdio: "ignore" })
    const waitFor = async (done: () => boolean) => {
      for (let i = 0; i < 100 && !done(); i++) await sleep(50)
      assert.ok(done())
    }
    await waitFor(() => existsSync(path.join(dir, ".git", "hook-started")))
    process.kill(-child.pid!, "SIGKILL")
    await waitFor(() => subjects(dir)[0] === "feat: add a")
    await sleep(300) // let apply finish its own checks before the repo is removed
  } finally {
    cleanup()
  }
})
