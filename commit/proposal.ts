// Private, single-use proposals binding an approved commit preview to the Git
// content it was built from. Apply revalidates that content, so age alone never
// invalidates a proposal; the retention period only sweeps abandoned files.

import { randomBytes } from "node:crypto"
import { chmod, lstat, mkdir, readFile, readdir, rm, stat, unlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { HeadState } from "./git.ts"

export const PROPOSAL_RETENTION_MS = 24 * 60 * 60 * 1000
const ID_PATTERN = /^[0-9a-f]{24}$/

export interface ProposalGroup {
  number: number
  mode: "all" | "paths"
  message: string
  paths: string[]
  force: string[]
  entries: string[] | null
  tree: string
  changed: string[]
  stat: string
  nameStatus: string
}

export interface Proposal {
  version: 1
  id: string
  createdAt: string
  session: string
  worktree: string
  ref: HeadState
  amend: boolean
  amendParents: string[] | null
  scope: "all" | "partial" | "message-only"
  baseTree: string
  message: string | null
  groups: ProposalGroup[]
  possibleSecretFiles: string[]
  /** Changes the preview leaves uncommitted. Absent on proposals from older versions. */
  remainingPaths?: string[]
}

function home(): string {
  return path.join(os.tmpdir(), `opencode-commit-${process.getuid?.() ?? "user"}`)
}

export function proposalPath(id: string): string {
  if (!ID_PATTERN.test(id)) throw new Error(`invalid proposal id: ${id}`)
  return path.join(home(), `${id}.json`)
}

export function messagePath(id: string): string {
  if (!ID_PATTERN.test(id)) throw new Error(`invalid proposal id: ${id}`)
  return path.join(home(), `${id}.msg`)
}

async function ensureHome(): Promise<string> {
  const dir = home()
  if (await checkHome(dir)) return dir
  try {
    await mkdir(dir, { mode: 0o700 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
  }
  if (await checkHome(dir)) return dir
  throw new Error(`could not create a private proposal directory at ${dir}`)
}

/** Reject symlinks and directories owned by someone else before chmod. */
async function checkHome(dir: string): Promise<boolean> {
  const info = await lstat(dir).catch(() => undefined)
  if (!info) return false
  if (info.isSymbolicLink()) throw new Error(`refusing symlinked proposal directory: ${dir}`)
  if (!info.isDirectory()) throw new Error(`proposal path is not a directory: ${dir}`)
  const uid = process.getuid?.()
  if (uid !== undefined && info.uid !== uid) {
    throw new Error(`refusing proposal directory owned by another user: ${dir}`)
  }
  await chmod(dir, 0o700)
  return true
}

async function drop(id: string): Promise<void> {
  await unlink(proposalPath(id)).catch(() => undefined)
  await rm(messagePath(id), { force: true })
}

export async function sweepAbandoned(): Promise<void> {
  const dir = home()
  if (!(await checkHome(dir))) return
  const names = await readdir(dir).catch(() => [] as string[])
  const cutoff = Date.now() - PROPOSAL_RETENTION_MS
  for (const name of names) {
    if (name.endsWith(".msg")) {
      const file = path.join(dir, name)
      const info = await stat(file).catch(() => undefined)
      if (info && info.mtimeMs < cutoff) await rm(file, { force: true })
      continue
    }
    if (!name.endsWith(".json")) continue
    const file = path.join(dir, name)
    const proposal = await readProposalFile(file)
    // Message files are only written after consumption, so the .msg branch above
    // cleans them up; removing one here could delete an in-flight apply's message.
    if (!proposal || !(Date.parse(proposal.createdAt) >= cutoff)) {
      await unlink(file).catch(() => undefined)
    }
  }
}

async function readProposalFile(file: string): Promise<Proposal | undefined> {
  try {
    const parsed = JSON.parse(await readFile(file, "utf8")) as Proposal
    return parsed?.version === 1 && typeof parsed.id === "string" && ID_PATTERN.test(parsed.id)
      ? parsed
      : undefined
  } catch {
    return undefined
  }
}

/** Drop older proposals from the same session and worktree. */
export async function supersede(session: string, worktree: string, keepId: string): Promise<void> {
  const dir = home()
  if (!(await checkHome(dir))) return
  const names = await readdir(dir).catch(() => [] as string[])
  for (const name of names) {
    if (!name.endsWith(".json")) continue
    const file = path.join(dir, name)
    const proposal = await readProposalFile(file)
    if (proposal && proposal.id !== keepId && proposal.session === session && proposal.worktree === worktree) {
      await drop(proposal.id)
    }
  }
}

export async function writeProposal(proposal: Proposal): Promise<void> {
  await ensureHome()
  await writeFile(proposalPath(proposal.id), JSON.stringify(proposal, null, 2), { mode: 0o600 })
}

export async function loadProposal(id: string): Promise<Proposal> {
  if (!(await checkHome(home()))) throw new Error(`proposal ${id} not found; preview it again`)
  const proposal = await readProposalFile(proposalPath(id))
  if (!proposal) throw new Error(`proposal ${id} not found; preview it again`)
  return proposal
}

/** The newest unused proposal for a worktree, from any session. */
export async function latestProposal(worktree: string): Promise<Proposal | undefined> {
  const dir = home()
  if (!(await checkHome(dir))) return undefined
  let latest: Proposal | undefined
  for (const name of await readdir(dir)) {
    if (!name.endsWith(".json")) continue
    const proposal = await readProposalFile(path.join(dir, name))
    if (proposal?.worktree !== worktree) continue
    if (!latest || proposal.createdAt > latest.createdAt) latest = proposal
  }
  return latest
}

/** Proposals are single-use: consumption happens before any index mutation. */
export async function consumeProposal(id: string): Promise<void> {
  try {
    await unlink(proposalPath(id))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`proposal ${id} not found; preview it again`)
    }
    throw error
  }
  await rm(messagePath(id), { force: true })
}

export async function writeMessageFile(id: string, message: string): Promise<string> {
  const file = messagePath(id)
  await ensureHome()
  await writeFile(file, message, { mode: 0o600 })
  return file
}

export function newProposalId(): string {
  return randomBytes(12).toString("hex")
}
