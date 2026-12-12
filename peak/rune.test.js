import assert from "node:assert/strict"
import { test } from "node:test"
import adapter from "./rune/adapter.js"
import { formatRemainingTime as nativeFormat, status as nativeStatus } from "./rune/pricing.js"
import { formatRemainingTime, status } from "./peak.ts"

const flash = "deepseek-v4.1-flash:1017"

test("native pricing matches peak.ts", () => {
  const moments = ["2026-10-29T00:00:00Z", "2026-10-29T02:00:00Z", "2026-10-29T11:59:59Z", "2026-10-29T13:00:00Z", "2026-10-31T13:00:00Z", "2026-11-01T02:00:00Z", "2026-11-02T01:00:00Z"]
  for (const iso of moments) {
    for (const provider of ["ollama-cloud", "opencode-go", "anthropic"]) {
      const now = new Date(iso)
      assert.deepEqual(nativeStatus(now, provider, flash), status(now, provider, flash), `${provider} at ${iso}`)
    }
  }
  for (const ms of [0, 59_000, 38 * 60_000, (2 * 60 + 14) * 60_000, 47 * 60 * 60_000, (4 * 24 + 6) * 60 * 60_000]) {
    assert.equal(nativeFormat(ms), formatRemainingTime(ms))
  }
})

function mount(model) {
  const timers = []
  globalThis.task = { delay: (seconds, run) => timers.push({ seconds, run }), cancel: (handle) => timers.splice(timers.indexOf(handle), 1) }

  const ctx = {
    GetService: (name) => (name === "Composer" ? { Model: () => model } : undefined),
    CreateSignal: () => ({ Fire() {}, Version: () => 0 }),
    Disposing: { Connect() {} },
    AddComposerPill: (spec) => (pill = spec),
  }
  let pill
  adapter(ctx)
  return { pill, timers }
}

test("pill shows the phase and the next transition", () => {
  const { pill, timers } = mount({ providerId: "ollama-cloud", modelId: flash, name: "DeepSeek V4.1 Flash" })
  const now = Date.parse("2026-10-29T13:00:00Z")
  const realNow = Date.now
  Date.now = () => now
  try {
    assert.deepEqual(pill.show({ sessionId: "ses_1", directory: "/tmp" }), {
      label: "peak · 5h",
      title: "peak pricing until Thu 18:00 UTC",
      icon: "clock",
      tone: "warning",
    })
  } finally {
    Date.now = realNow
  }
  assert.equal(timers.length, 1)
  assert.equal(timers[0].seconds, 60)
})

test("pill hides without a model or without peak pricing", () => {
  assert.equal(mount(null).pill.show({ sessionId: "ses_1", directory: "/tmp" }), null)
  const { pill } = mount({ providerId: "anthropic", modelId: "claude", name: "Claude" })
  assert.equal(pill.show({ sessionId: "ses_1", directory: "/tmp" }), null)
})
