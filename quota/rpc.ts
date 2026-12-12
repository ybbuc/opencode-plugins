import { Rpc } from "@opencode/plugin/rpc"

const Meter = {
  type: "object",
  properties: {
    usedPercent: { type: "number" },
    resetsAt: { type: "number" },
    projectedPercent: { type: "number" },
  },
  required: ["usedPercent"],
  additionalProperties: false,
} as const

const Windows = {
  type: "object",
  properties: { session: Meter, weekly: Meter },
  additionalProperties: false,
} as const

// Deliberately only usage numbers and reset times: no tokens, keys or login material crosses this boundary.
export const QuotaRpc = Rpc.define({
  id: "quota",
  methods: {
    status: {
      input: { type: "object", additionalProperties: false },
      output: {
        type: "object",
        properties: {
          ollama: {
            type: "object",
            properties: { session: Meter, weekly: Meter, purchasedUsd: { type: "number" } },
            required: ["purchasedUsd"],
            additionalProperties: false,
          },
          copilot: {
            type: "object",
            properties: {
              usedPercent: { type: "number" },
              resetsAt: { type: "number" },
              plan: { type: "string" },
              projectedPercent: { type: "number" },
            },
            required: ["usedPercent"],
            additionalProperties: false,
          },
          chatgpt: Windows,
          claude: {
            type: "object",
            properties: { session: Meter, weekly: Meter, loggedOut: { type: "boolean" } },
            additionalProperties: false,
          },
        },
        additionalProperties: false,
      },
    },
  },
  events: {},
})
