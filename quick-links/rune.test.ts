import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import type { Plugin } from "@opencode/plugin/tui"
import { extractLinks } from "./links.ts"

type Message = ReturnType<Plugin.Context["data"]["session"]["message"]["list"]>[number]
type QuickLink = { url: string; title?: string }
type Option = { label: string; description?: string; value: string }

// The Rune host loads the folder's CommonJS source, so require it the same way.
const rune = createRequire(import.meta.url)("./rune/links.js") as {
  extractLinks: (messages: Message[]) => QuickLink[]
  messagesFrom: (body: unknown) => Message[]
  optionsFrom: (links: QuickLink[]) => Option[]
}

const conversation = [
  { id: "user", type: "user", text: "See https://example.com/guide." },
  {
    id: "assistant",
    type: "assistant",
    content: [
      { type: "text", text: "[`rmcp`](https://example.com/guide) and https://example.com/page_(one)." },
      { type: "text", text: "**[PR](https://github.com/anomalyco/opencode-console/pull/2090)**" },
      { type: "text", text: "**[Nested](https://example.com/page_(one_(two))/details)**" },
      { type: "reasoning", text: "https://private.example/reasoning" },
      {
        type: "tool",
        id: "tool",
        name: "test",
        time: { created: 0 },
        state: { status: "completed", input: {}, content: [{ type: "text", text: "https://example.com/tool" }] },
      },
    ],
  },
  { id: "synthetic", type: "synthetic", text: "https://private.example/synthetic" },
] as unknown as Message[]

test("the Rune copy extracts the same links as the shared extractor", () => {
  const links = rune.extractLinks(conversation)
  assert.deepEqual(links, extractLinks(conversation))
  assert.deepEqual(links, [
    { url: "https://example.com/page_(one_(two))/details", title: "Nested" },
    { url: "https://github.com/anomalyco/opencode-console/pull/2090", title: "PR" },
    { url: "https://example.com/page_(one)", title: undefined },
    { url: "https://example.com/guide", title: "rmcp" },
  ])
})

test("adapts the server's message page into dialog choices", () => {
  const body = { data: conversation, cursor: { next: undefined } }
  assert.deepEqual(
    rune.optionsFrom(rune.extractLinks(rune.messagesFrom(body))),
    [
      { label: "Nested", description: "example.com/page_(one_(two))/details", value: "https://example.com/page_(one_(two))/details" },
      { label: "PR", description: "github.com/anomalyco/opencode-console/pull/2090", value: "https://github.com/anomalyco/opencode-console/pull/2090" },
      { label: "example.com/page_(one)", value: "https://example.com/page_(one)" },
      { label: "rmcp", description: "example.com/guide", value: "https://example.com/guide" },
    ],
  )
  assert.deepEqual(rune.messagesFrom(undefined), [])
  assert.deepEqual(rune.messagesFrom({ data: "nope" }), [])
})

type Command = {
  id: string
  title: string
  keywords?: string
  bind?: string
  slash?: { name: string }
  run: () => Promise<void> | void
}

type Node = { type: string; [key: string]: any }

function flat(value: unknown): Node[] {
  if (Array.isArray(value)) return value.flatMap(flat)
  return value && typeof value === "object" && "type" in value ? [value as Node, ...flat((value as Node).children)] : []
}

// ui.* constructors become their control's props; a virtual list builds every row now.
const ui = new Proxy({} as Record<string, (...args: any[]) => Node[]>, {
  get: (_target, name) => (first: any = {}, second: any = []) => {
    if (name === "text") return [{ type: "text", text: String(first) }]
    const children =
      name === "virtualList" && typeof first.renderRow === "function"
        ? Array.from({ length: first.count }, (_, index) => first.renderRow(index)).flat(Infinity)
        : [second].flat(Infinity).filter(Boolean)
    if (name !== "option") return [{ type: String(name), ...first, children }]
    const texts = flat(children).flatMap((child) => (child.type === "text" ? [child.text as string] : []))
    return [{ type: "option", ...first, selected: first.selected === true, children, texts, press: () => first.onPress() }]
  },
})

// Loads the Rune entry as the host would, with the host's modules replaced by stubs.
function setup() {
  const source = readFileSync(fileURLToPath(new URL("./rune/init.js", import.meta.url)), "utf8")
  const module = { exports: () => {} }
  const require = (id: string) => {
    if (id === "@opencode/plugin") return { defineWindow: (half: unknown) => half }
    if (id === "@opencode/ui") return ui
    if (id === "./links") return rune
    throw new Error(`the test does not provide ${id}`)
  }
  new Function("require", "module", "exports", source)(require, module, module.exports)
  return module.exports as (ctx: unknown) => void
}

const load = setup()

function mount(input: { options?: Record<string, unknown>; pages?: Message[][]; session?: boolean } = {}) {
  const commands: Command[] = []
  const dialogs: { id: string; render: () => unknown }[] = []
  const toasts: { info?: string; error?: string }[] = []
  const opened: string[] = []
  const dialogCalls: string[] = []
  const requests: { path: string; options: unknown }[] = []
  const pages = [...(input.pages ?? [[]])]
  const edited: ((text: string) => void)[] = []
  const pressed: ((key: string) => void)[] = []
  let text = ""
  const search = {
    Text: () => text,
    SetText: (value: string) => {
      text = value
      edited.forEach((callback) => callback(value))
    },
    Focus: () => {},
    Changed: { Connect: (callback: (text: string) => void) => edited.push(callback) },
    KeyPressed: { Connect: (callback: (key: string) => void) => pressed.push(callback) },
  }
  const services: Record<string, unknown> = {
    App: { PluginOptions: () => input.options ?? {} },
    Dialog: {
      Open: (id: string) => dialogCalls.push(id),
      Close: () => dialogCalls.push("close"),
    },
    Server: {
      EncodeUri: encodeURIComponent,
      RequestAsync: async (_method: string, path: string, _body: unknown, options: unknown) => {
        requests.push({ path, options })
        return { ok: true, status: 200, json: { data: pages.shift() ?? [], cursor: { next: pages.length > 0 ? "c1" : undefined } } }
      },
    },
    Sessions: {
      Routed: () => (input.session === false ? null : { id: "ses_a", serverId: "s2", directory: "/work" }),
    },
    System: { OpenExternal: (url: string) => opened.push(url) },
    Toast: {
      Info: (title: string) => toasts.push({ info: title }),
      Error: (title: string) => toasts.push({ error: title }),
    },
  }
  const ctx = {
    GetService: (name: string) => services[name],
    CreateEditor: () => search,
    CreateSignal: () => ({ Fire: () => {}, Version: () => 0 }),
    AddCommand: (command: Command) => commands.push(command),
    AddDialog: (dialog: (typeof dialogs)[number]) => dialogs.push(dialog),
  }
  load(ctx)

  // Renders the dialog as the host would and reads its controls back.
  function render() {
    const nodes = flat(dialogs[0]!.render())
    const list = nodes.find((node) => node.type === "virtualList")
    return {
      field: nodes.find((node) => node.type === "field")!,
      rows: (list?.children ?? []) as Node[],
      button: (label: string) => nodes.find((node) => node.type === "button" && node.text === label)!,
    }
  }

  return {
    command: commands[0]!, toasts, opened, requests, dialogs, dialogCalls, pages, render,
    type: (value: string) => search.SetText(value),
    press: (key: string) => pressed.forEach((callback) => callback(key)),
    text: () => text,
  }
}

const twoLinks = [
  [{ id: "user", type: "user", text: "[First](https://one.example/first)" } as unknown as Message],
  [{ id: "assistant", type: "assistant", content: [{ type: "text", text: "[Last](https://two.example/last)" }] } as unknown as Message],
]

test("reads every page from the routed session's server and opens the pick", async () => {
  const harness = mount({ options: { keybind: "ctrl+shift+o" }, pages: twoLinks })

  assert.equal(harness.command.id, "open")
  assert.equal(harness.command.title, "Open session links")
  assert.equal(harness.command.keywords, "links urls")
  assert.equal(harness.command.bind, "ctrl+shift+o")
  assert.equal(harness.command.slash?.name, "links")

  await harness.command.run()
  assert.deepEqual(harness.requests, [
    { path: "/api/session/ses_a/message?limit=200&order=asc", options: { server: "s2", directory: "/work" } },
    { path: "/api/session/ses_a/message?limit=200&cursor=c1", options: { server: "s2", directory: "/work" } },
  ])

  const picker = harness.render()
  assert.equal(picker.field.placeholder, "Search links in the conversation")
  assert.deepEqual(picker.field.keys, ["ArrowUp", "ArrowDown", "Escape"])
  assert.deepEqual(picker.rows.map((row) => row.texts), [
    ["Last", "two.example/last"],
    ["First", "one.example/first"],
  ])

  picker.field.onSubmit({ text: "" })
  assert.deepEqual(harness.opened, ["https://two.example/last"])
  assert.deepEqual(harness.dialogCalls, [harness.dialogs[0]!.id, "close"])
})

test("moves the selection and opens the clicked row", async () => {
  const harness = mount({ pages: twoLinks })
  await harness.command.run()

  harness.press("ArrowDown")
  harness.press("ArrowDown")
  assert.deepEqual(harness.render().rows.map((row) => row.selected), [false, true])
  harness.press("ArrowUp")
  assert.deepEqual(harness.render().rows.map((row) => row.selected), [true, false])

  harness.render().rows[1].press()
  const picker = harness.render()
  assert.deepEqual(picker.rows.map((row) => row.selected), [false, true])
  picker.button("Open").onPress()
  assert.deepEqual(harness.opened, ["https://one.example/first"])

  assert.deepEqual(harness.dialogCalls, [harness.dialogs[0]!.id, "close"])
})

test("Escape and Cancel dismiss the picker without opening a link", async () => {
  for (const action of ["Escape", "Cancel"]) {
    const harness = mount({ pages: twoLinks })
    await harness.command.run()
    if (action === "Escape") harness.press(action)
    else harness.render().button(action).onPress()
    assert.deepEqual(harness.opened, [])
    assert.deepEqual(harness.dialogCalls, [harness.dialogs[0]!.id, "close"])
  }
})

test("the search filters the links, disables Open on no match, and starts fresh next time", async () => {
  const harness = mount({ pages: twoLinks })
  await harness.command.run()

  harness.type("FIRST")
  assert.deepEqual(harness.render().rows.map((row) => row.texts), [["First", "one.example/first"]])
  assert.equal(harness.render().button("Open").disabled, false)

  harness.type("missing")
  const picker = harness.render()
  assert.deepEqual(picker.rows, [])
  assert.equal(picker.button("Open").disabled, true)
  picker.field.onSubmit({ text: "missing" })
  assert.deepEqual(harness.opened, [])

  harness.pages.push(...twoLinks)
  await harness.command.run()
  assert.equal(harness.text(), "")
  assert.equal(harness.render().rows.length, 2)
})

test("explains an empty session and rejects a bad keybind", async () => {
  assert.throws(() => mount({ options: { keybind: 1 } }), {
    message: "opencode-quick-links keybind option must be a non-empty string or false",
  })

  const sessionless = mount({ session: false })
  await sessionless.command.run()
  assert.deepEqual(sessionless.toasts, [{ info: "Start a session." }])

  const empty = mount()
  await empty.command.run()
  assert.deepEqual(empty.toasts, [{ info: "No links found in this session." }])
})
