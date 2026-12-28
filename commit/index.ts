// commit — OpenCode plugin, self-contained.
//
// Owns the commit skill (SKILL.md) and exposes its deterministic steps as typed
// tools:
//   tools.commit.context -> gitContext(): read-only working-tree context
//   tools.commit.check   -> reflow() then checkMessage(), for drafting
//   tools.commit.prepare -> prepareCommit(): bind the preview to Git content
//
// The judgment (what to commit, how to split, the message itself) stays in the
// skill, which setup() registers from the SKILL.md beside this file.

import { open, readFile, realpath, stat } from "node:fs/promises"
import path from "node:path"
import type { Plugin, Skill } from "@opencode/plugin"
import {
  assertFileOrTrackedDeletion,
  assertNotInProgress,
  changedPaths,
  changedPathsBetween,
  commitParents,
  createTempIndex,
  createTempStore,
  diffStatBetween,
  emptyTree,
  git,
  gitLimited,
  headState,
  indexEntries,
  nameStatusBetween,
  openRepo,
  stage,
  treeOf,
  validatePath,
  worktreeSnapshotToken,
  writeTree,
} from "./git.ts"
import {
  newProposalId,
  supersede,
  sweepAbandoned,
  writeProposal,
  type Proposal,
  type ProposalGroup,
} from "./proposal.ts"

const SUBJECT_LIMIT = 72
const TYPES = ["feat", "fix", "docs", "style", "refactor", "perf", "test", "build", "ci", "chore", "revert"]
const MAX_DIFF_CHARS = 120_000
const UNTRACKED_PREVIEW_BYTES = 4000
const MAX_PREVIEWS = 20

// Trailers ("Refs: #1", "Closes #2", "BREAKING CHANGE: x") are never joined or wrapped.
// ponytail: any "Word: " line counts, so prose starting that way is left unwrapped.
const TRAILER = /^([A-Za-z][A-Za-z0-9-]*|BREAKING CHANGE)(: | #)/
const SECRET_FILE = /(^|\/)(\.env(\..*)?|.*\.(pem|key|p12|pfx)|id_(rsa|dsa|ecdsa|ed25519)|credentials(\.json)?)$/i

// Length in characters, not UTF-16 units, so non-ASCII text measures correctly.
const len = (s: string) => [...s].length

/** Validate a commit message. Returns the problems found; empty means valid. */
export function checkMessage(text: string, { noType = false } = {}): string[] {
  const problems: string[] = []
  const lines = text.split("\n")
  const subject = lines[0] ?? ""

  // An optional ticket prefix ("ABC-123: ", "ABC-1/2/3: ") precedes everything else.
  const ticket = /^[A-Z][A-Z0-9]*-[0-9]+(\/[0-9]+)*: /.exec(subject)
  const subjectWithoutTicket = ticket ? subject.slice(ticket[0].length) : subject
  if (ticket && !subjectWithoutTicket) problems.push("nothing follows the ticket prefix")

  const typePattern = TYPES.join("|")
  if (!noType && !new RegExp(`^(${typePattern})(\\([^)]+\\))?!?: .+`).test(subjectWithoutTicket)) {
    problems.push(`subject must match '[TICKET-1: ]type(scope): summary' (types: ${TYPES.join(", ")})`)
  }

  const subjectLength = len(subject)
  if (subjectLength === 0) problems.push("subject line is empty")
  else if (subjectLength > SUBJECT_LIMIT) problems.push(`subject is ${subjectLength} chars; limit is ${SUBJECT_LIMIT}`)

  if (subject.endsWith(".")) problems.push("subject must not end with a period")

  if (!noType && new RegExp(`^(${typePattern})(\\([^)]+\\))?!?: [A-Z]`).test(subjectWithoutTicket)) {
    problems.push("summary should start lowercase after the colon")
  }

  if (lines.some((line) => line.startsWith("```"))) problems.push("message must not contain markdown code fences")
  if (lines.some((line) => /^\s*\*\s+/.test(line))) problems.push("use '-' for bullet points, not '*'")
  if (lines.some((line) => /^(summary|rationale|changes|description|why|context):/i.test(line))) {
    problems.push("remove section labels like 'Summary:' or 'Rationale:'")
  }

  const hasBody = lines.slice(1).some((line) => line.trim() !== "")
  if (hasBody && lines[1] !== "") problems.push("put a blank line between the subject and the body")

  return problems
}

function wrapLine(text: string, width: number, indent: string): string[] {
  if (len(text) <= width) return [text]
  const out: string[] = []
  let current = ""
  for (const word of text.split(" ").filter(Boolean)) {
    if (!current) current = out.length === 0 ? word : indent + word
    else if (len(current) + 1 + len(word) <= width) current += " " + word
    else {
      out.push(current)
      current = indent + word
    }
  }
  if (current) out.push(current)
  return out
}

/**
 * Reflow a commit message body to a fixed width. The subject, blank lines, and
 * trailers are kept as-is; prose paragraphs are re-wrapped with no indent, and
 * "- " bullets absorb their continuation lines, wrapping with a two-space indent.
 */
export function reflow(text: string, width = 70): string {
  const lines = text.replace(/\n$/, "").split("\n")
  const out = [lines[0] ?? ""]
  let i = 1
  while (i < lines.length) {
    const line = lines[i] ?? ""
    const trimmed = line.trim()
    if (!trimmed || TRAILER.test(trimmed)) {
      out.push(line)
      i++
      continue
    }

    let joined = trimmed
    i++
    while (i < lines.length) {
      const next = (lines[i] ?? "").trim()
      if (!next || TRAILER.test(next) || next.startsWith("- ")) break
      joined += " " + next
      i++
    }
    out.push(...wrapLine(joined, width, trimmed.startsWith("- ") ? "  " : ""))
  }
  return out.join("\n") + "\n"
}

function isInside(base: string, target: string): boolean {
  const rel = path.relative(base, target)
  return !(rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel))
}

function resolveError(action: string, input: string, error: unknown): Error {
  const failure = error as NodeJS.ErrnoException
  return new Error(`${action} directory ${input}: ${failure.code ?? "error"} ${failure.message}`)
}

/**
 * Resolve an optional folder inside the session directory to its real path,
 * refusing nonexistent paths, non-directories, and anything outside the base.
 */
export async function resolveDirectory(base: string, input?: string): Promise<string> {
  if (input === undefined) return base
  if (typeof input !== "string") {
    throw new Error(`directory must be a string: ${JSON.stringify(input)}`)
  }
  const fail = () => new Error(`directory must be inside the session directory ${base}: ${input}`)
  if (input === "~" || input.startsWith("~/")) {
    throw new Error(`directory does not expand ~; use a path inside the session directory ${base}`)
  }
  const realBase = await realpath(base)
  const lexical = path.resolve(realBase, input)
  let realTarget: string
  try {
    realTarget = await realpath(lexical)
  } catch (error) {
    if (!isInside(realBase, lexical)) throw fail()
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENOENT" || code === "ENOTDIR") throw new Error(`directory does not exist: ${input}`)
    throw resolveError("cannot resolve", input, error)
  }
  if (!isInside(realBase, realTarget)) throw fail()
  let info
  try {
    info = await stat(realTarget)
  } catch (error) {
    throw resolveError("cannot stat", input, error)
  }
  if (!info.isDirectory()) throw new Error(`not a directory: ${input}`)
  return realTarget
}

/**
 * Resolve an optional folder and verify the repository it opens belongs to the
 * session: inside the session directory, or the same repo that contains it.
 */
export async function resolveRepoDirectory(sessionDir: string, directory?: string): Promise<string> {
  if (directory === undefined) return sessionDir
  const dir = await resolveDirectory(sessionDir, directory)
  const root = (await openRepo(dir)).root
  const realSession = await realpath(sessionDir)
  if (isInside(realSession, root)) return dir
  const sessionRoot = await openRepo(sessionDir).then(
    (repo) => repo.root,
    () => undefined,
  )
  if (sessionRoot !== undefined && root === sessionRoot) return dir
  throw new Error(`repository root ${root} is outside the session directory ${realSession}: ${directory}`)
}

/**
 * Read-only working-tree context for writing a commit message. Everything
 * uncommitted counts; the index is ignored. Paths are relative to the repo root.
 */
export async function gitContext({
  amend = false,
  cwd,
  signal,
}: { amend?: boolean; cwd?: string; signal?: AbortSignal } = {}): Promise<string> {
  const gitIn = (dir: string | undefined, ...args: string[]) =>
    git(dir ?? process.cwd(), ["--no-pager", ...args], { readOnly: true, signal })
  const attempt = (promise: Promise<string>) => promise.catch(() => undefined)

  if (!(await attempt(gitIn(cwd, "rev-parse", "--is-inside-work-tree")))) {
    throw new Error("not inside a git working tree")
  }
  const worktree = await openRepo(cwd ?? process.cwd())
  const { root } = worktree
  const snapshot = await worktreeSnapshotToken(worktree)
  const repo = (...args: string[]) => gitIn(root, ...args)

  const branch = (await attempt(repo("symbolic-ref", "--short", "-q", "HEAD")))?.trim() || "(detached HEAD)"
  const empty = async () => (await repo("hash-object", "-t", "tree", "/dev/null")).trim()
  const hasHead = (await attempt(repo("rev-parse", "-q", "--verify", "HEAD"))) !== undefined

  let base = "HEAD"
  let baseLabel = "HEAD"
  if (!hasHead) {
    base = await empty()
    baseLabel = "empty tree (no commits yet)"
  } else if (amend) {
    base = (await attempt(repo("rev-parse", "-q", "--verify", "HEAD~1")))?.trim() || (await empty())
    baseLabel = "HEAD~1 (amending HEAD)"
  }

  const sections: string[] = [`== Repo root ==\n${root}`, `== Branch ==\n${branch}`]
  const log = await attempt(repo("log", "-10", "--pretty=format:%h %s"))
  sections.push(`== Recent commit subjects (style reference) ==\n${log?.trim() || "(no commits yet)"}`)
  if (amend && hasHead) {
    sections.push(`== Commit being amended ==\n${(await repo("log", "-1", "--pretty=format:%h %s%n%n%b")).trimEnd()}`)
  }
  sections.push(`== Working tree status ==\n${(await repo("status", "--short")).trimEnd()}`)

  const untracked = (await repo("ls-files", "--others", "--exclude-standard")).split("\n").filter(Boolean)
  const changedFiles = (await repo("diff", base, "--name-only")).split("\n").filter(Boolean)
  const possibleSecretFiles = [...changedFiles, ...untracked].filter((name) => SECRET_FILE.test(name))
  if (possibleSecretFiles.length > 0) {
    sections.push(`== WARNING: possible secret files — confirm before committing ==\n${possibleSecretFiles.join("\n")}`)
  }

  sections.push(`== Changes vs ${baseLabel} (summary) ==\n${(await repo("diff", base, "--stat")).trimEnd()}`)

  const limited = await gitLimited(
    root,
    ["--no-pager", "diff", base],
    { readOnly: true, signal },
    MAX_DIFF_CHARS,
  )
  let diff = limited.truncated
    ? `NOTE: diff truncated to ${MAX_DIFF_CHARS} chars. See the summary above for every file.\n` +
      `${limited.text}\n... [diff truncated] ...`
    : limited.text.trimEnd()
  sections.push(`== Changes vs ${baseLabel} (tracked) ==\n${diff}`)

  const previews: string[] = []
  for (const [index, name] of untracked.entries()) {
    previews.push(`--- ${name}`)
    if (index >= MAX_PREVIEWS) continue
    const file = path.join(root, name)
    const isFile = await stat(file).then((s) => s.isFile(), () => false)
    if (!isFile) continue
    const handle = await open(file)
    let prefix: Buffer
    try {
      const buf = Buffer.alloc(UNTRACKED_PREVIEW_BYTES)
      let offset = 0
      while (offset < UNTRACKED_PREVIEW_BYTES) {
        const { bytesRead } = await handle.read(buf, offset, UNTRACKED_PREVIEW_BYTES - offset, offset)
        if (bytesRead === 0) break
        offset += bytesRead
      }
      prefix = buf.subarray(0, offset)
    } finally {
      await handle.close()
    }
    // Skip binary (NUL byte) and empty files; only preview text.
    if (prefix.length > 0 && !prefix.includes(0)) previews.push(prefix.toString("utf8"))
  }
  if (untracked.length === 0) previews.push("(none)")
  else if (untracked.length > MAX_PREVIEWS) {
    previews.push(`NOTE: ${untracked.length} untracked files; only the first ${MAX_PREVIEWS} are previewed.`)
  }
  sections.push(`== Untracked files ==\n${previews.join("\n")}`)

  if (await worktreeSnapshotToken(worktree) !== snapshot) {
    throw new Error("the working tree or HEAD changed while collecting context; collect context again")
  }
  sections.push(`== Snapshot ==\n${snapshot}`)

  return sections.join("\n\n") + "\n"
}

/**
 * Reflow and validate a draft message.
 * Kept for message-only drafting; prepare() validates the messages it binds.
 */
export function check({
  message,
  noType = false,
}: {
  message: string
  noType?: boolean
}) {
  const formattedMessage = reflow(message)
  const problems = checkMessage(formattedMessage, { noType })
  return { ok: problems.length === 0, problems, message: formattedMessage }
}

export interface PrepareGroupInput {
  message?: string
  paths?: string[]
  force?: string[]
}

export interface PrepareInput {
  message?: string
  noType?: boolean
  amend?: boolean
  messageOnly?: boolean
  force?: string[]
  groups?: PrepareGroupInput[]
  snapshot: string
  cwd?: string
  session?: string
}

export interface PrepareGroupResult {
  number: number
  mode: "all" | "paths"
  paths: string[]
  message: string
  tree: string
  changed: string[]
  stat: string
  nameStatus: string
}

export interface PrepareResult {
  ok: boolean
  problems?: string[]
  id?: string
  worktree?: string
  ref?: string | null
  detached?: boolean
  head?: string | null
  unborn?: boolean
  amend?: boolean
  scope?: Proposal["scope"]
  message?: string | null
  applyCommand?: string
  groups?: PrepareGroupResult[]
  possibleSecretFiles?: string[]
  remainingPaths?: string[]
}

interface Spec {
  mode: "all" | "paths"
  message: string
  paths: string[]
  force: string[]
}

function dedupe(values: string[]): string[] {
  return [...new Set(values)]
}

function applyPath(): string {
  return path.join(import.meta.dirname, "apply.ts")
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/**
 * Bind a commit preview to the exact worktree, ref, HEAD, messages, and file
 * content it was built from. Read-only for the real index: staging happens in a
 * temporary index, and the result is a private, single-use proposal.
 */
export async function prepareCommit(input: PrepareInput): Promise<PrepareResult> {
  const amend = input.amend === true
  const messageOnly = input.messageOnly === true
  const groupsInput = input.groups ?? []
  const noType = input.noType === true

  if (messageOnly && !amend) throw new Error("messageOnly is only valid with amend")
  if (messageOnly && groupsInput.length > 0) throw new Error("messageOnly cannot be combined with groups")
  if (messageOnly && input.force && input.force.length > 0) throw new Error("messageOnly cannot force ignored paths")
  if (amend && groupsInput.length > 1) throw new Error("amend takes a single group")
  if (groupsInput.length > 0 && input.force && input.force.length > 0) {
    throw new Error("put force paths on the group, not the top level")
  }

  const rawMessages =
    groupsInput.length > 0
      ? groupsInput.map((group) => group.message ?? (groupsInput.length === 1 ? input.message ?? "" : ""))
      : [input.message ?? ""]
  const messages = rawMessages.map((message) => reflow(message))
  const problems: string[] = []
  messages.forEach((message, index) => {
    for (const problem of checkMessage(message, { noType })) {
      problems.push(groupsInput.length > 1 ? `group ${index + 1}: ${problem}` : problem)
    }
  })
  if (problems.length > 0) return { ok: false, problems }

  const repo = await openRepo(input.cwd ?? process.cwd())
  await assertNotInProgress(repo.root)
  if (!input.snapshot) throw new Error("missing snapshot from commit.context; collect context again")
  const snapshot = await worktreeSnapshotToken(repo)
  if (snapshot !== input.snapshot) {
    throw new Error(
      `the working tree or HEAD changed since commit.context; collect context again, or context was collected for a different repository (${repo.root}); pass the same directory to context and prepare`,
    )
  }
  const head = await headState(repo.root)
  if (amend && !head.oid) throw new Error("cannot amend: the branch has no commits yet")
  const baseTree = head.oid ? await treeOf(repo.root, head.oid) : await emptyTree(repo.root)

  let specs: Spec[] = []
  if (!messageOnly) {
    if (groupsInput.length === 0) {
      const force = dedupe((input.force ?? []).map(validatePath))
      specs = [{ mode: "all", message: messages[0] ?? "", paths: [], force }]
    } else {
      specs = groupsInput.map((group, index) => {
        const paths = dedupe((group.paths ?? []).map(validatePath))
        const force = dedupe((group.force ?? []).map(validatePath))
        if (paths.length === 0 && force.length === 0) throw new Error(`group ${index + 1} has no paths`)
        return { mode: "paths", message: messages[index] ?? "", paths, force }
      })
      const seen = new Set<string>()
      for (const spec of specs) {
        for (const file of [...spec.paths, ...spec.force]) {
          if (seen.has(file)) throw new Error(`path appears in more than one group: ${file}`)
          seen.add(file)
        }
      }
    }

    for (const spec of specs) {
      for (const file of [...spec.paths, ...spec.force]) {
        await assertFileOrTrackedDeletion(repo.root, repo.index, file)
      }
    }
  }

  const partial = specs.some((spec) => spec.mode === "paths")
  const groups: ProposalGroup[] = []
  let previousTree = baseTree
  let possibleSecretFiles: string[] = []
  let remainingPaths: string[] = []
  const store = await createTempStore(repo)
  try {
    if (messageOnly) {
      const temp = await createTempIndex(repo.root, repo.index)
      try {
        const tree = await writeTree(repo.root, temp.indexPath, store.env)
        if (tree !== baseTree) throw new Error("message-only amend requires no staged changes")
      } finally {
        await temp.cleanup()
      }
    } else if (partial) {
      const first = specs[0]
      const allowed = new Set([...(first?.paths ?? []), ...(first?.force ?? [])])
      const staged = await changedPaths(repo.root, repo.index, baseTree)
      const outside = staged.filter((file) => !allowed.has(file))
      if (outside.length > 0) {
        throw new Error(
          `the index already has staged changes outside the first group:\n${outside.join("\n")}\n` +
            "Commit or unstage them first; this proposal never rewrites the real index.",
        )
      }
    }

    if (!messageOnly) {
      const temp = await createTempIndex(repo.root, repo.index)
      try {
        for (const [index, spec] of specs.entries()) {
          await stage(
            repo.root,
            temp.indexPath,
            {
              all: spec.mode === "all",
              paths: spec.paths,
              force: spec.force,
            },
            store.env,
          )
          const tree = await writeTree(repo.root, temp.indexPath, store.env)
          if (tree === previousTree && !amend) throw new Error(`group ${index + 1} has no changes`)
          const files = [...spec.paths, ...spec.force]
          const changed = await changedPathsBetween(repo.root, previousTree, tree, store.env)
          const outside = spec.mode === "paths" ? changed.filter((file) => !files.includes(file)) : []
          if (outside.length > 0) {
            throw new Error(`group ${index + 1} would also change unselected paths:\n${outside.join("\n")}`)
          }
          groups.push({
            number: index + 1,
            mode: spec.mode,
            message: spec.message,
            paths: spec.paths,
            force: spec.force,
            entries: spec.mode === "paths" ? await indexEntries(repo.root, temp.indexPath, files) : null,
            tree,
            changed,
            stat: await diffStatBetween(repo.root, previousTree, tree, store.env),
            nameStatus: await nameStatusBetween(repo.root, previousTree, tree, store.env),
          })
          previousTree = tree
        }
      } finally {
        await temp.cleanup()
      }
      possibleSecretFiles = [...new Set(groups.flatMap((group) => group.changed))].filter((name) =>
        SECRET_FILE.test(name),
      )
    }

    // Only the single default all-mode proposal reaches this (explicit groups are "paths"): apply
    // sets the real index to its tree, so nothing remains — even if forced paths make it differ
    // from a plain `add -A`, where [] is still correct.
    if (groups.at(-1)?.mode === "all") {
      remainingPaths = []
    } else {
      const allIndex = await createTempIndex(repo.root, repo.index)
      try {
        await stage(repo.root, allIndex.indexPath, { all: true }, store.env)
        const allTree = await writeTree(repo.root, allIndex.indexPath, store.env)
        const allChanged = await changedPathsBetween(repo.root, baseTree, allTree, store.env)
        const committed = new Set(groups.flatMap((group) => group.changed))
        remainingPaths = allChanged.filter((file) => !committed.has(file))
      } finally {
        await allIndex.cleanup()
      }
    }
  } finally {
    await store.cleanup()
  }

  if (await worktreeSnapshotToken(repo) !== snapshot) {
    throw new Error("the working tree or HEAD changed while preparing the preview; collect context again")
  }
  const id = newProposalId()
  const proposal: Proposal = {
    version: 1,
    id,
    createdAt: new Date().toISOString(),
    session: input.session ?? "local",
    worktree: repo.root,
    ref: head,
    amend,
    amendParents: amend && head.oid ? await commitParents(repo.root, head.oid) : null,
    scope: messageOnly ? "message-only" : partial ? "partial" : "all",
    baseTree,
    message: messageOnly ? messages[0] ?? "" : null,
    groups,
    possibleSecretFiles,
    remainingPaths,
  }

  await sweepAbandoned()
  await writeProposal(proposal)
  await supersede(proposal.session, proposal.worktree, id)

  const command = ["node", shellQuote(applyPath()), id].join(" ")
  return {
    ok: true,
    id,
    worktree: proposal.worktree,
    ref: proposal.ref.symref,
    detached: proposal.ref.symref === null,
    head: proposal.ref.oid,
    unborn: proposal.ref.oid === null,
    amend,
    scope: proposal.scope,
    message: proposal.message,
    applyCommand: command,
    groups: groups.map((group) => ({
      number: group.number,
      mode: group.mode,
      paths: group.paths,
      message: group.message,
      tree: group.tree,
      changed: group.changed,
      stat: group.stat,
      nameStatus: group.nameStatus,
    })),
    possibleSecretFiles,
    remainingPaths,
  }
}

// Split "---\nname: ...\ndescription: ...\n---\nbody" into fields + body.
function parseSkill(text: string) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text)
  const frontmatter = match?.[1] ?? ""
  const content = match?.[2] ?? text
  const field = (key: string) => (new RegExp(`^${key}:\\s*(.*)$`, "m").exec(frontmatter)?.[1] ?? "").trim()
  return { name: field("name"), description: field("description"), content }
}

const plugin = {
  id: "commit",

  async setup(ctx) {
    const sessionDir = ctx.location.directory

    // The skill ships with the plugin, so register it from the local file.
    const skillFile = path.join(import.meta.dirname, "SKILL.md")
    const skill = parseSkill(await readFile(skillFile, "utf8"))
    await ctx.skill.transform((editor) => {
      editor.add({
        id: "commit" as Skill.ID,
        name: (skill.name || "commit") as Skill.Name,
        description: skill.description,
        path: skillFile as Skill.Info["path"],
        content: skill.content,
      })
    })

    await ctx.tool.transform((editor) => {
      editor.namespace({
        name: "commit",
        description: "Deterministic helpers for the commit skill",
      })

      editor.add({
        name: "context",
        description:
          "Read-only git context for writing a commit: branch, recent subjects, status, diff, untracked files, secret-file warnings.",
        input: {
          type: "object",
          properties: {
            amend: { type: "boolean" },
            directory: {
              type: "string",
              description:
                "A folder inside the session's directory, such as a nested repository or submodule. Relative paths resolve against the session's directory. Defaults to the session's directory.",
            },
          },
          additionalProperties: false,
        },
        options: { namespace: "commit" },
        execute: async (input, context) => {
          const { directory, ...rest } = input as { amend?: boolean; directory?: string }
          const repoDir = await resolveRepoDirectory(sessionDir, directory)
          return { content: await gitContext({ ...rest, cwd: repoDir, signal: context.signal }) }
        },
      })

      editor.add({
        name: "check",
        description:
          "Reflow and validate a draft commit message. Returns { ok, problems, message }. Use prepare to bind an approved message and files.",
        input: {
          type: "object",
          properties: {
            message: { type: "string" },
            noType: { type: "boolean" },
          },
          required: ["message"],
          additionalProperties: false,
        },
        options: { namespace: "commit" },
        execute: async (input) => ({
          content: JSON.stringify(await check(input as Parameters<typeof check>[0]), null, 2),
        }),
      })

      editor.add({
        name: "prepare",
        description:
          "Prepare a commit preview without touching the real index. Returns the proposal ID, groups with exact messages at groups[].message, remainingPaths, possibleSecretFiles, and applyCommand. Only a message-only amend uses the top-level message. Apply after user approval.",
        input: {
          type: "object",
          properties: {
            message: { type: "string" },
            noType: { type: "boolean" },
            amend: { type: "boolean" },
            messageOnly: { type: "boolean" },
            force: { type: "array", items: { type: "string" } },
            snapshot: { type: "string" },
            directory: {
              type: "string",
              description:
                "A folder inside the session's directory, such as a nested repository or submodule. Relative paths resolve against the session's directory. Defaults to the session's directory.",
            },
            groups: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  message: { type: "string" },
                  paths: { type: "array", items: { type: "string" } },
                  force: { type: "array", items: { type: "string" } },
                },
                additionalProperties: false,
              },
            },
          },
          required: ["snapshot"],
          additionalProperties: false,
        },
        options: { namespace: "commit" },
        execute: async (input, context) => {
          const { directory, ...rest } = input as PrepareInput & { directory?: string }
          const repoDir = await resolveRepoDirectory(sessionDir, directory)
          return {
            content: JSON.stringify(
              await prepareCommit({
                ...rest,
                cwd: repoDir,
                session: context.sessionID as string,
              }),
              null,
              2,
            ),
          }
        },
      })
    })
  },
} satisfies Plugin.Plugin

export default plugin
