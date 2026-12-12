const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")
const { extractLinks, messagesFrom, optionsFrom } = require("./links")

const PAGE_SIZE = 200

module.exports = plugin.defineWindow((ctx) => {
  const App = ctx.GetService("App")
  const Dialog = ctx.GetService("Dialog")
  const Server = ctx.GetService("Server")
  const Sessions = ctx.GetService("Sessions")
  const System = ctx.GetService("System")
  const Toast = ctx.GetService("Toast")

  const keybind = App.PluginOptions().keybind ?? false
  if (keybind !== false && (typeof keybind !== "string" || keybind.trim() === "")) {
    throw new Error("opencode-quick-links keybind option must be a non-empty string or false")
  }

  const search = ctx.CreateEditor("")
  const changed = ctx.CreateSignal()
  let choices = []
  let rows = []
  let selected = 0

  // Oldest page first, so the extractor's newest-first order matches the conversation.
  async function loadMessages(session) {
    const all = []
    let cursor
    for (;;) {
      const pageQuery = cursor ? `cursor=${Server.EncodeUri(cursor)}` : "order=asc"
      const path = `/api/session/${Server.EncodeUri(session.id)}/message?limit=${PAGE_SIZE}&${pageQuery}`
      const response = await Server.RequestAsync("GET", path, undefined, {
        server: session.serverId,
        directory: session.directory,
      })
      if (!response.ok) throw new Error(response.error || `The server answered ${response.status}`)

      const page = messagesFrom(response.json)
      all.push(...page)
      cursor = response.json && response.json.cursor ? response.json.cursor.next : undefined
      if (page.length === 0 || !cursor) return all
    }
  }

  function refresh() {
    const needle = search.Text().trim().toLowerCase()
    rows = needle ? choices.filter((choice) => `${choice.label} ${choice.value}`.toLowerCase().includes(needle)) : choices
    choose(0)
  }

  function choose(index) {
    selected = Math.max(0, Math.min(index, rows.length - 1))
    changed.Fire()
  }

  function openSelected() {
    const row = rows[selected]
    if (!row) return
    Dialog.Close()
    System.OpenExternal(row.value)
  }

  search.Changed.Connect(refresh)
  search.KeyPressed.Connect((key) => {
    if (key === "ArrowDown") choose(selected + 1)
    else if (key === "ArrowUp") choose(selected - 1)
    else if (key === "Escape") Dialog.Close()
  })

  function linkRow(index) {
    const row = rows[index]
    return ui.option(
      {
        label: row.label,
        help: row.value,
        selected: index === selected,
        fill: index === selected ? "surface-selected" : undefined,
        pad: 8,
        radius: 4,
        hover: "surface-hover",
        onPress: () => choose(index),
      },
      [
        ui.col({ gap: 2, w: "full" }, [
          ui.text(row.label, { size: 13, color: "text-strong", noWrap: true, truncate: true }),
          ...(row.description
            ? [ui.text(row.description, { size: 12, color: "text-weak", noWrap: true, truncate: true })]
            : []),
        ]),
      ],
    )
  }

  function render() {
    return ui.col({ gap: 12, pad: 16, w: "full" }, [
      ui.text("Quick Links", { size: 14, weight: "semibold", color: "text-strong" }),
      ui.field({
        w: "full",
        editor: search,
        placeholder: "Search links in the conversation",
        keys: ["ArrowUp", "ArrowDown", "Escape"],
        onSubmit: openSelected,
      }),
      rows.length === 0
        ? ui.text("No links match.", { size: 13, color: "text-weak", py: 6 })
        : ui.listbox({ w: "full", label: "Links" }, [
            ui.virtualList({
              count: rows.length,
              estimatedRowHeight: 48,
              version: changed.Version(),
              maxH: 340,
              scrollToIndex: selected,
              renderRow: linkRow,
            }),
          ]),
      ui.row({ justify: "end", gap: 8, w: "full" }, [
        ui.button({ text: "Cancel", variant: "ghost", onPress: () => Dialog.Close() }),
        ui.button({ text: "Open", variant: "primary", disabled: rows.length === 0, onPress: openSelected }),
      ]),
    ])
  }

  ctx.AddDialog({ id: "quick-links", title: "Quick Links", render })

  async function showQuickLinks() {
    const session = Sessions.Routed()
    if (!session) {
      Toast.Info("Start a session.")
      return
    }

    const links = extractLinks(await loadMessages(session))
    if (links.length === 0) {
      Toast.Info("No links found in this session.")
      return
    }

    choices = optionsFrom(links)
    search.SetText("")
    refresh()
    Dialog.Open("quick-links")
    search.Focus()
  }

  ctx.AddCommand({
    id: "open",
    title: "Open session links",
    keywords: "links urls",
    bind: typeof keybind === "string" && keybind !== "none" ? keybind : undefined,
    slash: { name: "links" },
    run: () =>
      showQuickLinks().catch(() => {
        Toast.Error("Could not load session links.")
      }),
  })
})
