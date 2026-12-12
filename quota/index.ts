import { Plugin } from "@opencode/plugin"
import { QuotaRpc } from "./rpc.ts"
import { createStatusLoader } from "./status.ts"

export default Plugin.define({
  id: "quota",
  async setup(ctx) {
    const status = createStatusLoader(ctx)
    await ctx.rpc.register(QuotaRpc, { status: () => status() })
  },
})
