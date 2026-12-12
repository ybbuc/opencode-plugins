import assert from "node:assert/strict"
import { setImmediate } from "node:timers/promises"
import { test } from "node:test"
import adapter from "./rune/adapter.js"
import format from "./rune/format.js"

const { formatResetTime } = format

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
// The app writes dates through the host, in the user's time zone and language.
const testI18n = {
  Date(ms, style) {
    const date = new Date(ms)
    const time = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`
    const monthDay = `${MONTHS[date.getMonth()]} ${date.getDate()}`
    const monthDayYear = `${monthDay}, ${date.getFullYear()}`
    return {
      time,
      monthDay,
      monthDayYear,
      monthDayTime: `${monthDay}, ${time}`,
      dateTime: `${monthDayYear}, ${time}`,
      monthDayYearTime: `${monthDayYear}, ${time}`,
    }[style]
  },
}

const testUi = {
  col: (props, children) => ({ type: "col", props, children }),
  row: (props, children) => ({ type: "row", props, children }),
  text: (content, props) => ({ type: "text", content, props }),
  box: (props, children) => ({ type: "box", props, children }),
  spacer: () => ({ type: "spacer" }),
}

function mount({ model, usage, limits, state, ui } = {}) {
  const calls = []
  const signals = {}
  const timers = []
  const routing = state || {
    current: "local",
    routed: "ses_1",
    sessions: { ses_1: { id: "ses_1", serverId: "local", directory: "/tmp" } },
  }

  globalThis.task = { delay: (seconds, run) => timers.push(run), cancel() {} }

  let spec
  adapter({
    GetService: (name) => {
      if (name === "Composer") {
        const session = routing.sessions[routing.routed]
        return {
          Active: () => session !== undefined,
          Directory: () => (session ? session.directory : "/tmp"),
          Model: () => (typeof model === "function" ? model() : model),
        }
      }
      if (name === "Server") {
        return {
          EncodeUri: encodeURIComponent,
          RequestAsync: async (...args) => (calls.push(["GET", ...args]), typeof limits === "function" ? limits() : limits),
          RpcAsync: async (...args) => (calls.push(["RPC", ...args]), typeof usage === "function" ? usage(...args) : usage),
        }
      }
      if (name === "Servers") return { Current: () => routing.current, Changed: { Connect: (fn) => (signals.server = fn) } }
      if (name === "Sessions") {
        return {
          Routed: () => routing.sessions[routing.routed] || null,
          Get: (id) => routing.sessions[id] || null,
          RoutedChanged: { Connect: (fn) => (signals.routed = fn) },
        }
      }
      if (name === "I18n") return testI18n
      return undefined
    },
    CreateSignal: () => ({ Fire() {} }),
    Disposing: { Connect() {} },
    AddComposerPill: (value) => {
      spec = value
    },
  }, ui || testUi)
  return { spec, calls, signals, routing, timers }
}

async function freeze(now) {
  const real = Date.now
  Date.now = () => now
  return () => {
    Date.now = real
  }
}

const session = (id, serverId, directory) => ({ id, serverId, directory })

test("reset details go through the host date style in the user's time zone", () => {
  const styles = []
  const i18n = {
    Date(ms, style) {
      styles.push(style)
      return { time: "14:05", monthDayYear: new Date(ms).toDateString(), monthDayTime: "Feb 1, 14:05" }[style]
    },
  }
  const now = new Date(2026, 0, 16, 12).getTime()

  assert.equal(formatResetTime(i18n, new Date(2026, 0, 16, 14, 5).getTime(), now), "14:05")
  assert.deepEqual(styles, ["time", "monthDayYear", "monthDayYear"])

  styles.length = 0
  assert.equal(formatResetTime(i18n, new Date(2026, 1, 1, 14, 5).getTime(), now), "Feb 1, 14:05")
  assert.deepEqual(styles, ["time", "monthDayYear", "monthDayYear", "monthDayTime"])
})

test("the pill reads the server's sanitized status and the host's Go limits", async () => {
  const at = new Date(2026, 0, 16, 12).getTime()
  const restore = await freeze(at)
  try {
    const { spec, calls } = mount({
      model: { providerId: "ollama-cloud" },
      usage: {
        ok: true,
        json: {
          output: {
            ollama: {
              purchasedUsd: 12.5,
              session: { usedPercent: 25, resetsAt: new Date(2026, 0, 16, 13, 30).getTime() },
              weekly: { usedPercent: 40, resetsAt: new Date(2026, 0, 16, 17).getTime(), projectedPercent: 60 },
            },
          },
        },
      },
      limits: { ok: true, json: { data: {} } },
    })
    await setImmediate()

    assert.deepEqual(spec.show({ sessionId: "ses_1", directory: "/tmp" }), {
      label: "25% · 1h 30m | 40% · 5h",
      title: "Ollama Cloud Usage",
      rows: [
        { id: "ollama.session", label: "Session 25%", detail: "resets 13:30", name: "Session", usedPercent: 25 },
        { id: "ollama.weekly", label: "Weekly 40%", detail: "resets 17:00", name: "Weekly", usedPercent: 40, projectedPercent: 60 },
        { id: "ollama.credits", label: "$12.50 purchased credits" },
      ],
    })
    assert.deepEqual(calls[0], ["GET", "GET", "/api/experimental/usage/limits?location%5Bdirectory%5D=%2Ftmp", null, { server: "local", timeout: 15 }])
    assert.deepEqual(calls[1], ["RPC", "quota", "status", {}, { server: "local", directory: "/tmp", timeout: 60 }])

    const go = mount({
      model: { providerId: "opencode-go" },
      usage: { ok: true, json: { output: {} } },
      limits: {
        ok: true,
        json: {
          data: {
            go: {
              rolling: { percent: 25, resetsAt: at + 134 * 60_000, limited: false },
              weekly: { percent: 40, resetsAt: at + 2 * 24 * 3_600_000, limited: false },
              monthly: { percent: 60, resetsAt: at + 12 * 24 * 3_600_000, limited: false },
            },
          },
        },
      },
    })
    await setImmediate()
    // The pill leaves out the monthly window; its row stays in the popover.
    assert.deepEqual(go.spec.show({ sessionId: "ses_1" }), {
      label: "25% · 2h 14m | 40% · 2d",
      title: "OpenCode Go Usage",
      rows: [
        { id: "go.rolling", label: "Session 25%", detail: "resets 14:14", name: "Session", usedPercent: 25 },
        { id: "go.weekly", label: "Weekly 40%", detail: "resets Jan 18, 12:00", name: "Weekly", usedPercent: 40 },
        { id: "go.monthly", label: "Monthly 60%", detail: "resets Jan 28, 12:00", name: "Monthly", usedPercent: 60 },
      ],
    })
  } finally {
    restore()
  }
})

test("the pill shows Copilot credits and Claude's logged-out state", async () => {
  const at = new Date(2026, 0, 16, 12).getTime()
  const restore = await freeze(at)
  try {
    const copilot = mount({
      model: { providerId: "github-copilot" },
      usage: { ok: true, json: { output: { copilot: { usedPercent: 66, resetsAt: new Date(2026, 1, 1).getTime(), projectedPercent: 126, plan: "business" } } } },
      limits: { ok: true, json: { data: {} } },
    })
    await setImmediate()
    assert.deepEqual(copilot.spec.show({ sessionId: "ses_1" }), {
      label: "66% · 15d 12h",
      title: "GitHub Copilot Usage (business)",
      rows: [{ id: "copilot.premium", label: "Credits 66%", detail: "resets Feb 1, 00:00", name: "Credits", usedPercent: 66, projectedPercent: 126 }],
    })

    const claude = mount({
      model: { providerId: "claude-agent" },
      usage: { ok: true, json: { output: { claude: { loggedOut: true } } } },
      limits: { ok: false },
    })
    await setImmediate()
    assert.deepEqual(claude.spec.show({ sessionId: "ses_1" }), {
      label: "Logged out",
      title: "Claude Usage",
      rows: [{ id: "claude.logged-out", label: "Logged out", detail: "run `claude auth login`" }],
    })
  } finally {
    restore()
  }
})

test("a session whose model is not in the catalog falls back to its own provider", async () => {
  const at = new Date(2026, 0, 16, 12).getTime()
  const restore = await freeze(at)
  try {
    let model = { providerId: "openai" }
    const state = {
      current: "local",
      routed: "ses_1",
      sessions: { ses_1: { id: "ses_1", serverId: "local", directory: "/tmp", providerId: "opencode-go" } },
    }
    const { spec } = mount({
      model: () => model,
      state,
      usage: {
        ok: true,
        json: {
          output: {
            chatgpt: { session: { usedPercent: 3, resetsAt: at + 600_000 } },
            ollama: { purchasedUsd: 0, session: { usedPercent: 5, resetsAt: at + 3_600_000 } },
          },
        },
      },
      limits: { ok: true, json: { data: { go: { rolling: { percent: 21, resetsAt: at + 134 * 60_000, limited: false } } } } },
    })
    await setImmediate()

    // The composer's OpenAI model wins while it is selected for the active session.
    assert.equal(spec.show({ sessionId: "ses_1" }).title, "OpenAI Usage")

    // Switching that window to a Go session leaves the composer without a catalog model.
    model = null
    assert.deepEqual(spec.show({ sessionId: "ses_1" }), {
      label: "21% · 2h 14m",
      title: "OpenCode Go Usage",
      rows: [{ id: "go.rolling", label: "Session 21%", detail: "resets 14:14", name: "Session", usedPercent: 21 }],
    })

    // A model picked in the composer takes over again for the active session.
    model = { providerId: "ollama-cloud" }
    assert.equal(spec.show({ sessionId: "ses_1" }).title, "Ollama Cloud Usage")
  } finally {
    restore()
  }
})

test("the pill hides without a model, a provider or a reading", async () => {
  const { spec } = mount({ model: { providerId: "anthropic" }, usage: { ok: true, json: { output: {} } }, limits: { ok: false } })
  await setImmediate()
  assert.equal(spec.show({ sessionId: "ses_1" }), null)
  assert.equal(mount({ model: null, usage: { ok: true, json: { output: {} } }, limits: { ok: false } }).spec.show({ sessionId: "ses_1" }), null)
  assert.equal(mount({ model: { providerId: "openai" }, usage: { ok: false }, limits: { ok: false } }).spec.show({ sessionId: "ses_1" }), null)
})

test("an answer for the previous server never replaces the routed one", async () => {
  const at = new Date(2026, 0, 16, 12).getTime()
  const restore = await freeze(at)
  try {
    const pending = Promise.withResolvers()
    let rpcCall = 0
    const state = { current: "server-a", routed: "ses_a", sessions: { ses_a: session("ses_a", "server-a", "/a") } }
    const { spec, calls, signals, routing } = mount({
      model: { providerId: "ollama-cloud" },
      state,
      limits: { ok: true, json: { data: {} } },
      usage: () => (++rpcCall === 1 ? pending.promise : { ok: true, json: { output: {} } }),
    })
    await setImmediate()
    assert.equal(spec.show({ sessionId: "ses_a" }), null)

    routing.sessions.ses_b = session("ses_b", "server-b", "/b")
    routing.routed = "ses_b"
    routing.current = "server-b"
    signals.routed(routing.sessions.ses_b)
    await setImmediate()

    pending.resolve({ ok: true, json: { output: { ollama: { purchasedUsd: 0, session: { usedPercent: 90, resetsAt: at + 3_600_000 } } } } })
    await setImmediate()

    assert.equal(spec.show({ sessionId: "ses_b" }), null)
    const rpc = calls.filter((call) => call[0] === "RPC")
    const get = calls.filter((call) => call[0] === "GET")
    assert.equal(rpc[0][4].server, "server-a")
    assert.equal(get[0][4].server, "server-a")
    assert.equal(rpc[1][4].server, "server-b")
    assert.equal(get[1][4].server, "server-b")
  } finally {
    restore()
  }
})

test("a route switch with no signal still hides the previous server's numbers", async () => {
  const at = new Date(2026, 0, 16, 12).getTime()
  const restore = await freeze(at)
  try {
    const { spec, routing } = mount({
      model: { providerId: "ollama-cloud" },
      usage: { ok: true, json: { output: { ollama: { purchasedUsd: 0, session: { usedPercent: 25, resetsAt: at + 3_600_000 } } } } },
      limits: { ok: true, json: { data: {} } },
    })
    await setImmediate()
    assert.ok(spec.show({ sessionId: "ses_1" }))

    routing.sessions.ses_2 = session("ses_2", "server-b", "/b")
    routing.routed = "ses_2"
    routing.current = "server-b"

    assert.equal(spec.show({ sessionId: "ses_2" }), null)
    assert.ok(spec.show({ sessionId: "ses_1" }))
  } finally {
    restore()
  }
})

test("a later answer without the provider hides its old numbers", async () => {
  const at = new Date(2026, 0, 16, 12).getTime()
  const restore = await freeze(at)
  try {
    let rpcCall = 0
    const { spec, timers } = mount({
      model: { providerId: "ollama-cloud" },
      limits: { ok: true, json: { data: {} } },
      usage: () =>
        ++rpcCall === 1
          ? { ok: true, json: { output: { ollama: { purchasedUsd: 0, session: { usedPercent: 25, resetsAt: at + 3_600_000 } } } } }
          : { ok: true, json: { output: {} } },
    })
    await setImmediate()
    assert.ok(spec.show({ sessionId: "ses_1" }))

    timers[0]()
    await setImmediate()
    assert.equal(spec.show({ sessionId: "ses_1" }), null)
  } finally {
    restore()
  }
})

test("a same-server route or state change keeps the read already on its way", async () => {
  const at = new Date(2026, 0, 16, 12).getTime()
  const restore = await freeze(at)
  try {
    const pending = Promise.withResolvers()
    let rpcCalls = 0
    const state = {
      current: "local",
      routed: "ses_a",
      sessions: { ses_a: session("ses_a", "local", "/tmp"), ses_b: session("ses_b", "local", "/tmp") },
    }
    const { spec, signals, routing } = mount({
      model: { providerId: "ollama-cloud" },
      state,
      limits: { ok: true, json: { data: {} } },
      usage: () => (rpcCalls++, pending.promise),
    })
    await setImmediate()

    routing.routed = "ses_b"
    signals.routed(routing.sessions.ses_b)
    signals.server()
    await setImmediate()

    assert.equal(rpcCalls, 1)
    pending.resolve({ ok: true, json: { output: { ollama: { purchasedUsd: 0, session: { usedPercent: 25, resetsAt: at + 3_600_000 } } } } })
    await setImmediate()

    assert.ok(spec.show({ sessionId: "ses_b" }))
  } finally {
    restore()
  }
})

test("a routed signal without a serverId keeps a same-server read on its way", async () => {
  const at = new Date(2026, 0, 16, 12).getTime()
  const restore = await freeze(at)
  try {
    const pending = Promise.withResolvers()
    let rpcCalls = 0
    const state = {
      current: "local",
      routed: "ses_a",
      sessions: { ses_a: session("ses_a", "local", "/tmp"), ses_b: session("ses_b", "local", "/tmp") },
    }
    const { spec, signals, routing, timers } = mount({
      model: { providerId: "ollama-cloud" },
      state,
      limits: { ok: true, json: { data: {} } },
      usage: () => {
        rpcCalls++
        return rpcCalls === 1
          ? { ok: true, json: { output: { ollama: { purchasedUsd: 0, session: { usedPercent: 25, resetsAt: at + 3_600_000 } } } } }
          : pending.promise
      },
    })
    await setImmediate()
    assert.ok(spec.show({ sessionId: "ses_a" }))

    // dev-600 emits the routed session with a directory and no serverId.
    timers[0]()
    await setImmediate()
    assert.equal(rpcCalls, 2)

    routing.routed = "ses_b"
    signals.routed({ id: "ses_b", directory: "/tmp" })
    await setImmediate()

    assert.equal(rpcCalls, 2)
    assert.ok(spec.show({ sessionId: "ses_b" }))

    pending.resolve({ ok: true, json: { output: { ollama: { purchasedUsd: 0, session: { usedPercent: 40, resetsAt: at + 3_600_000 } } } } })
    await setImmediate()
    assert.ok(spec.show({ sessionId: "ses_b" }).label.startsWith("40%"))
  } finally {
    restore()
  }
})

test("a routed signal without a serverId shows another provider on the same server without a new read", async () => {
  const at = new Date(2026, 0, 16, 12).getTime()
  const restore = await freeze(at)
  try {
    let model = { providerId: "openai" }
    let rpcCalls = 0
    const routing = {
      current: "local",
      routed: "ses_a",
      sessions: {
        ses_a: session("ses_a", "local", "/tmp"),
        ses_b: { id: "ses_b", serverId: "local", directory: "/tmp", providerId: "opencode-go" },
      },
    }
    const { spec, signals } = mount({
      model: () => model,
      state: routing,
      limits: { ok: true, json: { data: { go: { rolling: { percent: 21, resetsAt: at + 134 * 60_000, limited: false } } } } },
      usage: () => {
        rpcCalls++
        return {
          ok: true,
          json: {
            output: {
              chatgpt: { session: { usedPercent: 3, resetsAt: at + 600_000 } },
              ollama: { purchasedUsd: 0, session: { usedPercent: 5, resetsAt: at + 3_600_000 } },
              claude: { session: { usedPercent: 12, resetsAt: at + 3_600_000 } },
            },
          },
        }
      },
    })
    await setImmediate()
    assert.equal(spec.show({ sessionId: "ses_a" }).title, "OpenAI Usage")

    model = null
    routing.routed = "ses_b"
    signals.routed({ id: "ses_b", directory: "/tmp" })
    assert.equal(spec.show({ sessionId: "ses_b" }).title, "OpenCode Go Usage")

    model = { providerId: "ollama-cloud" }
    assert.equal(spec.show({ sessionId: "ses_b" }).title, "Ollama Cloud Usage")

    model = { providerId: "claude-agent" }
    assert.equal(spec.show({ sessionId: "ses_b" }).title, "Claude Usage")
    assert.equal(rpcCalls, 1)
  } finally {
    restore()
  }
})

test("the pill's menu draws a meter per window, with projection and reset", async () => {
  const at = new Date(2026, 0, 16, 12).getTime()
  const restore = await freeze(at)
  try {
    const { spec, routing } = mount({
      model: { providerId: "ollama-cloud" },
      usage: {
        ok: true,
        json: {
          output: {
            ollama: {
              purchasedUsd: 12.5,
              session: { usedPercent: 25, resetsAt: new Date(2026, 0, 16, 13, 30).getTime() },
              weekly: { usedPercent: 80, resetsAt: new Date(2026, 0, 16, 17).getTime(), projectedPercent: 140 },
            },
          },
        },
      },
      limits: { ok: true, json: { data: {} } },
    })
    await setImmediate()

    const menu = spec.renderMenu({}, { sessionId: "ses_1" })
    const texts = (node) => (node.type === "text" ? [node.content] : (node.children || []).flatMap(texts))
    const bars = (node) => node.children[1].children.map((bar) => [bar.props.w, bar.props.fill, bar.props.opacity])
    const [title, sessionRow, weekly, credits] = menu.children

    assert.equal(title.content, "Ollama Cloud Usage")
    assert.deepEqual(texts(sessionRow), ["Session", "25%", "resets 13:30"])
    assert.deepEqual(bars(sessionRow), [["25%", "surface-inverse", undefined]])
    // 80% used warns, and the projection past 100% is clamped to a full faint bar.
    assert.deepEqual(texts(weekly), ["Weekly", "→ 140%", "80%", "resets 17:00"])
    assert.deepEqual(bars(weekly), [["100%", "status-warning", 0.3], ["80%", "status-warning", undefined]])
    assert.deepEqual(texts(credits), ["$12.50 purchased credits"])

    routing.sessions.ses_2 = session("ses_2", "server-b", "/b")
    routing.routed = "ses_2"
    routing.current = "server-b"
    assert.equal(spec.renderMenu({}, { sessionId: "ses_2" }), null)
  } finally {
    restore()
  }
})
