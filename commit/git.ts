// Git plumbing shared by the commit preview (prepare) and the apply CLI.
//
// All commands run with repository-routing and hook-disabling environment
// variables stripped, and read-only commands keep Git from refreshing the real
// index. Staging happens in a temporary GIT_INDEX_FILE; the real index is only
// written by apply.ts after the proposal has been re-verified.

import { execFile, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { StringDecoder } from "node:string_decoder"
import { constants } from "node:fs"
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"

const exec = promisify(execFile)
const MAX_BUFFER = 256 * 1024 * 1024

const STRIP_ENV = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_NAMESPACE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_PREFIX",
  "GIT_CONFIG",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_CEILING_DIRECTORIES",
  "GIT_DISCOVERY_ACROSS_FILESYSTEM",
  "GIT_OPTIONAL_LOCKS",
  "LEFTHOOK",
  "LEFTHOOK_EXCLUDE",
  "LEFTHOOK_BIN",
  "LEFTHOOK_CONFIG",
  "HUSKY",
]

export interface GitOptions {
  readOnly?: boolean
  env?: NodeJS.ProcessEnv
  signal?: AbortSignal
}

function envFor(options: GitOptions): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of STRIP_ENV) delete env[key]
  if (options.readOnly) env.GIT_OPTIONAL_LOCKS = "0"
  return { ...env, ...options.env }
}

/** Run Git and return stdout; errors carry the command, stderr, and stdout. */
export async function git(cwd: string, args: string[], options: GitOptions = {}): Promise<string> {
  try {
    const { stdout } = await exec("git", args, {
      cwd,
      env: envFor(options),
      encoding: "utf8",
      maxBuffer: MAX_BUFFER,
      signal: options.signal,
    })
    return stdout
  } catch (error) {
    const failure = error as { stderr?: string; stdout?: string; message?: string }
    const detail = [failure.stderr, failure.stdout]
      .map((part) => part?.trim())
      .filter(Boolean)
      .join("\n")
    throw new Error(`git ${args.join(" ")} failed${detail ? `:\n${detail}` : ""}`)
  }
}

export interface LimitedOutput {
  text: string
  truncated: boolean
}

/**
 * Like git(), but stop collecting (and kill Git) once stdout exceeds maxChars.
 * Non-truncated text is the full stdout; truncated text is the first maxChars.
 */
export function gitLimited(
  cwd: string,
  args: string[],
  options: GitOptions = {},
  maxChars: number,
): Promise<LimitedOutput> {
  return new Promise((resolve, reject) => {
    const decoder = new StringDecoder("utf8")
    let text = ""
    const stderrChunks: Buffer[] = []
    let stderrBytes = 0
    let settled = false
    let child: ReturnType<typeof spawn> | undefined
    let onAbort: (() => void) | undefined
    const stderrText = () => Buffer.concat(stderrChunks).toString("utf8")
    const settle = (action: () => void) => {
      if (settled) return
      settled = true
      if (onAbort) options.signal?.removeEventListener("abort", onAbort)
      action()
    }
    // Same shape as git(): stderr then stdout, trimmed, joined with "\n".
    const errorFor = (stdout: string, extra?: string) => {
      const detail = [stderrText(), stdout, extra]
        .map((part) => part?.trim())
        .filter(Boolean)
        .filter((part, i, all) => all.indexOf(part) === i)
        .join("\n")
      return new Error(`git ${args.join(" ")} failed${detail ? `:\n${detail}` : ""}`)
    }
    const truncate = (value: string): LimitedOutput => {
      if (value.length <= maxChars) return { text: value, truncated: false }
      let cut = value.slice(0, maxChars)
      // Do not split a surrogate pair at the cut.
      const last = cut.charCodeAt(cut.length - 1)
      if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1)
      return { text: cut, truncated: true }
    }
    const abortReason = () => {
      const reason = (options.signal as { reason?: unknown } | undefined)?.reason
      return reason instanceof Error ? reason.message : typeof reason === "string" ? reason : undefined
    }
    // Detached: git leads its own process group, so diff/textconv helpers die with it.
    const killProcessGroup = () => {
      const pid = child?.pid
      if (pid === undefined) return
      try {
        process.kill(-pid, "SIGTERM")
      } catch {
        // Best effort: the group may already be gone (ESRCH).
      }
    }

    if (options.signal?.aborted) {
      settle(() => reject(errorFor("", abortReason())))
      return
    }
    child = spawn("git", args, { cwd, env: envFor(options), detached: true })
    if (options.signal) {
      onAbort = () => {
        killProcessGroup()
        child?.stdout?.destroy()
        child?.stderr?.destroy()
        settle(() => reject(errorFor(text + decoder.end(), abortReason())))
      }
      options.signal.addEventListener("abort", onAbort, { once: true })
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      if (settled) return
      text += decoder.write(chunk)
      if (text.length > maxChars) {
        const result = truncate(text)
        text = result.text
        // Destroy both and settle now: a diff driver may hold inherited pipes open past close.
        child?.stdout?.destroy()
        child?.stderr?.destroy()
        killProcessGroup()
        settle(() => resolve(result))
      }
    })
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrBytes >= 64 * 1024) return
      const piece = chunk.subarray(0, 64 * 1024 - stderrBytes)
      stderrChunks.push(piece)
      stderrBytes += piece.length
    })
    child.on("error", (error) => {
      if (settled) return
      killProcessGroup()
      child?.stdout?.destroy()
      child?.stderr?.destroy()
      const extra = [abortReason(), error.message].filter(Boolean).join("\n") || undefined
      settle(() => reject(errorFor(text + decoder.end(), extra)))
    })
    child.on("close", (code) => {
      if (settled) return
      const stdout = text + decoder.end()
      if (code !== 0) {
        settle(() => reject(errorFor(stdout)))
        return
      }
      settle(() => resolve(truncate(stdout)))
    })
  })
}

/** Like git(), but undefined when Git exits nonzero. */
export async function tryGit(
  cwd: string,
  args: string[],
  options: GitOptions = {},
): Promise<string | undefined> {
  try {
    return await git(cwd, args, options)
  } catch {
    return undefined
  }
}

export async function exists(file: string): Promise<boolean> {
  return lstat(file).then(
    () => true,
    () => false,
  )
}

export interface Repo {
  root: string
  gitDir: string
  index: string
  objects: string
}

function absolutePath(root: string, value: string): string {
  return path.isAbsolute(value) ? value : path.resolve(root, value)
}

/** Remove Git's single trailing line terminator, preserving any "\n" inside (or ending) the value. */
function stripFinalNewline(value: string): string {
  return value.endsWith("\n") ? value.slice(0, -1) : value
}

/** Exactly count "\n"-terminated lines, each non-empty; extra lines mean a path contained "\n". */
function splitExactLines(text: string, count: number): string[] | undefined {
  if (!text.endsWith("\n") || text.split("\n").length !== count + 1) return undefined
  const lines = text.slice(0, -1).split("\n")
  return lines.every((line) => line.length > 0) ? lines : undefined
}

export async function openRepo(cwd: string): Promise<Repo> {
  // One call: output is "--is-inside-work-tree" then "--show-toplevel", in order.
  // Split only at the first "\n": the top path may itself contain newlines.
  const inside = (await tryGit(cwd, ["rev-parse", "--is-inside-work-tree", "--show-toplevel"], {
    readOnly: true,
  })) ?? ""
  const firstNewline = inside.indexOf("\n")
  const isInsideWorkTree = (firstNewline === -1 ? inside : inside.slice(0, firstNewline)).trim() === "true"
  const top = firstNewline === -1 ? "" : stripFinalNewline(inside.slice(firstNewline + 1))
  if (!isInsideWorkTree || !top) throw new Error("not inside a git working tree")
  const root = await realpath(top)
  // One call at the root, used only when it has exactly the expected 3 lines.
  const combined = await git(
    root,
    ["rev-parse", "--absolute-git-dir", "--git-path", "index", "--git-path", "objects"],
    { readOnly: true },
  )
  const lines = splitExactLines(combined, 3)
  if (lines) {
    const [gitDir, index, objects] = lines as [string, string, string]
    return {
      root,
      gitDir: stripFinalNewline(gitDir),
      index: absolutePath(root, stripFinalNewline(index)),
      objects: absolutePath(root, stripFinalNewline(objects)),
    }
  }
  const gitDir = stripFinalNewline(
    await git(root, ["rev-parse", "--absolute-git-dir"], { readOnly: true }),
  )
  return {
    root,
    gitDir,
    index: await gitPath(root, "index"),
    objects: await gitPath(root, "objects"),
  }
}

export async function gitPath(root: string, name: string): Promise<string> {
  const value = stripFinalNewline(await git(root, ["rev-parse", "--git-path", name], { readOnly: true }))
  return path.isAbsolute(value) ? value : path.resolve(root, value)
}

const IN_PROGRESS = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "sequencer", "rebase-merge", "rebase-apply"]

/** Refuse while Git has unfinished merge, rebase, cherry-pick, revert, or am state. */
export async function assertNotInProgress(root: string): Promise<void> {
  // One rev-parse call prints one line per --git-path, in argument order; a
  // path containing "\n" adds a line, so only trust an exact 6-line output.
  const pathsOut = await git(root, ["rev-parse", ...IN_PROGRESS.flatMap((name) => ["--git-path", name])], {
    readOnly: true,
  })
  const batched = splitExactLines(pathsOut, IN_PROGRESS.length)
  const paths = batched ?? (await Promise.all(IN_PROGRESS.map((name) => gitPath(root, name))))
  const present = await Promise.all(IN_PROGRESS.map((_, i) => exists(absolutePath(root, paths[i] as string))))
  const found: string[] = IN_PROGRESS.filter((_, i) => present[i])
  const unmergedOut = await git(root, ["ls-files", "-u", "-z"], { readOnly: true })
  const unmerged = unmergedOut.split("\0").filter(Boolean)
  if (unmerged.length > 0) found.push(`${unmerged.length} unmerged path(s)`)
  if (found.length > 0) {
    throw new Error(`Git has unfinished work (${found.join(", ")}); finish or abort it first`)
  }
}

export interface HeadState {
  symref: string | null
  oid: string | null
}

export async function headState(root: string): Promise<HeadState> {
  const symref = (await tryGit(root, ["symbolic-ref", "-q", "HEAD"], { readOnly: true }))?.trim() || null
  const oid = (await tryGit(root, ["rev-parse", "-q", "--verify", "HEAD"], { readOnly: true }))?.trim() || null
  return { symref, oid }
}

export async function emptyTree(root: string): Promise<string> {
  return (await git(root, ["hash-object", "-t", "tree", "/dev/null"], { readOnly: true })).trim()
}

export async function treeOf(root: string, commit: string): Promise<string> {
  return (await git(root, ["rev-parse", "--verify", `${commit}^{tree}`], { readOnly: true })).trim()
}

export async function commitParents(root: string, commit: string): Promise<string[]> {
  const line = (await git(root, ["rev-list", "--parents", "-n", "1", commit], { readOnly: true })).trim()
  return line.split(/\s+/).slice(1)
}

/** The exact message stored in a commit. */
export async function commitMessage(root: string, commit: string): Promise<string> {
  const raw = await git(root, ["cat-file", "commit", commit], { readOnly: true })
  const split = raw.indexOf("\n\n")
  return split === -1 ? "" : raw.slice(split + 2)
}

// Split-index metadata lives beside the real index, so copy it into the same
// temporary directory before flattening the copy.
export async function createTempIndex(root: string, realIndex: string) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "opencode-commit-index-"))
  const indexPath = path.join(dir, "index")
  try {
    if (await exists(realIndex)) {
      await copyFile(realIndex, indexPath)
      for (const name of await readdir(path.dirname(realIndex))) {
        if (name.startsWith("sharedindex.")) {
          await copyFile(path.join(path.dirname(realIndex), name), path.join(dir, name))
        }
      }
      await git(root, ["update-index", "--no-split-index"], { env: { GIT_INDEX_FILE: indexPath } })
    }
  } catch (error) {
    await rm(dir, { recursive: true, force: true })
    throw error
  }
  return {
    indexPath,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  }
}

export interface TempStore {
  dir: string
  real: string
  env: NodeJS.ProcessEnv
  cleanup: () => Promise<void>
}

/**
 * Git writes new blobs/trees here while the real object database is a
 * read-only alternate, so previews and stale applies leave no objects behind.
 */
export async function createTempStore(repo: Repo): Promise<TempStore> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "opencode-commit-objects-"))
  return {
    dir,
    real: repo.objects,
    env: {
      GIT_OBJECT_DIRECTORY: dir,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: repo.objects,
    },
    cleanup: () => rm(dir, { recursive: true, force: true }),
  }
}

/** Copy the objects written into the apply store to the permanent database. */
export async function migrateObjects(store: TempStore): Promise<void> {
  const buckets = await readdir(store.dir).catch(() => [] as string[])
  for (const bucket of buckets) {
    if (!/^[0-9a-f]{2}$/.test(bucket)) continue
    const source = path.join(store.dir, bucket)
    const target = path.join(store.real, bucket)
    await mkdir(target, { recursive: true })
    for (const name of await readdir(source)) {
      try {
        await copyFile(path.join(source, name), path.join(target, name), constants.COPYFILE_EXCL)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      }
    }
  }
}

export interface StageSpec {
  all?: boolean
  paths?: string[]
  force?: string[]
}

/** Stage into a temporary index only, using literal paths and worktree content. */
export async function stage(
  root: string,
  indexPath: string,
  spec: StageSpec,
  objects: NodeJS.ProcessEnv = {},
): Promise<void> {
  const env = { GIT_INDEX_FILE: indexPath, ...objects }
  if (spec.all) {
    await git(root, ["--literal-pathspecs", "add", "-A"], { env })
  } else if (spec.paths && spec.paths.length > 0) {
    const paths = []
    for (const file of spec.paths) {
      if (await exists(path.join(root, file)) || (await indexEntries(root, indexPath, [file])).length > 0) {
        paths.push(file)
      }
    }
    if (paths.length > 0) await git(root, ["--literal-pathspecs", "add", "-A", "--", ...paths], { env })
  }
  if (spec.force && spec.force.length > 0) {
    await git(root, ["--literal-pathspecs", "add", "-f", "--", ...spec.force], { env })
  }
}

export async function writeTree(
  root: string,
  indexPath: string,
  objects: NodeJS.ProcessEnv = {},
): Promise<string> {
  return (
    await git(root, ["write-tree"], {
      readOnly: true,
      env: { GIT_INDEX_FILE: indexPath, ...objects },
    })
  ).trim()
}

/** Index records for the given literal paths, sorted for comparison. */
export async function indexEntries(root: string, indexPath: string, paths: string[]): Promise<string[]> {
  if (paths.length === 0) return []
  const out = await git(root, ["--literal-pathspecs", "ls-files", "-s", "-z", "--", ...paths], {
    readOnly: true,
    env: { GIT_INDEX_FILE: indexPath },
  })
  return out.split("\0").filter(Boolean).sort()
}

export async function changedPaths(
  root: string,
  indexPath: string,
  baseTree: string,
  objects: NodeJS.ProcessEnv = {},
): Promise<string[]> {
  const out = await git(root, ["diff", "--cached", "--name-only", "--no-renames", "-z", baseTree], {
    readOnly: true,
    env: { GIT_INDEX_FILE: indexPath, ...objects },
  })
  return out.split("\0").filter(Boolean).sort()
}

export async function changedPathsBetween(
  root: string,
  fromTree: string,
  toTree: string,
  objects: NodeJS.ProcessEnv = {},
): Promise<string[]> {
  const out = await git(root, ["diff", "--name-only", "--no-renames", "-z", fromTree, toTree], {
    readOnly: true,
    env: objects,
  })
  return out.split("\0").filter(Boolean).sort()
}

export async function diffStatBetween(
  root: string,
  fromTree: string,
  toTree: string,
  objects: NodeJS.ProcessEnv = {},
): Promise<string> {
  return (
    await git(root, ["diff", "--stat", fromTree, toTree], { readOnly: true, env: objects })
  ).trimEnd()
}

export async function nameStatusBetween(
  root: string,
  fromTree: string,
  toTree: string,
  objects: NodeJS.ProcessEnv = {},
): Promise<string> {
  return (
    await git(root, ["diff", "--name-status", "-M", fromTree, toTree], { readOnly: true, env: objects })
  ).trimEnd()
}

export interface Snapshot {
  worktree: string
  ref: string | null
  head: string | null
  tree: string
}

/** The all-changes tree plus ref/HEAD, used to tie context drafting to prepare. */
export async function worktreeSnapshot(repo: Repo): Promise<Snapshot> {
  const head = await headState(repo.root)
  const store = await createTempStore(repo)
  const temp = await createTempIndex(repo.root, repo.index)
  try {
    await stage(repo.root, temp.indexPath, { all: true }, store.env)
    const tree = await writeTree(repo.root, temp.indexPath, store.env)
    return { worktree: repo.root, ref: head.symref, head: head.oid, tree }
  } finally {
    await temp.cleanup()
    await store.cleanup()
  }
}

export function snapshotToken(snapshot: Snapshot): string {
  return createHash("sha256")
    .update([snapshot.worktree, snapshot.ref ?? "", snapshot.head ?? "", snapshot.tree].join("\0"))
    .digest("hex")
}

export async function worktreeSnapshotToken(repo: Repo): Promise<string> {
  return snapshotToken(await worktreeSnapshot(repo))
}

const PATH_FORBIDDEN = /(^|\/)\.git(\/|$)/i

/** Validate a user-supplied path as a literal, worktree-relative file path. */
export function validatePath(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) throw new Error("paths must be non-empty strings")
  if (value.includes("\0")) throw new Error(`invalid path: ${JSON.stringify(value)}`)
  if (path.isAbsolute(value)) throw new Error(`paths must be relative to the repo root: ${value}`)
  const segments = value.split("/")
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new Error(`invalid path: ${value}`)
  }
  if (PATH_FORBIDDEN.test(value)) throw new Error(`refusing to touch Git metadata: ${value}`)
  return value
}

/** A path must be a file, a symlink, a tracked gitlink, or a tracked deletion. */
export async function assertFileOrTrackedDeletion(root: string, indexPath: string, file: string): Promise<void> {
  const stat = await lstat(path.join(root, file)).catch(() => undefined)
  if (stat?.isDirectory()) {
    const entry = await tryGit(root, ["--literal-pathspecs", "ls-files", "-s", "--", file], {
      readOnly: true,
      env: { GIT_INDEX_FILE: indexPath },
    })
    const headEntry = await tryGit(root, ["--literal-pathspecs", "ls-tree", "HEAD", "--", file], {
      readOnly: true,
    })
    const mode = entry?.trim().split(/\s+/)[0] || headEntry?.trim().split(/\s+/)[0]
    if (mode === "160000") return
    throw new Error(`path is a directory; list its files individually: ${file}`)
  }
  if (stat) return
  const tracked = await tryGit(root, ["--literal-pathspecs", "ls-files", "--error-unmatch", "--", file], {
    readOnly: true,
    env: { GIT_INDEX_FILE: indexPath },
  })
  if (
    tracked === undefined &&
    await tryGit(root, ["cat-file", "-e", `HEAD:${file}`], { readOnly: true }) === undefined
  ) {
    throw new Error(`path does not exist and is not tracked: ${file}`)
  }
}

export async function readFileBuffer(file: string): Promise<Buffer> {
  return readFile(file)
}
