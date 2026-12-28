# OpenCode plugins

Plugins for [OpenCode V2](https://opencode.ai/v2/docs/) that help you write Git commits, keep agents from skipping Git hooks, track model pricing and account usage, find links without scrolling, and resume a session with one key. Pick the plugins you want; none requires enabling the others.

- **[commit](#commit)** — a commit-writing skill with Git context and message-validation tools.
- **[git-hook-guard](#git-hook-guard)** — denies agent shell commands that skip or disable Git hooks.
- **[copilot-usage](#copilot-usage)** — an opt-in local log of finished GitHub Copilot turns.
- **[peak](#peak)** — peak/off-peak pricing status and a countdown in the terminal and desktop app.
- **[quota](#quota)** — account usage, reset times, and usage projections for supported providers.
- **[quick-links](#quick-links)** — search and open links from the active conversation by their titles.
- **[keep-going](#keep-going)** — press Enter on an empty prompt to continue the active session.

## Installation

You need [OpenCode V2](https://opencode.ai/v2/docs/) and Git.

### Install one plugin with OpenCode

OpenCode's native installer supports selecting a repository subdirectory. Run the command for the plugin you want:

**commit**

```sh
opencode plugin add 'github:ybbuc/opencode-plugins#main::path:commit'
```

**git-hook-guard**

```sh
opencode plugin add 'github:ybbuc/opencode-plugins#main::path:git-hook-guard'
```

**copilot-usage**

```sh
opencode plugin add 'github:ybbuc/opencode-plugins#main::path:copilot-usage'
```

Then replace the new string entry in your `plugins` array with an object that opts in:

```json
{
  "package": "github:ybbuc/opencode-plugins#main::path:copilot-usage",
  "options": { "enabled": true }
}
```

Finally, [create the local log](#copilot-usage). Installing the plugin alone does not start logging.

**peak**

```sh
opencode plugin add 'github:ybbuc/opencode-plugins#main::path:peak'
```

**quota**

```sh
opencode plugin add 'github:ybbuc/opencode-plugins#main::path:quota'
```

**quick-links**

```sh
opencode plugin add 'github:ybbuc/opencode-plugins#main::path:quick-links'
```

**keep-going**

```sh
opencode plugin add 'github:ybbuc/opencode-plugins#main::path:keep-going'
```

`::path:` selects just that plugin's package. The installer adds it to your **global** OpenCode configuration, so it applies across projects. This enables the plugin's server, terminal, and [desktop](#opencode-desktop) features where available.

See OpenCode's [plugin installation documentation](https://opencode.ai/v2/docs/plugins#manage) for Git URLs, version pinning, and package management.

### Local installation

The desktop plugins are plain JavaScript in each plugin's `rune/` folder; using them does not require a build.

1. Clone the repository outside OpenCode's automatically discovered plugin directories:

   ```sh
   git clone https://github.com/ybbuc/opencode-plugins.git "$HOME/opencode-plugins"
   ```

   For Quick Links in the terminal, install its runtime dependencies in the checkout first (requires npm):

   ```sh
   npm --prefix "$HOME/opencode-plugins/quick-links" ci --omit=dev
   ```

2. Add **only the plugin you want** to the `plugins` array in `~/.config/opencode/opencode.jsonc` (or `$XDG_CONFIG_HOME/opencode/opencode.jsonc` if set). For example, to enable only `quota`:

   ```jsonc
   {
     "$schema": "https://opencode.ai/config.json",
     "plugins": ["{env:HOME}/opencode-plugins/quota"]
   }
   ```

   Replace `quota` with the directory name of the plugin you want. To enable several, add one entry per plugin. For [copilot-usage](#copilot-usage), use the object form shown below instead of a bare path. **Merge this entry into your existing configuration; do not replace unrelated settings.**

3. OpenCode reloads configuration changes automatically. Use `/reload` if you need to force a reload, then check the plugin list:

   ```sh
   opencode plugin list
   ```

Cloning downloads the collection, but only configured plugins are enabled. Each plugin directory is self-contained, so the others need to be present only if you configure them.

For project-only use, put the local path in that project's `opencode.jsonc` instead. For desktop use across windows, use the global configuration shown above.

### OpenCode Desktop

OpenCode Desktop builds that load Psychoscript plugin packages (tested with `0.0.0-dev-1461`) get each plugin's desktop part from the server: the package's `./gui-experimental` export points to its native Psychoscript manifest, `rune/plugin.toml`. Installing a plugin as above is enough. Approve it when the app asks, including any capabilities it requests: [Quota](#quota) and [Keep Going](#keep-going) need `server-write`, to read usage from Quota's server part and to send the continue message.

If you copied a plugin's `rune/` folder into the app's `plugins` data folder with earlier versions of these instructions, remove that copy so the plugin comes only from the server.

The `options` in a plugin's `plugins` entry also reach its desktop part. For example, to open Quick Links with **Ctrl+Shift+O** and send a visible `Proceed.` when you press Enter on an empty prompt:

```jsonc
{
  "plugins": [
    { "package": "{env:HOME}/opencode-plugins/quick-links", "options": { "keybind": "ctrl+shift+o" } },
    { "package": "{env:HOME}/opencode-plugins/keep-going", "options": { "hidden": false, "message": "Proceed." } }
  ]
}
```

[Keep Going](#keep-going) settings saved in the app override these defaults. With Enter enabled, add text before submitting an attachment-only prompt.

## commit

Adds the **commit** skill and tools that bind your approval to the proposed files and message:

| Tool | Purpose |
| --- | --- |
| `commit.context` | Read the branch, recent commit subjects, working-tree changes, untracked files, and possible-secret-file warnings. |
| `commit.check` | Reflow and validate a draft commit message. |
| `commit.prepare` | Capture the proposed Git content and exact messages without touching the real index or publishing preview blobs to the repository's object store. |

In a Git repository, ask OpenCode:

```text
Use the commit skill to commit my changes.
```

The skill considers all uncommitted changes by default, proposes separate commits for unrelated changes, and asks you to approve the selected files and exact messages **before staging or committing**. Partial and split previews list changes they leave out. You can name a subset of files or explicitly request an amend. If the proposed content or `HEAD` changes, preview it again. Git hooks still run, and the skill never pushes.

Previewing runs the repository’s Git clean filters. A filter such as Git LFS may still write to its own storage.

The apply command requires Node.js 22.18 or later. To also require OpenCode's shell confirmation, add this rule to your `opencode.jsonc` `permissions` array and choose **Allow once** for each approved proposal:

```json
{ "action": "shell", "resource": "*node */commit/apply.ts*", "effect": "ask" }
```

Other agents and apps can use the same tools through `commit/cli.ts`, run from inside the repository. `check` and `prepare` take the tool's input as JSON on stdin:

```sh
node commit/cli.ts context
node commit/cli.ts check < message.json
node commit/cli.ts prepare < proposal.json
node commit/cli.ts show [proposal id]
node commit/cli.ts apply <proposal id> [group numbers...]
```

Messages use conventional-commit-style subjects, a 72-character subject limit, and body wrapping at 70 characters. See the [skill](commit/SKILL.md) and [message format](commit/references/message-format.md) for the full workflow.

## git-hook-guard

When an agent runs a shell command that skips or disables Git hooks, OpenCode denies it with a reason instead of running it or asking you, so a quick **Allow once** can't let it through. The agent sees a message like:

```text
Blocked: this command skips Git hooks (found `git commit -n` (`-n` is `--no-verify`)). Drop the bypass, run the command again, read the hook output, and fix what fails. Ask the user before changing hook configuration such as lefthook.yml, core.hooksPath, or .git/hooks.
```

It denies:

- `--no-verify` on Git subcommands that support it, including unambiguous prefixes such as `--no-veri`, and `-n` where it means `--no-verify` (`git commit`, `git am`), including combined flags such as `-anm`
- `core.hooksPath` overrides through `git -c`, `--config-env`, `GIT_CONFIG_*` variables, or writes with `git config`; modern and legacy reads and unsets of the setting are allowed
- `LEFTHOOK=0`, `LEFTHOOK=false`, `HUSKY=0`, or a nonempty `LEFTHOOK_EXCLUDE`, `LEFTHOOK_BIN`, or `LEFTHOOK_CONFIG`, set before a command or with `export`
- `lefthook uninstall`, run directly, by path, or through a runner such as `pnpm exec` or `npx`; mentioning those words in `echo`, `grep`, or a commit message is allowed
- likely writes under `.git/hooks`: commands such as `rm`, `cp`, `mv`, `chmod`, `sed -i`, and `find -delete`, plus output redirections, including relative paths after a literal `cd .git/hooks`. Reads such as `cat`, `ls`, `grep`, and `git diff` are allowed

These are caught inside `bash -c`, `sh -c`, and `eval`; after `env` (including `-S`/`--split-string`), `sudo` (including value-taking long options), `command`, `nohup`, `time`, `timeout`, and `nice`; after shell reserved words such as `if`/`then` and `while`/`do`, negation, and brace groups; in compound commands such as `cd x && …`; and with paths such as `/usr/bin/git` or after `git --attr-source`. There are no options.

Parser errors, including exceeding the shell nesting limit, cause a denial. Unrecognized syntax isn't necessarily a parser error.

It also removes inherited `LEFTHOOK`, `HUSKY`, `LEFTHOOK_EXCLUDE`, `LEFTHOOK_BIN`, and `LEFTHOOK_CONFIG` values that disable hooks from the environment of shell commands OpenCode runs. It leaves inherited `GIT_CONFIG_*` variables alone, because safely removing one indexed entry would mean renumbering the rest.

git-hook-guard applies only to commands that agents run through OpenCode's shell tool, and only to what the command text shows. It is a heuristic: unusual or unrecognized shell syntax can pass. It doesn't see a script that skips hooks on its own, edits made with OpenCode's file tools, or commands you run in a terminal. Treat it as a guardrail for agents and keep running the same checks in CI.

Adapted from the command policy in [Rat Stack](https://github.com/joelhooks/rat-stack/blob/main/scripts/vcs-command-policy.js) under the [MIT license](git-hook-guard/LICENSE).

## copilot-usage

For eligible top-level turns that used only GitHub Copilot, the plugin sends a transcript with common credentials masked to `github-copilot/claude-haiku-5.5`. Haiku skips trivial work or returns one entry for the local `~/.local/share/copilot-usage-log.md`. The log stays local, but summarization is a separate Copilot call. Enable it explicitly:

```jsonc
{
  "plugins": [
    {
      "package": "{env:HOME}/opencode-plugins/copilot-usage",
      "options": { "enabled": true }
    }
  ]
}
```

Merge this entry into your existing `plugins` array, as in [Local installation](#local-installation). Without `"enabled": true`, the plugin does not subscribe to events.

The plugin never creates the log. Create it yourself, with `Status: active` as its first `Status:` line and `## Entries` as its last heading. Otherwise turns are skipped:

```md
# Copilot usage log

Status: active

## Entries
```

## peak

Shows the selected model's pricing phase and time until the next phase. It appears in the **terminal prompt footer** and as a **desktop composer pill**. For example:

```text
off-peak · 2h 14m
```

Currently supports the `deepseek-v4.1-flash` and `deepseek-v4-pro` model families on these providers:

| Provider ID | Weekday peak windows (UTC) |
| --- | --- |
| `ollama-cloud` | 12:00–18:00 |
| `opencode-go` | 01:00–04:00 and 06:00–10:00 |

Weekends are off-peak for both. The indicator refreshes every minute and stays hidden for unsupported providers or models. No credentials or plugin options are needed for the indicator itself.

The schedules are [hard-coded](peak/peak.ts), not fetched live. Check [Ollama pricing](https://ollama.com/pricing) and [OpenCode Go](https://opencode.ai/v2/docs/console/go/) when pricing policies change.

In the [desktop app](#opencode-desktop), it shows the pricing phase and countdown above the composer.

## quota

Shows usage for the **currently selected provider** in the terminal prompt footer and a desktop composer pill. Percentages show **usage consumed**, not remaining allowance. Example in the terminal:

```text
24% · 2h 14m | 38% · 3d 4h
```

For Copilot, an arrow shows projected usage at the reset, for example `38% → 76% · 3d 4h`. It is a projection, not an additional quota.

| Provider | Usage shown | Required OpenCode connection |
| --- | --- | --- |
| OpenCode Go (`opencode-go`) | Session, weekly, and monthly limits when available | An account with Go usage limits available in OpenCode |
| Ollama Cloud (`ollama-cloud`) | Session and weekly usage | Ollama Cloud API key |
| GitHub Copilot (`github-copilot`) | Premium-interaction usage and projected usage at reset | GitHub Copilot OAuth login with a finite premium-interaction quota |
| ChatGPT (`openai`) | Session and weekly usage | ChatGPT/Codex OAuth login with an account ID; an OpenAI API key does not provide these subscription quotas |
| Claude Agent (`claude-agent`) | Five-hour session and weekly usage | Claude Code subscription login; Anthropic API keys are not supported |

Connect the provider through OpenCode first; the plugin reuses its stored credentials. There is no separate plugin credential setup, and `quota` works without enabling `peak`.

Claude Agent uses Claude Code's own login: the default macOS `Claude Code-credentials` Keychain entry, or `~/.claude/.credentials.json` on other systems or when Keychain is unavailable. `CLAUDE_CONFIG_DIR` selects a file-backed login instead. The plugin never writes the login itself; when the stored access token has expired it runs `claude auth status`, which lets Claude Code refresh and store the token, then reads it again. A login whose refresh token is dead still needs an interactive `claude` login, and the plugin waits an hour before asking the CLI again.

Usage refreshes on load and every **minute**. Claude backs off for the response's `Retry-After` when the server sends one, else 30 minutes. Countdown and projection displays refresh every minute. Weekly projections for Ollama, ChatGPT, and Claude Agent are desktop-only; Copilot projections appear in both interfaces.

If nothing appears, check the selected provider, its connection, and whether the account exposes the relevant quota. Claude Agent is the exception: an expired or revoked Claude Code login shows `Logged out` rather than a blank footer. Unlimited Copilot premium quotas are not displayed. Failed refreshes keep the last successful reading, so the display can be stale. Provider usage endpoints, including GitHub's internal, ChatGPT's backend, and Claude's undocumented OAuth APIs, can change independently of this plugin.

In the [desktop app](#opencode-desktop), the pill shows current usage and reset countdowns, for example `24% · 2h 14m | 38% · 3d 4h`. Click it for usage bars, projections, exact reset times, OpenCode Go's monthly usage, and purchased Ollama credits when available. The desktop part reads usage from the server part, so enable Quota on each server that hosts sessions to see providers other than OpenCode Go.

## quick-links

Run `/links` or choose **Open session links** from the command palette. Type to filter the list, then press Enter to open the selected link in your default browser. In the desktop app, assign a shortcut in **Settings › Shortcuts** or set `keybind` as shown below.

Quick Links lists HTTP and HTTPS links from user and assistant messages, not tool output. Each destination appears once, newest first. Markdown links show their labels alongside the URL, with inline-code markers removed from labels like `rmcp`. Bare links show only the URL.

No shortcut is assigned by default. To set one, replace the Quick Links entry in your `plugins` array with an entry like this:

```jsonc
{
  "package": "github:ybbuc/opencode-plugins#main::path:quick-links",
  "options": { "keybind": "ctrl+shift+o" }
}
```

For a local installation, use your Quick Links directory as `package` instead. Set `keybind` to `false` or `"none"` to disable the shortcut; `/links` still works.

Adapted from [vimtor's opencode-quick-links](https://github.com/vimtor/opencode-plugins/tree/main/packages/opencode-quick-links) under the [MIT license](quick-links/LICENSE).

## keep-going

In the terminal, press Enter with the session prompt focused and empty to continue with the same agent and model. The plugin leaves Enter alone when the prompt contains text or is in shell mode.

In the desktop app, press Enter on an empty prompt, use `/keep-going`, or choose **Keep going** from the command palette. In the plugin settings, turn off **Enter to continue** or change **Continue message** or **Send as a hidden message**; set the `enter` option to `false` to turn Enter off by default. The app cannot always tell an attachment-only draft from an empty one: builds before plugin contract 1.22 cannot see attachments, and later builds miss files still uploading to a remote server. See the [desktop configuration example](#opencode-desktop) to set defaults.

By default, the plugin sends `Continue.` without showing it in the conversation. To send a visible `Proceed.`, replace the Keep Going entry in your `plugins` array with:

```jsonc
{
  "package": "github:ybbuc/opencode-plugins#main::path:keep-going",
  "options": { "hidden": false, "message": "Proceed." }
}
```

For a local installation, use your Keep Going directory as `package` instead.

Adapted from [vimtor's opencode-keep-going](https://github.com/vimtor/opencode-plugins/tree/main/packages/opencode-keep-going) under the [MIT license](keep-going/LICENSE).

## Updating and removing plugins

### Desktop app

The desktop app updates with the package: update or remove a plugin as below. If an update asks again for approval, for example because it requests a new capability, approve it in **Settings › Extensions › Plugins**.

### Git-package installations

Once native installation succeeds, check for updates with:

```sh
opencode plugin check
```

Use the same package specifier you installed to update or remove one plugin. For example, for `quota`:

```sh
opencode plugin update 'github:ybbuc/opencode-plugins#main::path:quota'
opencode plugin remove 'github:ybbuc/opencode-plugins#main::path:quota'
```

Replace `quota` with the directory name of the plugin you want. These commands don't update local checkouts.

### Local installations

Update the checkout:

```sh
git -C "$HOME/opencode-plugins" pull --ff-only
```

Then use `/reload` in OpenCode. To remove a local plugin, remove its path from the `plugins` array. The checkout can stay in place for any other plugins you use.
