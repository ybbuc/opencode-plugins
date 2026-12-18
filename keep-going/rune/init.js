const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")

const DEFAULT_ENTER = true
const DEFAULT_HIDDEN = true
const DEFAULT_MESSAGE = "Continue."

function getEnter(options) {
  if (options.enter === undefined) return DEFAULT_ENTER
  if (typeof options.enter !== "boolean") throw new Error("opencode-keep-going enter option must be a boolean")
  return options.enter
}

function getHidden(options) {
  if (options.hidden === undefined) return DEFAULT_HIDDEN
  if (typeof options.hidden !== "boolean") throw new Error("opencode-keep-going hidden option must be a boolean")
  return options.hidden
}

function getMessage(options) {
  if (options.message === undefined) return DEFAULT_MESSAGE
  if (typeof options.message !== "string" || options.message.trim() === "") {
    throw new Error("opencode-keep-going message option must be a non-empty string")
  }
  return options.message
}

module.exports = plugin.defineWindow((ctx) => {
  const App = ctx.GetService("App")
  const Composer = ctx.GetService("Composer")
  const Server = ctx.GetService("Server")
  const Sessions = ctx.GetService("Sessions")
  const Store = ctx.GetService("Store")
  const Toast = ctx.GetService("Toast")

  const options = (typeof App.PluginOptions === "function" && App.PluginOptions()) || {}
  const enter = Store.Value("enter", getEnter(options))
  const hidden = Store.Value("hidden", getHidden(options))
  const message = Store.Value("message", getMessage(options))
  const messageEditor = ctx.CreateEditor(message.Get())
  let sending = false

  const guarded =
    typeof Composer.Text === "function" &&
    typeof Composer.Quotable === "function" &&
    typeof Composer.Focused === "function" &&
    typeof Composer.Composing === "function"

  if (!guarded) {
    console.warn("keep-going: this app build cannot read the composer, so Enter is left alone")
  }

  function canContinue() {
    const session = Sessions.Routed()
    return session != null && session.parentId == null && Server.CanWrite()
  }

  function safe() {
    if (!enter.Get() || !Composer.Focused() || Composer.Composing()) return false
    if (typeof Composer.Picker === "function" && Composer.Picker() != null) return false
    if (!Composer.Quotable() || Composer.Text().trim() !== "") return false
    // Contract 1.22+: also sees file and quote attachments, but not context files or in-flight uploads.
    if (typeof Composer.IsEmpty === "function" && !Composer.IsEmpty()) return false
    return canContinue()
  }

  async function send(session) {
    try {
      const path = `/api/session/${Server.EncodeUri(session.id)}/${hidden.Get() ? "synthetic" : "prompt"}`
      const response = await Server.RequestAsync(
        "POST",
        path,
        { text: message.Get(), metadata: { source: "opencode-keep-going" }, resume: true },
        { server: session.serverId, directory: session.directory }
      )
      if (!response || !response.ok) Toast.Error("Could not continue the session.")
    } catch {
      Toast.Error("Could not continue the session.")
    } finally {
      sending = false
    }
  }

  function continueSession() {
    if (sending) return true
    const session = Sessions.Routed()
    if (!session) return false
    sending = true
    task.spawn(() => send(session))
    return true
  }

  ctx.AddCommand({
    id: "continue",
    title: "Keep going",
    description: "Continue the routed session with the same agent and model",
    keywords: "keep going continue proceed resume",
    section: "session",
    slash: { name: "keep-going" },
    requiresSession: true,
    enabled: canContinue,
    run: () => (canContinue() ? continueSession() : false),
  })

  if (guarded) {
    ctx.AddCommand({
      id: "send",
      title: "Keep going on Enter",
      description: "Press Enter on an empty prompt to continue the session",
      section: "prompt",
      bind: "enter",
      editable: true,
      hidden: true,
      requiresSession: true,
      enabled: safe,
      run: () => {
        if (!safe()) return false
        return continueSession()
      },
    })
  }

  ctx.AddSetting({
    id: "enter",
    title: "Enter to continue",
    description:
      "Press Enter on an empty prompt to continue. The app cannot see every attachment: context files and uploads in progress always, and files and quotes before plugin contract 1.22. An attachment-only prompt the app misses sends the continue message instead. /keep-going works regardless.",
    keywords: "keep going enter continue prompt",
    render: (view) =>
      ui.switch({
        key: "keep-going-enter",
        label: "Enter to continue",
        checked: enter.Get(),
        onChange: view.Handler((event) => enter.Set(event.checked === true)),
      }),
  })

  ctx.AddSetting({
    id: "hidden",
    title: "Send as a hidden message",
    description: "Send the continue message as a hidden prompt instead of a visible user message.",
    keywords: "hidden synthetic visible show continue",
    render: (view) =>
      ui.switch({
        key: "keep-going-hidden",
        label: "Send as a hidden message",
        checked: hidden.Get(),
        onChange: view.Handler((event) => hidden.Set(event.checked === true)),
      }),
  })

  ctx.AddSetting({
    id: "message",
    title: "Continue message",
    description: "The text sent by Enter or /keep-going. Press Enter in the field to save it.",
    keywords: "message text continue proceed",
    render: (view) =>
      ui.field({
        key: "keep-going-message",
        editor: messageEditor,
        placeholder: DEFAULT_MESSAGE,
        w: 220,
        onSubmit: view.Handler((event) => {
          const text = typeof event.text === "string" ? event.text : messageEditor.Text()
          if (text.trim() === "") {
            Toast.Error("The continue message cannot be empty.")
            messageEditor.SetText(message.Get())
            return
          }
          message.Set(text)
        }),
      }),
  })
})
