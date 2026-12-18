import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const source = readFileSync(fileURLToPath(new URL("./rune/init.js", import.meta.url)), "utf8")

function load() {
  const module = { exports: {} }
  const plugin = { defineWindow: (setup) => ({ setup }) }
  const ui = {
    switch: (props) => ({ kind: "switch", props }),
    field: (props) => ({ kind: "field", props }),
  }
  const require = (id) => {
    if (id === "@opencode/plugin") return plugin
    if (id === "@opencode/ui") return ui
    throw new Error(`unexpected require(${JSON.stringify(id)})`)
  }
  new Function("module", "exports", "require", source)(module, module.exports, require)
  return module.exports.setup
}

const setup = load()
const view = { Handler: (fn) => fn }

function mount(options = {}, overrides = {}) {
  const calls = []
  const toasts = []
  const commands = []
  const settings = new Map()
  const stores = new Map()
  let pending = []
  const composer = {
    text: "",
    focused: true,
    composing: false,
    picker: null,
    quotable: true,
    ...overrides.composer,
  }
  const state = {
    session: { id: "ses_a", serverId: "local", directory: "/tmp" },
    writable: true,
    response: { ok: true },
    fail: false,
    gate: null,
  }
  globalThis.task = {
    spawn(fn) {
      const promise = fn()
      pending.push(promise)
      return promise
    },
  }
  const ctx = {
    GetService(name) {
      if (name === "App") return { PluginOptions: () => options }
      if (name === "Composer") {
        const service = {
          Text: () => composer.text,
          Focused: () => composer.focused,
          Composing: () => composer.composing,
          Picker: () => composer.picker,
          Quotable: () => composer.quotable,
        }
        if (composer.attached !== undefined) service.IsEmpty = () => composer.text === "" && !composer.attached
        for (const missing of overrides.missing || []) delete service[missing]
        return service
      }
      if (name === "Sessions") return { Routed: () => state.session }
      if (name === "Server") {
        return {
          EncodeUri: (text) => encodeURIComponent(text),
          CanWrite: () => state.writable,
          RequestAsync: async (method, path, body, requestOptions) => {
            calls.push({ method, path, body, options: requestOptions })
            if (state.gate) await state.gate
            if (state.fail) throw new Error("offline")
            return state.response
          },
        }
      }
      if (name === "Store") {
        return {
          Value(storeName, initial) {
            if (!stores.has(storeName)) {
              let value = initial
              stores.set(storeName, { Get: () => value, Set: (next) => { value = next } })
            }
            return stores.get(storeName)
          },
        }
      }
      if (name === "Toast") return { Error: (title) => toasts.push(title) }
      throw new Error(`unexpected service ${name}`)
    },
    CreateEditor(initial) {
      return {
        text: initial,
        Text() { return this.text },
        SetText(text) { this.text = text },
      }
    },
    AddCommand(spec) { commands.push(spec) },
    AddSetting(spec) { settings.set(spec.id, spec) },
  }
  setup(ctx)
  return {
    calls,
    toasts,
    commands,
    settings,
    stores,
    composer,
    state,
    enterCommand() { return commands.find((command) => command.bind === "enter") },
    continueCommand() { return commands.find((command) => command.slash?.name === "keep-going") },
    render(id) { return settings.get(id).render(view) },
    value(name) { return stores.get(name).Get() },
    async flush() {
      while (pending.length > 0) {
        const batch = pending
        pending = []
        await Promise.all(batch)
      }
    },
  }
}

test("registers a visible slash command and a hidden Enter command", () => {
  const h = mount()
  assert.equal(h.commands.length, 2)
  const keepGoing = h.continueCommand()
  assert.equal(keepGoing.bind, undefined)
  assert.equal(keepGoing.slash.name, "keep-going")
  assert.notEqual(keepGoing.hidden, true)
  const enter = h.enterCommand()
  assert.equal(enter.bind, "enter")
  assert.equal(enter.hidden, true)
})

test("Enter is on by default and /keep-going still works when it is turned off", () => {
  const h = mount()
  assert.equal(h.value("enter"), true)
  assert.equal(h.render("enter").props.checked, true)
  assert.equal(h.enterCommand().enabled(), true)
  h.render("enter").props.onChange({ checked: false })
  assert.equal(h.enterCommand().enabled(), false)
  assert.equal(h.enterCommand().run(), false)
  assert.equal(h.continueCommand().enabled(), true)
})

test("guards Enter only when the host exposes the composer checks", () => {
  const warn = console.warn
  console.warn = () => {}
  try {
    assert.equal(mount().commands.length, 2)
    for (const name of ["Text", "Quotable", "Focused", "Composing"]) {
      const h = mount({}, { missing: [name] })
      assert.equal(h.commands.length, 1, name)
      assert.equal(h.continueCommand().enabled(), true, name)
    }
    assert.equal(mount({}, { missing: ["Picker"] }).commands.length, 2)
  } finally {
    console.warn = warn
  }
})

test("defaults to a hidden Continue. message with native settings", () => {
  const h = mount()
  assert.equal(h.value("hidden"), true)
  assert.equal(h.value("message"), "Continue.")
  assert.equal(h.render("hidden").props.checked, true)
  assert.equal(h.render("message").props.editor.Text(), "Continue.")
})

test("the visible command sends hidden Continue. with resume", async () => {
  const h = mount()
  assert.equal(h.continueCommand().run(), true)
  await h.flush()
  assert.deepEqual(h.calls, [
    {
      method: "POST",
      path: "/api/session/ses_a/synthetic",
      body: { text: "Continue.", metadata: { source: "opencode-keep-going" }, resume: true },
      options: { server: "local", directory: "/tmp" },
    },
  ])
})

test("the visible command sends a visible Proceed. prompt", async () => {
  const h = mount({ hidden: false, message: "Proceed." })
  h.continueCommand().run()
  await h.flush()
  assert.equal(h.calls[0].path, "/api/session/ses_a/prompt")
  assert.equal(h.calls[0].body.text, "Proceed.")
  assert.equal(h.calls[0].body.resume, true)
})

test("the visible command ignores composer text, IME, shell, focus and pickers", async () => {
  const h = mount()
  h.composer.text = "Explain this"
  h.composer.focused = false
  h.composer.composing = true
  h.composer.quotable = false
  h.composer.picker = "model"
  assert.equal(h.continueCommand().enabled(), true)
  assert.equal(h.continueCommand().run(), true)
  await h.flush()
  assert.equal(h.calls.length, 1)
})

test("the visible command needs a writable root session", () => {
  for (const [name, apply] of [
    ["none", (h) => { h.state.session = null }],
    ["subagent", (h) => { h.state.session = { id: "ses_child", serverId: "local", directory: "/tmp", parentId: "ses_a" } }],
    ["read-only", (h) => { h.state.writable = false }],
  ]) {
    const h = mount()
    apply(h)
    assert.equal(h.continueCommand().enabled(), false, name)
    assert.equal(h.continueCommand().run(), false, name)
    assert.deepEqual(h.calls, [], name)
  }
})

test("Enter sends hidden Continue. by default", async () => {
  const h = mount()
  assert.equal(h.enterCommand().enabled(), true)
  assert.equal(h.enterCommand().run(), true)
  await h.flush()
  assert.equal(h.calls[0].path, "/api/session/ses_a/synthetic")
  assert.equal(h.calls[0].body.resume, true)
})

test("Enter declines for text, IME, shell, pickers, focus, no session, read-only or subagents", () => {
  const cases = [
    ["text", (h) => { h.composer.text = "Explain this" }],
    ["ime", (h) => { h.composer.composing = true }],
    ["shell", (h) => { h.composer.quotable = false }],
    ["picker", (h) => { h.composer.picker = "model" }],
    ["focus", (h) => { h.composer.focused = false }],
    ["session", (h) => { h.state.session = null }],
    ["read-only", (h) => { h.state.writable = false }],
    ["subagent", (h) => { h.state.session = { id: "ses_child", serverId: "local", directory: "/tmp", parentId: "ses_a" } }],
  ]
  for (const [name, apply] of cases) {
    const h = mount()
    apply(h)
    assert.equal(h.enterCommand().enabled(), false, name)
    assert.equal(h.enterCommand().run(), false, name)
    assert.deepEqual(h.calls, [], name)
  }
})

test("the enter option defaults Enter off and the stored setting still wins", () => {
  const h = mount({ enter: false })
  assert.equal(h.value("enter"), false)
  assert.equal(h.render("enter").props.checked, false)
  assert.equal(h.enterCommand().enabled(), false)
  h.render("enter").props.onChange({ checked: true })
  assert.equal(h.value("enter"), true)
  assert.equal(h.render("enter").props.checked, true)
  assert.equal(h.enterCommand().enabled(), true)
})

test("Enter treats a whitespace-only prompt as empty", async () => {
  const h = mount()
  h.composer.text = "   "
  assert.equal(h.enterCommand().run(), true)
  await h.flush()
  assert.equal(h.calls.length, 1)
})

test("Enter leaves an attachment-only prompt alone when the host reports emptiness", async () => {
  const h = mount({}, { composer: { attached: true } })
  assert.equal(h.enterCommand().enabled(), false)
  assert.equal(h.enterCommand().run(), false)
  h.composer.attached = false
  assert.equal(h.enterCommand().run(), true)
  await h.flush()
  assert.equal(h.calls.length, 1)
})

test("suppresses repeated sends while admission is pending", async () => {
  const h = mount()
  let release
  h.state.gate = new Promise((resolve) => { release = resolve })
  assert.equal(h.continueCommand().run(), true)
  assert.equal(h.continueCommand().run(), true)
  assert.equal(h.calls.length, 1)
  release()
  await h.flush()
  assert.equal(h.continueCommand().run(), true)
  await h.flush()
  assert.equal(h.calls.length, 2)
})

test("reports failed admission and permits retry", async () => {
  const h = mount()
  h.state.fail = true
  h.continueCommand().run()
  await h.flush()
  assert.deepEqual(h.toasts, ["Could not continue the session."])
  h.state.fail = false
  h.continueCommand().run()
  await h.flush()
  assert.equal(h.calls.length, 2)
})

test("reports a refused admission", async () => {
  const h = mount()
  h.state.response = { ok: false }
  h.continueCommand().run()
  await h.flush()
  assert.deepEqual(h.toasts, ["Could not continue the session."])
})

test("native settings switch to a visible Proceed. message", async () => {
  const h = mount()
  h.render("hidden").props.onChange({ checked: false })
  const field = h.render("message")
  field.props.editor.SetText("Proceed.")
  field.props.onSubmit({ text: "Proceed." })
  assert.equal(h.value("hidden"), false)
  assert.equal(h.value("message"), "Proceed.")
  h.continueCommand().run()
  await h.flush()
  assert.equal(h.calls[0].path, "/api/session/ses_a/prompt")
  assert.equal(h.calls[0].body.text, "Proceed.")
})

test("refuses an empty continue message", () => {
  const h = mount()
  const field = h.render("message")
  field.props.editor.SetText(" ")
  field.props.onSubmit({ text: " " })
  assert.equal(h.value("message"), "Continue.")
  assert.equal(field.props.editor.Text(), "Continue.")
  assert.deepEqual(h.toasts, ["The continue message cannot be empty."])
})

test("rejects invalid plugin options", () => {
  assert.throws(() => mount({ enter: "true" }), { message: "opencode-keep-going enter option must be a boolean" })
  assert.throws(() => mount({ hidden: "yes" }), { message: "opencode-keep-going hidden option must be a boolean" })
  assert.throws(() => mount({ message: " " }), { message: "opencode-keep-going message option must be a non-empty string" })
})
