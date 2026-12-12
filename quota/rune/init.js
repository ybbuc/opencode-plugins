const plugin = require("@opencode/plugin")
const setup = require("./adapter")

module.exports = plugin.defineWindow(setup)
