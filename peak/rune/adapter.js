const { formatRemainingTime, status } = require("./pricing")

const formatUtcClock = (date) =>
  `${date.toUTCString().slice(0, 3)} ${String(date.getUTCHours()).padStart(2, "0")}:${String(date.getUTCMinutes()).padStart(2, "0")} UTC`

// A clock tinted by phase, because a capsule's label takes the host's color.
const ICON = { peak: { icon: "clock", tone: "warning" }, "off-peak": { icon: "clock", tone: "success" } }

module.exports = function setup(ctx) {
  const Composer = ctx.GetService("Composer")
  const changed = ctx.CreateSignal()

  let timer
  const schedule = () => {
    timer = task.delay(60, () => {
      changed.Fire()
      schedule()
    })
  }
  schedule()
  ctx.Disposing.Connect(() => task.cancel(timer))

  ctx.AddComposerPill({
    id: "peak",
    show() {
      const model = Composer.Model()
      if (!model) return null

      const now = Date.now()
      const peak = status(new Date(now), model.providerId, model.modelId)
      if (!peak) return null

      const phase = peak.isPeak ? "peak" : "off-peak"
      return {
        label: `${phase} · ${formatRemainingTime(peak.nextTransitionAt.getTime() - now)}`,
        title: `${phase} pricing until ${formatUtcClock(peak.nextTransitionAt)}`,
        ...ICON[phase],
      }
    },
  })
}
