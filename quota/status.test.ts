import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { createStatusLoader, type Context } from "./status.ts"

type Value = { type: string; key?: string; access?: string; metadata?: Record<string, unknown> }

function context(values: Record<string, Value>) {
  return {
    integration: {
      connection: {
        active: async (integrationID: string) => (values[integrationID] ? { type: "credential", id: integrationID } : undefined),
        resolve: async (connection: { id: string }) => values[connection.id],
      },
    },
  } as unknown as Context
}

async function claudeDirectory(t: { after: (fn: () => Promise<void>) => void }) {
  const directory = await mkdtemp(join(tmpdir(), "opencode-quota-"))
  const previous = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = directory
  t.after(async () => {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
    await rm(directory, { recursive: true, force: true })
  })
  return directory
}

test("the server reports usage without returning any credential", async (t) => {
  const directory = await claudeDirectory(t)
  await writeFile(join(directory, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "claude-secret" } }))

  const at = new Date(2026, 0, 16, 12).getTime()
  const sessionReset = at + 90 * 60_000
  const weeklyReset = at + 5 * 3_600_000
  t.mock.method(Date, "now", () => at)
  const sent: Record<string, string | null> = {}
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
    const target = String(url)
    sent[new URL(target).host] = new Headers(init?.headers).get("authorization")
    if (target.includes("ollama.com")) {
      return Response.json({
        included: {
          session: { remaining_percent: 75, resets_at: new Date(sessionReset).toISOString() },
          weekly: { remaining_percent: 60, resets_at: new Date(weeklyReset).toISOString() },
        },
        purchased: { balance_usd: 12.5 },
      })
    }
    if (target.includes("chatgpt.com")) {
      return Response.json({
        rate_limit: { primary_window: { used_percent: 25, reset_at: sessionReset / 1000, limit_window_seconds: 18_000 } },
      })
    }
    if (target.includes("api.github.com")) {
      return Response.json({
        copilot_plan: "business",
        quota_snapshots: { premium_interactions: { percent_remaining: 34, unlimited: false } },
        quota_reset_date_utc: new Date(at + 15 * 86_400_000).toISOString(),
      })
    }
    if (target.includes("api.anthropic.com")) {
      return Response.json({ five_hour: { utilization: 25, resets_at: new Date(sessionReset).toISOString() } })
    }
    throw new Error(`unexpected request to ${target}`)
  })

  const load = createStatusLoader(context({
    "ollama-cloud": { type: "key", key: "ollama-secret" },
    "github-copilot": { type: "oauth", access: "copilot-secret" },
    openai: { type: "oauth", access: "openai-secret", metadata: { accountID: "account-secret" } },
    "claude-agent": { type: "external" },
  }))
  const status = await load()

  assert.deepEqual(status.ollama?.session, { usedPercent: 25, resetsAt: sessionReset })
  assert.equal(status.ollama?.purchasedUsd, 12.5)
  assert.equal(status.ollama?.weekly && Math.round(status.ollama.weekly.projectedPercent ?? 0), 47)
  assert.deepEqual(status.chatgpt?.session, { usedPercent: 25, resetsAt: sessionReset })
  assert.equal(status.copilot?.usedPercent, 66)
  assert.equal(status.copilot?.plan, "business")
  assert.equal(typeof status.copilot?.projectedPercent, "number")
  assert.deepEqual(status.claude?.session, { usedPercent: 25, resetsAt: sessionReset })

  assert.equal(sent["ollama.com"], "Bearer ollama-secret")
  assert.equal(sent["chatgpt.com"], "Bearer openai-secret")
  assert.equal(sent["api.github.com"], "token copilot-secret")
  assert.equal(sent["api.anthropic.com"], "Bearer claude-secret")
  const serialized = JSON.stringify(status)
  for (const secret of ["ollama-secret", "copilot-secret", "openai-secret", "claude-secret", "account-secret"]) {
    assert.ok(!serialized.includes(secret), `${secret} leaked into the status`)
  }
})

test("a dead Claude login is reported as logged out without asking for a token", async (t) => {
  await claudeDirectory(t)
  const request = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("no request expected")
  })

  assert.deepEqual(await createStatusLoader(context({ "claude-agent": { type: "external" } }))(), { claude: { loggedOut: true } })
  assert.equal(request.mock.callCount(), 0)
})

test("the plugin registers the quota status RPC the desktop window calls", async () => {
  const { default: plugin } = await import("./index.ts")
  type Registration = { definition: { id: string; methods: Record<string, unknown> }; handlers: Record<string, unknown> }
  let registration: Registration | undefined
  await plugin.setup({
    rpc: {
      register: async (definition: Registration["definition"], handlers: Registration["handlers"]) => {
        registration = { definition, handlers }
      },
    },
  } as never)

  assert.equal(registration?.definition.id, "quota")
  assert.deepEqual(Object.keys(registration?.definition.methods ?? {}), ["status"])
  assert.deepEqual(Object.keys(registration?.handlers ?? {}), ["status"])
})

test("failed provider fetches keep the last reading until its credential is removed", async (t) => {
  const at = new Date(2026, 0, 16, 12).getTime()
  t.mock.method(Date, "now", () => at)

  let offline = false
  t.mock.method(globalThis, "fetch", async () => {
    if (offline) throw new Error("offline")
    return Response.json({
      included: { session: { remaining_percent: 75, resets_at: new Date(at + 90 * 60_000).toISOString() } },
      purchased: { balance_usd: 0 },
    })
  })

  const credentials: Record<string, Value> = { "ollama-cloud": { type: "key", key: "test-key" } }
  const load = createStatusLoader(context(credentials))
  const first = await load()
  assert.deepEqual(first.ollama?.session, { usedPercent: 25, resetsAt: at + 90 * 60_000 })

  offline = true
  assert.deepEqual((await load()).ollama, first.ollama)
  assert.deepEqual((await load()).ollama, first.ollama)

  delete credentials["ollama-cloud"]
  assert.deepEqual(await load(), { claude: { loggedOut: true } })
  assert.deepEqual(await createStatusLoader(context({}))(), { claude: { loggedOut: true } })
})

test("a retained reading does not survive a credential replacement", async (t) => {
  const at = new Date(2026, 0, 16, 12).getTime()
  t.mock.method(Date, "now", () => at)

  let offline = false
  t.mock.method(globalThis, "fetch", async () => {
    if (offline) throw new Error("offline")
    return Response.json({
      included: { session: { remaining_percent: 75, resets_at: new Date(at + 90 * 60_000).toISOString() } },
      purchased: { balance_usd: 0 },
    })
  })

  let id = "key-a"
  const load = createStatusLoader({
    integration: {
      connection: {
        active: async () => ({ type: "credential", id }),
        resolve: async () => ({ type: "key", key: "test-key" }),
      },
    },
  } as unknown as Context)

  const first = await load()
  assert.equal(first.ollama?.session?.usedPercent, 25)

  offline = true
  assert.deepEqual((await load()).ollama, first.ollama)

  // The new credential never read successfully, so the old one's reading must not stand in for it.
  id = "key-b"
  assert.equal((await load()).ollama, undefined)
})

test("concurrent refreshes share one read", async (t) => {
  const at = new Date(2026, 0, 16, 12).getTime()
  t.mock.method(Date, "now", () => at)
  const request = t.mock.method(globalThis, "fetch", async () =>
    Response.json({
      included: { session: { remaining_percent: 75, resets_at: new Date(at + 90 * 60_000).toISOString() } },
      purchased: { balance_usd: 0 },
    }),
  )

  const load = createStatusLoader(context({ "ollama-cloud": { type: "key", key: "test-key" } }))
  const [first, second] = await Promise.all([load(), load()])

  assert.deepEqual(first, second)
  assert.equal(request.mock.callCount(), 1)
})
