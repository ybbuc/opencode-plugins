import type { Credential, Plugin } from "@opencode/plugin"
import { CHATGPT_USAGE_URL, parse as parseChatGpt, type ChatGptUsage } from "./chatgpt.ts"
import { isLoginError, loadUsage as loadClaudeUsage } from "./claude.ts"
import { projectDailyUsage, projectMonthlyUsage } from "./pace.ts"

const WEEK_MS = 7 * 86_400_000
const timeout = () => AbortSignal.timeout(10_000)
const toUsedPercent = (remainingPercent: number) => Math.round(100 - remainingPercent)
// A date-only reset ("2026-11-01") means local midnight on the machine that fetches, not UTC.
const midnight = (date: string) => new Date(`${date}T00:00:00`).getTime()

export type Meter = { usedPercent: number; resetsAt?: number; projectedPercent?: number }
export type Windows = { session?: Meter; weekly?: Meter }

export type Status = {
  ollama?: Windows & { purchasedUsd: number }
  copilot?: { usedPercent: number; resetsAt?: number; plan?: string; projectedPercent?: number }
  chatgpt?: Windows
  claude?: Windows & { loggedOut?: boolean }
}

export type Context = Pick<Plugin.Context, "integration">

// JSON has no NaN, so a window without a usable reset time omits it and the pill names the window instead.
const meter = (usedPercent: number, resetsAt: number, projectedPercent?: number): Meter => ({
  usedPercent,
  ...(Number.isFinite(resetsAt) ? { resetsAt } : {}),
  ...(projectedPercent === undefined ? {} : { projectedPercent }),
})

const weeklyMeter = (usedPercent: number, resetsAt: number, now: number): Meter =>
  meter(usedPercent, resetsAt, projectDailyUsage(usedPercent, resetsAt, WEEK_MS, now))

const usageMeters = (usage: ChatGptUsage, now: number): Windows => ({
  ...(usage.session ? { session: meter(usage.session.usedPercent, usage.session.resetsAt) } : {}),
  ...(usage.weekly ? { weekly: weeklyMeter(usage.weekly.usedPercent, usage.weekly.resetsAt, now) } : {}),
})

type OllamaWindow = { remaining_percent?: number; resets_at?: string }

async function ollamaBalance(key: string, now: number): Promise<NonNullable<Status["ollama"]>> {
  const response = await fetch("https://ollama.com/api/balance", {
    headers: { authorization: `Bearer ${key}` },
    signal: timeout(),
  })
  if (!response.ok) throw new Error(`ollama.com answered ${response.status}`)
  const body = (await response.json()) as {
    included?: { session?: OllamaWindow; weekly?: OllamaWindow }
    purchased?: { balance_usd?: number }
  }
  const readWindow = (value: OllamaWindow | undefined, project: boolean) => {
    if (typeof value?.remaining_percent !== "number" || !Number.isFinite(value.remaining_percent)) return
    const usedPercent = toUsedPercent(value.remaining_percent)
    const resetsAt = Date.parse(value.resets_at ?? "")
    return project ? weeklyMeter(usedPercent, resetsAt, now) : meter(usedPercent, resetsAt)
  }
  const session = readWindow(body.included?.session, false)
  const weekly = readWindow(body.included?.weekly, true)
  const purchasedUsd = body.purchased?.balance_usd
  return {
    purchasedUsd: typeof purchasedUsd === "number" && Number.isFinite(purchasedUsd) ? purchasedUsd : 0,
    ...(session ? { session } : {}),
    ...(weekly ? { weekly } : {}),
  }
}

async function chatGptUsage(access: string, accountID: string): Promise<ChatGptUsage> {
  const response = await fetch(CHATGPT_USAGE_URL, {
    headers: {
      authorization: `Bearer ${access}`,
      "chatgpt-account-id": accountID,
      originator: "opencode",
      "user-agent": "opencode",
    },
    signal: timeout(),
  })
  if (!response.ok) throw new Error(`chatgpt.com answered ${response.status}`)
  return parseChatGpt(await response.json())
}

async function copilotUsage(token: string, now: number): Promise<NonNullable<Status["copilot"]> | undefined> {
  const response = await fetch("https://api.github.com/copilot_internal/user", {
    headers: { authorization: `token ${token}`, accept: "application/json" },
    signal: timeout(),
  })
  if (!response.ok) throw new Error(`api.github.com answered ${response.status}`)
  const body = (await response.json()) as {
    copilot_plan?: string
    quota_snapshots?: { premium_interactions?: { percent_remaining?: number; unlimited?: boolean } }
    quota_reset_date?: string
    quota_reset_date_utc?: string
  }
  const premium = body.quota_snapshots?.premium_interactions
  if (!premium || premium.unlimited || typeof premium.percent_remaining !== "number" || !Number.isFinite(premium.percent_remaining)) return
  const usedPercent = toUsedPercent(premium.percent_remaining)
  const resetsAt = body.quota_reset_date_utc ? Date.parse(body.quota_reset_date_utc) : midnight(body.quota_reset_date ?? "")
  const projectedPercent = projectMonthlyUsage(usedPercent, resetsAt, now)
  return {
    usedPercent,
    ...(Number.isFinite(resetsAt) ? { resetsAt } : {}),
    ...(typeof body.copilot_plan === "string" ? { plan: body.copilot_plan } : {}),
    ...(projectedPercent === undefined ? {} : { projectedPercent }),
  }
}

type Resolved = { id: string; value: Credential.Value }

async function credential(ctx: Context, integrationID: string): Promise<Resolved | undefined> {
  try {
    const connection = await ctx.integration.connection.active(integrationID)
    if (!connection) return
    const value = await ctx.integration.connection.resolve(connection)
    if (!value) return
    return { id: connection.type === "credential" ? connection.id : `env:${connection.name}`, value }
  } catch {
    // A missing or unresolvable connection is the same dead end as a dead login.
    return undefined
  }
}

// Readings held back for a failed fetch, each tied to the connection it came from.
type Retained = {
  ollama?: { id: string; value: NonNullable<Status["ollama"]> }
  copilot?: { id: string; value: NonNullable<Status["copilot"]> }
  chatgpt?: { id: string; value: NonNullable<Status["chatgpt"]> }
  claude?: { id: string; value: NonNullable<Status["claude"]> }
}

/**
 * One sanitized reading. The credentials stay on this server: a remote server reports its own
 * logins, and the answer carries only numbers, reset times and plans.
 */
async function load(ctx: Context, retain: Retained, now: number): Promise<{ status: Status; retain: Retained }> {
  const [ollama, copilot, chatGpt, claude] = await Promise.all([
    credential(ctx, "ollama-cloud"),
    credential(ctx, "github-copilot"),
    credential(ctx, "openai"),
    credential(ctx, "claude-agent"),
  ])
  const status: Status = {}
  const retained: Retained = {}

  // A fetch that fails keeps the reading of its own connection; a reading from another credential,
  // a missing credential, an unlimited plan or an empty answer is dropped instead.
  if (ollama?.value.type === "key" && ollama.value.key) {
    try {
      const value = await ollamaBalance(ollama.value.key, now)
      status.ollama = value
      retained.ollama = { id: ollama.id, value }
    } catch {
      if (retain.ollama?.id === ollama.id) {
        retained.ollama = retain.ollama
        status.ollama = retain.ollama.value
      }
    }
  }

  if (copilot?.value.type === "oauth" && copilot.value.access) {
    try {
      const value = await copilotUsage(copilot.value.access, now)
      if (value) {
        status.copilot = value
        retained.copilot = { id: copilot.id, value }
      }
    } catch {
      if (retain.copilot?.id === copilot.id) {
        retained.copilot = retain.copilot
        status.copilot = retain.copilot.value
      }
    }
  }

  const accountID = chatGpt?.value.metadata?.accountID
  if (chatGpt?.value.type === "oauth" && chatGpt.value.access && typeof accountID === "string") {
    try {
      const value = usageMeters(await chatGptUsage(chatGpt.value.access, accountID), now)
      status.chatgpt = value
      retained.chatgpt = { id: chatGpt.id, value }
    } catch {
      if (retain.chatgpt?.id === chatGpt.id) {
        retained.chatgpt = retain.chatgpt
        status.chatgpt = retain.chatgpt.value
      }
    }
  }

  // Only the external Claude Code login has usage to report, and only Claude Code may refresh it.
  if (claude?.value.type === "external") {
    try {
      const value = usageMeters(await loadClaudeUsage(), now)
      status.claude = value
      retained.claude = { id: claude.id, value }
    } catch (error) {
      if (isLoginError(error)) {
        status.claude = { loggedOut: true }
      } else if (retain.claude?.id === claude.id) {
        retained.claude = retain.claude
        status.claude = retain.claude.value
      }
    }
  } else {
    // Without Claude Code's external login there is nothing to read, which is still an answer.
    status.claude = { loggedOut: true }
  }

  return { status, retain: retained }
}

/**
 * One loader per plugin setup, so retained readings belong to one location's setup and concurrent
 * callers share a single in-flight read.
 */
export function createStatusLoader(ctx: Context) {
  let retain: Retained = {}
  let pending: Promise<Status> | undefined

  return (now = Date.now()): Promise<Status> => {
    if (!pending) {
      pending = load(ctx, retain, now)
        .then((result) => {
          retain = result.retain
          return result.status
        })
        .finally(() => {
          pending = undefined
        })
    }
    return pending
  }
}
