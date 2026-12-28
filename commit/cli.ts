// cli.ts — the commit tools as shell commands, for agents and apps other than
// OpenCode. Works on the repository in the current directory.
//
// Usage: node <plugin dir>/cli.ts <command>
//   context [--amend]          print the context for writing a message
//   check                      stdin: { message, noType? }; prints the check result
//   prepare                    stdin: the prepare tool's input; prints the proposal
//   show [<proposal id>]       print a proposal, by default this worktree's newest
//   apply <proposal id> [<group numbers>...]
//                              run apply.ts so that it outlives this process

import { spawn } from "node:child_process"
import { mkdtemp, open, readFile, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { text } from "node:stream/consumers"
import { openRepo } from "./git.ts"
import { check, gitContext, prepareCommit, type PrepareInput } from "./index.ts"
import { latestProposal, loadProposal } from "./proposal.ts"

const USAGE = "usage: node cli.ts context [--amend] | check | prepare | show [id] | apply <id> [group numbers...]"

async function readInput(): Promise<Record<string, unknown>> {
  const input: unknown = JSON.parse(await text(process.stdin))
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new Error("stdin must be a JSON object")
  }
  return input as Record<string, unknown>
}

function print(value: unknown): void {
  console.log(JSON.stringify(value, null, 2))
}

async function show(id: string | undefined): Promise<void> {
  const proposal = id ? await loadProposal(id) : await latestProposal((await openRepo(process.cwd())).root)
  if (!proposal) return print(null)
  print({
    id: proposal.id,
    worktree: proposal.worktree,
    ref: proposal.ref.symref,
    amend: proposal.amend,
    message: proposal.message,
    groups: proposal.groups.map(({ number, message, stat, nameStatus }) => ({ number, message, stat, nameStatus })),
    possibleSecretFiles: proposal.possibleSecretFiles,
    remainingPaths: proposal.remainingPaths ?? [],
  })
}

/**
 * Callers such as a dialog kill their child when they close, which must not
 * interrupt a commit whose hooks are running. apply.ts gets its own session
 * and writes to a file, so it finishes even if this process is gone.
 */
async function apply(args: string[]): Promise<number> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "commit-apply-"))
  const log = path.join(dir, "log")
  try {
    const handle = await open(log, "w", 0o600)
    const child = spawn(process.execPath, [path.join(import.meta.dirname, "apply.ts"), ...args], {
      detached: true,
      stdio: ["ignore", handle.fd, handle.fd],
    })
    const code = await new Promise<number>((resolve, reject) => {
      child.on("error", reject)
      child.on("exit", (status) => resolve(status ?? 1))
    }).finally(() => handle.close())
    process.stdout.write(await readFile(log, "utf8"))
    return code
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function main([command, ...args]: string[]): Promise<number> {
  if (command === "context" && args.every((arg) => arg === "--amend")) {
    process.stdout.write(await gitContext({ amend: args.length > 0, cwd: process.cwd() }))
  } else if (command === "check" && args.length === 0) {
    print(check((await readInput()) as Parameters<typeof check>[0]))
  } else if (command === "prepare" && args.length === 0) {
    print(await prepareCommit({ ...((await readInput()) as unknown as PrepareInput), cwd: process.cwd() }))
  } else if (command === "show" && args.length <= 1) {
    await show(args[0])
  } else if (command === "apply" && args.length > 0) {
    return apply(args)
  } else {
    throw new Error(USAGE)
  }
  return 0
}

try {
  process.exitCode = await main(process.argv.slice(2))
} catch (error) {
  console.error(`error: ${(error as Error).message}`)
  process.exitCode = 1
}
