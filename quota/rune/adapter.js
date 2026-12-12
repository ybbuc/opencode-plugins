const { pill } = require("./format")

module.exports = function setup(ctx, ui = require("@opencode/ui")) {
  const Composer = ctx.GetService("Composer")
  const Server = ctx.GetService("Server")
  const Servers = ctx.GetService("Servers")
  const Sessions = ctx.GetService("Sessions")
  const I18n = ctx.GetService("I18n")
  const changed = ctx.CreateSignal()

  // One reading for one server. Routing to another server starts a new generation, so an answer
  // from the old one is dropped even when no route signal announced the switch.
  let reading = { key: null, status: {}, go: undefined }
  // The server a read is issued for, kept apart from the committed reading so a same-key change
  // while the first read is still on its way neither discards nor reissues it.
  let target = null
  let generation = 0
  let disposed = false
  let timer

  // The routed session is authoritative; its change event is not, since it can arrive with only a
  // directory and no serverId.
  const routedKey = () => {
    const session = Sessions.Routed()
    return (session ? session.serverId : Servers.Current()) || null
  }

  const read = async () => {
    const session = Sessions.Routed()
    const key = routedKey()
    if (!key) return
    target = key

    const mine = ++generation
    const directory = session ? session.directory : Composer.Active() ? Composer.Directory() : null
    const limitsPath = directory
      ? `/api/experimental/usage/limits?location%5Bdirectory%5D=${Server.EncodeUri(directory)}`
      : "/api/experimental/usage/limits"
    const [limits, usage] = await Promise.all([
      Server.RequestAsync("GET", limitsPath, null, { server: key, timeout: 15 }).catch(() => undefined),
      Server.RpcAsync("quota", "status", {}, directory ? { server: key, directory, timeout: 60 } : { server: key, timeout: 60 }).catch(() => undefined),
    ])
    if (disposed || mine !== generation || key !== routedKey()) return

    // A source that failed keeps its previous value for this server; a source that answered replaces
    // it, so a dropped credential or an unlimited plan hides the old numbers instead of repeating them.
    let status = reading.key === key ? reading.status : {}
    let go = reading.key === key ? reading.go : undefined
    if (limits && limits.ok) {
      const info = limits.json && limits.json.data ? limits.json.data : limits.json
      go = info ? info.go : undefined
    }
    // The RPC wire is { output }: the route's success schema in @opencode/protocol's rpc group.
    if (usage && usage.ok) {
      const output = usage.json && typeof usage.json === "object" ? usage.json.output : undefined
      status = output && typeof output === "object" ? output : {}
    }
    reading = { key, status, go }
    changed.Fire()
  }

  const retarget = () => {
    const key = routedKey()
    // The same server keeps its reading, and a read already on its way for it stays valid.
    if (key === target) return
    target = key
    generation++
    reading = { key: null, status: {}, go: undefined }
    changed.Fire()
    void read()
  }

  const schedule = () => {
    timer = task.delay(60, () => {
      changed.Fire()
      void read()
      schedule()
    })
  }

  void read()
  schedule()
  ctx.Disposing.Connect(() => {
    disposed = true
    task.cancel(timer)
  })
  Sessions.RoutedChanged.Connect(retarget)
  Servers.Changed.Connect(retarget)

  const current = (props) => {
    // Compare the pill's own session, not a route flag: a switch that fired no signal still hides.
    const session = props && props.sessionId ? Sessions.Get(props.sessionId) : Sessions.Routed()
    const key = session ? session.serverId : Servers.Current()
    if (!key || key !== reading.key) return null
    // A model picked in the composer wins; a session whose model is not in the catalog still
    // knows the provider it runs on.
    const model = Composer.Model()
    const providerId = model ? model.providerId : session && session.providerId
    if (!providerId) return null
    return pill(providerId, { ...reading.status, go: reading.go }, I18n)
  }

  const clamp = (percent) => Math.max(0, Math.min(100, percent))
  // Neutral until it matters: warning from 75%, danger from 90%.
  const ink = (percent) => (percent >= 90 ? "status-danger" : percent >= 75 ? "status-warning" : "surface-inverse")
  const bar = (percent, color, opacity) =>
    ui.box({ pin: { left: 0, top: 0 }, w: `${clamp(percent)}%`, h: 4, radius: 2, fill: color, ...(opacity ? { opacity } : {}) })

  const meterRow = (row) => {
    const used = row.usedPercent
    const projected = row.projectedPercent
    const color = ink(used)
    return ui.col({ key: row.id, gap: 6, w: "full" }, [
      ui.row({ align: "center", gap: 6, w: "full" }, [
        ui.text(row.name, { size: 12, color: "text-weak" }),
        ui.spacer(),
        ...(Number.isFinite(projected)
          ? [ui.text(`→ ${Math.round(projected)}%`, { size: 12, tabular: true, color: projected >= 100 ? "status-warning" : "text-weaker", help: "Projected at reset" })]
          : []),
        ui.text(`${Math.round(used)}%`, { size: 12, weight: "semibold", tabular: true, color: "text-strong" }),
      ]),
      // The faint segment runs to the projected usage at reset; the solid one is used so far.
      ui.box({ w: "full", h: 4, radius: 2, fill: "surface-3", clip: 2, label: row.label }, [
        ...(Number.isFinite(projected) && projected > used ? [bar(projected, color, 0.3)] : []),
        bar(used, color),
      ]),
      ...(row.detail ? [ui.text(row.detail, { size: 11, color: "text-weaker" })] : []),
    ])
  }

  const noteRow = (row) =>
    ui.col({ key: row.id, gap: 2, w: "full" }, [
      ui.text(row.label, { size: 12, color: "text-base" }),
      ...(row.detail ? [ui.text(row.detail, { size: 11, color: "text-weaker" })] : []),
    ])

  ctx.AddComposerPill({
    id: "quota",
    show: current,
    renderMenu(_view, props) {
      const menu = current(props)
      if (!menu) return null
      return ui.col({ gap: 12, pad: 10, w: "full" }, [
        ui.text(menu.title, { size: 13, weight: "semibold", color: "text-strong" }),
        ...menu.rows.map((row) => (Number.isFinite(row.usedPercent) ? meterRow(row) : noteRow(row))),
      ])
    },
  })
}
