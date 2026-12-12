const providerNames = {
  "opencode-go": "OpenCode Go",
  "ollama-cloud": "Ollama Cloud",
  "github-copilot": "GitHub Copilot",
  openai: "OpenAI",
  "claude-agent": "Claude",
}

/** Short duration label such as `2h 14m`, used for reset countdowns. */
function formatRemainingTime(ms) {
  const minutes = Math.max(0, Math.floor(ms / 60_000))
  if (minutes < 1) return "<1m"
  if (minutes < 60) return `${minutes}m`

  const hours = Math.floor(minutes / 60)
  if (hours < 24) return minutes % 60 === 0 ? `${hours}h` : `${hours}h ${minutes % 60}m`

  const days = Math.floor(hours / 24)
  return hours % 24 === 0 ? `${days}d` : `${days}d ${hours % 24}h`
}

// The pill already counts down, so the details name the moment in the app's own date style.
function formatResetTime(i18n, at, now) {
  const time = i18n.Date(at, "time")
  if (i18n.Date(at, "monthDayYear") === i18n.Date(now, "monthDayYear")) return time
  return i18n.Date(at, "monthDayTime")
}

const percent = (usedPercent) => `${Math.round(usedPercent)}%`

// The window's position already implies its name, so the time until reset says more.
const windowLabel = (name, resetsAt, now) =>
  Number.isFinite(resetsAt) ? formatRemainingTime(resetsAt - now) : name

const row = (id, label, detail) => ({ id, label, ...(detail ? { detail } : {}) })

// Rows carry the meter itself, so the popover draws a bar instead of text art.
const windowRow = (id, name, meter, now, i18n) => ({
  ...row(id, `${name} ${Math.round(meter.usedPercent)}%`, Number.isFinite(meter.resetsAt) ? `resets ${formatResetTime(i18n, meter.resetsAt, now)}` : ""),
  name,
  usedPercent: meter.usedPercent,
  ...(Number.isFinite(meter.projectedPercent) ? { projectedPercent: meter.projectedPercent } : {}),
})

/** What the pill shows for the selected provider, or null when it has nothing to say. */
function pill(provider, status, i18n, now = Date.now()) {
  const parts = []
  const rows = []
  let plan

  if (provider === "opencode-go") {
    const go = status.go || {}
    for (const [key, label, name] of [["rolling", "Session", "session"], ["weekly", "Weekly", "weekly"], ["monthly", "Monthly", "monthly"]]) {
      const meter = go[key]
      if (!meter) continue
      if (key !== "monthly") parts.push(`${percent(meter.percent)} · ${windowLabel(name, meter.resetsAt, now)}`)
      rows.push(windowRow(`go.${key}`, label, { usedPercent: meter.percent, resetsAt: meter.resetsAt }, now, i18n))
    }
  } else if (provider === "ollama-cloud") {
    const account = status.ollama
    if (account && account.session) {
      parts.push(`${percent(account.session.usedPercent)} · ${windowLabel("session", account.session.resetsAt, now)}`)
      rows.push(windowRow("ollama.session", "Session", account.session, now, i18n))
    }
    if (account && account.weekly) {
      parts.push(`${percent(account.weekly.usedPercent)} · ${windowLabel("weekly", account.weekly.resetsAt, now)}`)
      rows.push(windowRow("ollama.weekly", "Weekly", account.weekly, now, i18n))
    }
    if (account && account.purchasedUsd > 0) rows.push(row("ollama.credits", `$${account.purchasedUsd.toFixed(2)} purchased credits`))
  } else if (provider === "github-copilot") {
    const premium = status.copilot
    if (premium) {
      plan = premium.plan
      parts.push(`${percent(premium.usedPercent)} · ${windowLabel("credits", premium.resetsAt, now)}`)
      rows.push(windowRow("copilot.premium", "Credits", premium, now, i18n))
    }
  } else if (provider === "openai" || provider === "claude-agent") {
    const value = provider === "claude-agent" ? status.claude : status.chatgpt
    if (provider === "claude-agent" && value && value.loggedOut) {
      parts.push("Logged out")
      rows.push(row("claude.logged-out", "Logged out", "run `claude auth login`"))
    } else if (value) {
      if (value.session) {
        parts.push(`${percent(value.session.usedPercent)} · ${windowLabel("session", value.session.resetsAt, now)}`)
        rows.push(windowRow(`${provider}.session`, "Session", value.session, now, i18n))
      }
      if (value.weekly) {
        parts.push(`${percent(value.weekly.usedPercent)} · ${windowLabel("weekly", value.weekly.resetsAt, now)}`)
        rows.push(windowRow(`${provider}.weekly`, "Weekly", value.weekly, now, i18n))
      }
    }
  }

  if (parts.length === 0) return null
  const name = providerNames[provider]
  return {
    label: parts.join(" | "),
    title: `${name || "Provider"} Usage${plan ? ` (${plan})` : ""}`,
    rows,
  }
}

module.exports = { pill, formatRemainingTime, formatResetTime }
