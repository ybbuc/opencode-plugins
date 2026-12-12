const LINK_PATTERN = /\[([^\[\]]*)\]\((https?:\/\/[^\s<>"'`]+)|(https?:\/\/[^\s<>"'`]+)/gi
const TRAILING_PUNCTUATION = /[\],.;:!?}*]+$/

function trimLink(url) {
  let depth = 0

  for (let index = 0; index < url.length; index++) {
    if (url[index] === "(") depth++
    if (url[index] !== ")") continue
    if (depth === 0) return url.slice(0, index).replace(TRAILING_PUNCTUATION, "")
    depth--
  }

  return url.replace(TRAILING_PUNCTUATION, "")
}

function messageTexts(message) {
  if (message.type === "user") return [message.text]
  if (message.type !== "assistant") return []
  return message.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
}

function extractLinks(messages) {
  const found = []

  for (const message of messages) {
    for (const text of messageTexts(message)) {
      for (const match of text.matchAll(LINK_PATTERN)) {
        try {
          const raw = match[2] ?? match[3]
          const title = (match[1] || "").replace(/(?<![\\`])(`+)(?!`)([^`]+)\1(?!`)/g, "$2").trim() || undefined
          const parsed = new URL(trimLink(raw))
          if (parsed.protocol === "http:" || parsed.protocol === "https:") found.push({ url: parsed.href, title })
        } catch {}
      }
    }
  }

  const links = new Map()
  for (const { url, title } of found.reverse()) {
    if (!links.get(url)) links.set(url, title)
  }

  return Array.from(links, ([url, title]) => ({ url, title }))
}

// The server's message list already has the shape the extractor reads: a user message's text and
// an assistant message's content parts, without tool output.
function messagesFrom(body) {
  return body && Array.isArray(body.data) ? body.data : []
}

function optionsFrom(links) {
  return links.map((link) => {
    const displayUrl = link.url.replace(/^https?:\/\//, "")
    return link.title
      ? { label: link.title, description: displayUrl, value: link.url }
      : { label: displayUrl, value: link.url }
  })
}

module.exports = { extractLinks, messagesFrom, optionsFrom }
