// apply.ts — the only writer in the commit plugin.
//
// Usage: node <plugin dir>/apply.ts <proposal id> [<group numbers>...]
//
// Takes a previewed, unexpired, single-use proposal for the current worktree,
// re-verifies the ref, HEAD, and staged content, then commits the selected
// groups in preview order. It never pushes, never skips hooks, and never rolls
// the index back.

import { open, readFile, rename, rm, unlink } from "node:fs/promises"
import {
  assertNotInProgress,
  changedPaths,
  changedPathsBetween,
  commitMessage,
  commitParents,
  createTempIndex,
  createTempStore,
  git,
  headState,
  indexEntries,
  migrateObjects,
  openRepo,
  readFileBuffer,
  stage,
  treeOf,
  writeTree,
  type Repo,
  type TempStore,
} from "./git.ts"
import {
  consumeProposal,
  loadProposal,
  writeMessageFile,
  type Proposal,
  type ProposalGroup,
} from "./proposal.ts"

const ID_PATTERN = /^[0-9a-f]{24}$/
const SELECTOR = /^\d+$/

function describeRef(ref: { symref: string | null; oid: string | null }): string {
  if (!ref.oid) return `${ref.symref ?? "HEAD"} (unborn)`
  return `${ref.symref ?? "detached HEAD"} at ${ref.oid.slice(0, 12)}`
}

function parseSelectors(args: string[]): number[] {
  const tokens = args.flatMap((arg) => arg.split(/[,\s]+/)).filter(Boolean)
  for (const token of tokens) {
    if (!SELECTOR.test(token)) throw new Error(`selectors must be group numbers, not ${JSON.stringify(token)}`)
  }
  return [...new Set(tokens.map(Number))].sort((a, b) => a - b)
}

function selectGroups(proposal: Proposal, selectors: number[]): ProposalGroup[] {
  if (proposal.groups.length === 0) {
    if (selectors.length > 0) throw new Error("this proposal has no numbered groups")
    return []
  }
  if (selectors.length === 0) {
    if (proposal.groups.length > 1) {
      throw new Error(
        `select the approved groups: ${proposal.groups.map((group) => group.number).join(", ")}`,
      )
    }
    return proposal.groups
  }
  const chosen: ProposalGroup[] = []
  for (const number of selectors) {
    const group = proposal.groups.find((candidate) => candidate.number === number)
    if (!group) {
      throw new Error(`no group ${number}; this proposal has groups ${proposal.groups.map((g) => g.number).join(", ")}`)
    }
    chosen.push(group)
  }
  return chosen
}

async function assertHead(repo: Repo, proposal: Proposal, expectedOid: string | null): Promise<void> {
  const head = await headState(repo.root)
  if (head.symref !== proposal.ref.symref || head.oid !== expectedOid) {
    throw new Error(
      `HEAD moved during apply: expected ${describeRef({ symref: proposal.ref.symref, oid: expectedOid })}, ` +
        `found ${describeRef(head)}`,
    )
  }
}

async function stagedTree(repo: Repo): Promise<string> {
  const store = await createTempStore(repo)
  try {
    const temp = await createTempIndex(repo.root, repo.index)
    try {
      return await writeTree(repo.root, temp.indexPath, store.env)
    } finally {
      await temp.cleanup()
    }
  } finally {
    await store.cleanup()
  }
}

async function assertNoUnrelatedStaged(
  repo: Repo,
  proposal: Proposal,
  first: ProposalGroup,
): Promise<void> {
  if (first.mode === "all") return
  const allowed = new Set([...first.paths, ...first.force])
  const staged = await changedPaths(repo.root, repo.index, proposal.baseTree)
  const outside = staged.filter((file) => !allowed.has(file))
  if (outside.length > 0) {
    throw new Error(
      `the index has staged changes outside the first selected group:\n${outside.join("\n")}\n` +
        "Commit or unstage them first; nothing was changed.",
    )
  }
}

/** Rebuild in a temporary index and compare with what was previewed. */
async function verifySelection(repo: Repo, proposal: Proposal, groups: ProposalGroup[]): Promise<string[]> {
  if (proposal.groups.length === 0) {
    const tree = await stagedTree(repo)
    if (tree !== proposal.baseTree) {
      throw new Error("the index changed since the preview; a message-only amend allows no staged changes")
    }
    return []
  }

  if (proposal.scope === "partial" && groups[0]) {
    await assertNoUnrelatedStaged(repo, proposal, groups[0])
  }

  const trees: string[] = []
  let previousTree = proposal.baseTree
  const store = await createTempStore(repo)
  try {
    const temp = await createTempIndex(repo.root, repo.index)
    try {
      for (const group of groups) {
        await stage(repo.root, temp.indexPath, stageSpec(group), store.env)
        const tree = await writeTree(repo.root, temp.indexPath, store.env)
        if (group.mode === "all") {
          if (tree !== group.tree) {
            throw new Error(`the working tree changed since the preview (group ${group.number})`)
          }
        } else {
          const entries = await indexEntries(repo.root, temp.indexPath, [...group.paths, ...group.force])
          const changed = await changedPathsBetween(repo.root, previousTree, tree, store.env)
          if (
            JSON.stringify(entries) !== JSON.stringify(group.entries) ||
            JSON.stringify(changed) !== JSON.stringify(group.changed)
          ) {
            throw new Error(`selected files changed since the preview (group ${group.number})`)
          }
        }
        trees.push(tree)
        previousTree = tree
      }
    } finally {
      await temp.cleanup()
    }
  } finally {
    await store.cleanup()
  }
  return trees
}

function stageSpec(group: ProposalGroup) {
  return group.mode === "all"
    ? { all: true, force: group.force }
    : { paths: group.paths, force: group.force }
}

async function installIndex(
  repo: Repo,
  bytes: Buffer,
  original: Buffer,
  store: TempStore,
): Promise<void> {
  const lock = `${repo.index}.lock`
  let handle: Awaited<ReturnType<typeof open>> | undefined
  let created = false
  try {
    try {
      handle = await open(lock, "wx", 0o600)
      created = true
    } catch (error) {
      throw new Error(`could not lock the Git index at ${lock}: ${(error as Error).message}`)
    }
    await handle.writeFile(bytes)
    await handle.close()
    handle = undefined
    const current = await readFile(repo.index).catch(() => Buffer.alloc(0))
    if (!current.equals(original)) {
      throw new Error("the Git index changed while acquiring its lock; nothing was committed")
    }
    await migrateObjects(store)
    await rename(lock, repo.index)
    created = false
  } finally {
    if (handle) await handle.close().catch(() => undefined)
    if (created) await unlink(lock).catch(() => undefined)
  }
}

/** Rebuild one group's index, validate it, then install it with its objects. */
async function prepareGroupIndex(repo: Repo, group: ProposalGroup, expectedTree: string): Promise<void> {
  const original = await readFile(repo.index).catch(() => Buffer.alloc(0))
  const store = await createTempStore(repo)
  let bytes: Buffer
  try {
    const temp = await createTempIndex(repo.root, repo.index)
    try {
      await stage(repo.root, temp.indexPath, stageSpec(group), store.env)
      const tree = await writeTree(repo.root, temp.indexPath, store.env)
      if (tree !== expectedTree) {
        throw new Error(`the staged content changed since the preview (group ${group.number})`)
      }
      if (group.mode === "paths") {
        const entries = await indexEntries(repo.root, temp.indexPath, [...group.paths, ...group.force])
        if (JSON.stringify(entries) !== JSON.stringify(group.entries)) {
          throw new Error(`selected files changed since the preview (group ${group.number})`)
        }
      }
      bytes = await readFileBuffer(temp.indexPath)
    } finally {
      await temp.cleanup()
    }
    await installIndex(repo, bytes, original, store)
  } finally {
    await store.cleanup()
  }
  const installed = await stagedTree(repo)
  if (installed !== expectedTree) {
    throw new Error(`the installed index does not match the prepared tree for group ${group.number}`)
  }
}

async function verifyCommit(
  repo: Repo,
  proposal: Proposal,
  group: ProposalGroup | null,
  expectedTree: string,
  expectedMessage: string,
  expectedParents: string[],
): Promise<string> {
  const head = await headState(repo.root)
  if (head.symref !== proposal.ref.symref) {
    throw new Error(`HEAD ref changed during commit: expected ${proposal.ref.symref ?? "detached"}, found ${head.symref ?? "detached"}`)
  }
  if (!head.oid) throw new Error("the commit did not create HEAD")
  const tree = await treeOf(repo.root, head.oid)
  const parents = await commitParents(repo.root, head.oid)
  const message = await commitMessage(repo.root, head.oid)
  const problems: string[] = []
  if (tree !== expectedTree) problems.push(`tree ${tree} does not match the prepared tree ${expectedTree}`)
  if (message !== expectedMessage) problems.push("the commit message differs from the approved message (a hook may have rewritten it)")
  if (JSON.stringify(parents) !== JSON.stringify(expectedParents)) {
    problems.push(`parents [${parents.join(", ")}] do not match [${expectedParents.join(", ")}]`)
  }
  if (problems.length > 0) {
    const label = group ? `group ${group.number}` : "message-only amend"
    throw new Error(`${label} deviated from the proposal:\n${problems.join("\n")}`)
  }
  return head.oid
}

async function printStatus(root: string): Promise<void> {
  const status = (await git(root, ["status", "--short"], { readOnly: true })).trimEnd()
  console.log(`working tree:\n${status || "(clean)"}`)
}

async function run(argv: string[]): Promise<void> {
  const id = argv[0]
  if (!id || !ID_PATTERN.test(id)) throw new Error("usage: node apply.ts <proposal id> [group numbers...]")
  const selectors = parseSelectors(argv.slice(1))
  const proposal = await loadProposal(id)
  console.log(`proposal ${proposal.id}`)

  const repo = await openRepo(process.cwd())
  if (repo.root !== proposal.worktree) {
    throw new Error(`this proposal was prepared for ${proposal.worktree}, not ${repo.root}`)
  }

  const groups = selectGroups(proposal, selectors)

  // A proposal for this worktree is spent before freshness checks, so a stale
  // failure cannot be retried after editing files back.
  await consumeProposal(id)

  await assertNotInProgress(repo.root)
  const head = await headState(repo.root)
  if (head.symref !== proposal.ref.symref || head.oid !== proposal.ref.oid) {
    throw new Error(
      `HEAD moved since the preview: expected ${describeRef(proposal.ref)}, found ${describeRef(head)}`,
    )
  }

  const trees = await verifySelection(repo, proposal, groups)
  await assertNotInProgress(repo.root)

  if (proposal.groups.length === 0) {
    await assertNotInProgress(repo.root)
    await assertHead(repo, proposal, proposal.ref.oid)
    const tree = await stagedTree(repo)
    if (tree !== proposal.baseTree) throw new Error("the index changed since the preview; nothing was committed")
    const message = proposal.message ?? ""
    const file = await writeMessageFile(id, message)
    try {
      const output = await git(repo.root, ["commit", "--cleanup=verbatim", "-F", file, "--amend"])
      if (output.trim()) console.log(output.trimEnd())
      await verifyCommit(repo, proposal, null, proposal.baseTree, message, proposal.amendParents ?? [])
      console.log(`amended HEAD (message only)`)
    } finally {
      await rm(file, { force: true })
    }
    await printStatus(repo.root)
    return
  }

  let previous: string | null = null
  for (const [index, group] of groups.entries()) {
    const expectedTree = trees[index]
    if (expectedTree === undefined) throw new Error(`no prepared tree for group ${group.number}`)
    const expectedHead = previous ?? proposal.ref.oid
    await assertNotInProgress(repo.root)
    await assertHead(repo, proposal, expectedHead)
    await prepareGroupIndex(repo, group, expectedTree)
    await assertNotInProgress(repo.root)
    await assertHead(repo, proposal, expectedHead)
    const staged = await stagedTree(repo)
    if (staged !== expectedTree) {
      throw new Error(`the staged tree changed before committing group ${group.number}`)
    }

    const file = await writeMessageFile(id, group.message)
    const amending = proposal.amend && index === 0
    try {
      const args = ["commit", "--cleanup=verbatim", "-F", file]
      if (amending) args.push("--amend")
      const output = await git(repo.root, args)
      if (output.trim()) console.log(output.trimEnd())

      const expectedParents = amending
        ? proposal.amendParents ?? []
        : previous
          ? [previous]
          : proposal.ref.oid
            ? [proposal.ref.oid]
            : []
      previous = await verifyCommit(repo, proposal, group, expectedTree, group.message, expectedParents)
      console.log(`commit ${index + 1}/${groups.length} ${previous.slice(0, 12)} ${group.message.split("\n")[0]}`)
    } finally {
      await rm(file, { force: true })
    }
  }

  console.log(`ref: ${proposal.ref.symref ?? "detached HEAD"}`)
  await printStatus(repo.root)
}

async function main(): Promise<void> {
  try {
    await run(process.argv.slice(2))
  } catch (error) {
    console.error(`error: ${(error as Error).message}`)
    try {
      const repo = await openRepo(process.cwd())
      await printStatus(repo.root)
    } catch {
      // Not in a repository; the error above is enough.
    }
    process.exitCode = 1
  }
}

await main()
