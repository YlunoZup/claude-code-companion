# Claude Code Companion

**Claude Code Companion** (`ccc`) is an unofficial launcher and account-aware statusline for [Claude Code](https://docs.anthropic.com/en/docs/claude-code), not an Anthropic product. Switch between Claude accounts with one command, see which Claude account each one is signed into, and how much of its 5-hour and weekly limits is left — live. With a ChatGPT plan, the GPT models run in Claude Code too, picked in `/model` like any other.

Previously named `claude-multi-account`; the command remains `ccc`, and existing profiles, sign-ins, shared history and memory stay in place.

## Statusline

The statusline appears at the bottom of every Claude Code session and shows which account you are in, what the session is doing, and how much of the account's limits is left:

```
 Account 1 (Personal)  Opus 4.1   main  ~/code/claude-code-companion   ctx 74k/200k (37%)  5h 77% left · week 40% left
```

| Segment | What it shows |
|---------|---------------|
| **Account** | The active account's name from `config.json`, or the signed-in identity for a profile that has no entry |
| **Model** | The model the session is using |
| **Git** | The current branch; hidden outside a repository and on a detached HEAD |
| **Directory** | The working directory: `~` for home, and only the last two components of anything deeper |
| **Context** | Context window usage: green below 50%, amber below 80%, red from there |
| **Limits** | The Claude account's 5-hour and weekly allowance left, from Claude Code. Under a fifth left, it also shows the reset time. On a [GPT model](#chatgpt-usage-figures), `ChatGPT · Codex week 96% left` shows Codex-reported limits for a matching account email, not ccc's app cap; cached figures are labeled. Without verified figures it says `Using ChatGPT plan` |

Each segment is white text on its own colour block, so the account is readable at a glance — no need to check config or environment variables. The statusline is a single Node script with no dependencies, so there is nothing else to install.

## Account Picker

Run `ccc` to get the interactive picker. Every account shows who it is signed in as, its plan, and how much of its 5-hour and weekly limits is left right now:

```

  ┏━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┓
  ┃                                                          ┃
  ┃   ◆  Claude Code Companion                               ┃
  ┃      Accounts · models · usage                           ┃
  ┃                                                          ┃
  ┣━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┫
  ┃                                                          ┃
  ┃   [1]  ●  Personal                                       ┃
  ┃         me@example.com  ·  Claude Pro                    ┃
  ┃         5h    █████░░░░░  45% left · resets in 3h 48m    ┃
  ┃         week  █████████░  86% left · resets in 4d 22h    ┃
  ┃                                                          ┃
  ┃   [2]  ●  Work                                           ┃
  ┃         work@example.com  ·  Claude Max 20x              ┃
  ┃         5h    ██████████ 100% left                       ┃
  ┃         week  ░░░░░░░░░░   0% left · resets in 2d 21h    ┃
  ┃                                                          ┃
  ┃   [3]  ●  Client  same login as [1]                      ┃
  ┃         me@example.com  ·  Claude Pro                    ┃
  ┃         5h    █████░░░░░  45% left · resets in 3h 48m    ┃
  ┃         week  █████████░  86% left · resets in 4d 22h    ┃
  ┃                                                          ┃
  ┃   [4]  ○  Spare                                          ┃
  ┃         not logged in  ·  ccc login 4                    ┃
  ┃                                                          ┃
  ┃   [5]  ●  ChatGPT                                        ┃
  ┃         me@example.com  ·  ChatGPT                       ┃
  ┃         GPT models in Claude Code, on your ChatGPT plan  ┃
  ┃         usage: chatgpt.com/settings/usage                ┃
  ┃                                                          ┃
  ┗━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┛

  Select account [1/2/3/4/5, r to refresh, q to quit]:
```

- **Usage** is the share of each limit still *left*: green at half or more, amber under half, red under a fifth. The 5-hour window has no reset time until something starts it.
- **same login as [n]** means two slots are signed into one Claude account, so they share its limits. `ccc login <slot>` puts a different Claude account in the slot.
- **ChatGPT** is the account `ccc gpt login` adds: Claude Code on the [GPT models](#gpt-models). A Claude account set to always offer them as well is marked **+ GPT models**.
- Press a number to launch that account, **r** to fetch the usage again, **q** to quit. `ccc list` prints the same overview without the prompt.

## Swapping Accounts Mid-Conversation

When an account runs out, or any time you would rather be on another one, type this inside Claude Code:

```
/swap        # a list of your accounts, each with how much it has left
/swap 2      # straight to account 2
```

`/swap` opens the list in Claude Code's own question dialog, the way `/effort` does: the accounts with the most left first, up to four, and any other account number typed under **Other**. Pick one and the **same conversation** carries on there, at the same effort level, on the same model: no Ctrl+C, no `ccc` again, no `/resume`, no `/effort`. It never reaches the model, so it works on an account that is out of usage: press Esc on Claude Code's limit message, then type `/swap`.

Claude Code reloads for a second or two on the way, because a running Claude Code stays on the account it started with. It also remembers which Claude account a conversation belongs to, and before one continues under another it asks twice: whether to copy the conversation to this account, then to confirm. `ccc` answers both for you, so the swap needs no hand on the keyboard. It presses Enter only on the option it has just seen highlighted, by that option's full wording; a screen it does not recognise, or a key you press meanwhile, leaves the question to you. Any other question Claude Code asks on the way, such as whether to trust the folder, is yours. The conversation goes on as a copy owned by the new account, and the original stays with the account that started it. Set `CCC_SWAP_ANSWER=0` to answer those two yourself; `ccc` then says which answers carry on.

Nothing needs setting up: `install.sh` installs it, and `/swap` is then in every session of every account, however the session was opened: by `ccc`, by `/resume`, by Claude Code's background service, or by a plain `claude`. What is installed:

- **The `ccc-swap` plugin**, from a marketplace of `ccc`'s own in `~/.claude-profiles/marketplace`, installed in each account with Claude Code's own `claude plugin` commands (which add it to that account's `settings.json`). It adds `/swap` and shows the list. `install.sh` installs it in every account in `config.json`, and `ccc` installs it in an account added later the first time it starts it; a new `ccc` brings the plugin up to date the same way. `claude plugin disable ccc-swap@ccc` turns it off for an account, and `ccc` leaves it off.
- **`~/.claude-profiles/answer-copy.py`**, which starts the reopened Claude Code in a terminal of its own and gives the two answers. It needs `python3`; without it, `/swap` still works and the two questions are yours.
- **A `UserPromptSubmit` hook**, through a `--settings` file of each launch's own (merged with any `--settings` you pass), for a Claude Code too old to load the plugin: there `/swap` closes Claude Code, shows `ccc`'s own account picker, and reopens the conversation on the account picked.

How it fits together: `ccc` stays running behind every Claude Code it starts instead of handing the terminal over. `/swap` there leaves a request with the conversation and its effort level for that `ccc`, and asks Claude Code to close; `ccc` starts the chosen account with `--resume <conversation> --effort <level>` plus the options you started with (`-c`, `--resume` and the opening prompt are dropped, since the conversation already has them). In a session no `ccc` is behind, such as one `/resume` or the background service opened, `/swap` hands the terminal to `ccc` on the chosen account instead, the way Claude Code hands it to an editor, and the conversation carries on there the same way; when you quit it, the session you swapped from closes too, since the conversation moved on without it. The model is the one the account you left was set to, so an `opus[1m]` conversation keeps its 1M-token context; an account on the GPT models keeps its own. All accounts share one session history, which is what lets the conversation follow.

A session that was already open before `/swap` was installed has not loaded it, and needs opening again once.

`/swap` works on macOS and Linux; the Windows launcher does not offer it yet.

## GPT Models

With a ChatGPT plan, Claude Code can run on the GPT models too. It is still Claude Code — its screen, tools, slash commands, `CLAUDE.md`, configured MCP servers and hooks — with a GPT model answering instead of Claude. Codex is never the coding agent; an installed Codex is used only for the optional [usage lookup](#chatgpt-usage-figures).

```bash
ccc gpt login     # sign in with ChatGPT, once; adds an account for the GPT models
ccc 6             # that account: Claude Code on GPT only (its number is printed at sign-in)
ccc 2 --gpt       # any Claude account, with the GPT models added to /model
ccc gpt on 2      # ...on every launch of account 2 (ccc gpt off 2 stops)
ccc gpt sync 1    # merge account 1's plugins and public MCP setup into the ChatGPT profile
ccc gpt status    # who is signed in, and which models the plan gives
ccc gpt models    # the models, refreshed from OpenAI
ccc gpt logout    # sign ChatGPT out and revoke ccc's access
```

In `/model` the GPT models appear as rows marked **ChatGPT plan**. On a Claude account they come after the Claude models, and switching back and forth works within one conversation — switch between turns, not while a tool call is running. The effort control works on them too: Claude Code's effort becomes the GPT model's reasoning effort. Claude Code's default is High, while OpenAI's own defaults for these models are lower, so Medium or Low saves plan usage.

On the ChatGPT account, every model request goes to OpenAI: Claude Code's Haiku helper names map to a smaller GPT model, and other Claude model aliases map to the primary GPT model. The header may read `API Usage Billing`, and `/cost` can show estimates based on the Claude alias's list prices; neither is a billing receipt. GPT requests use ccc's ChatGPT OAuth sign-in, with no API-key fallback. Connected-app credit spending can still cost extra if you enable it in ChatGPT's usage settings; ccc does not inspect or change those purchasing preferences.

### Multiple ChatGPT accounts

Create a slot, then explicitly sign that slot in with ChatGPT:

```bash
ccc add Loopsmiths       # note the new slot number; for example, 7
ccc gpt login 7          # convert slot 7 to GPT and choose its ChatGPT account
ccc 7                   # run using only slot 7's ChatGPT identity
ccc gpt status 7
ccc gpt models 7
ccc login 7             # after conversion, also signs this GPT slot in
ccc gpt logout 7        # leaves slot 6 and every other identity signed in
ccc gpt sync 1 7        # optionally merge account 1's public workflow into 7
```

Converting a slot preserves its name, Claude settings, existing Claude credentials and shared history. The existing primary ChatGPT sign-in stays in `~/.claude-profiles/chatgpt/`; independent slot 7 stores its own registration, credentials, catalogs, usage, locks and router sessions under `~/.claude-profiles/chatgpt/accounts/7/`. No credentials are copied between slots.

New registrations do not send the previous account's email or ID-token hint. Choose the desired ChatGPT account on OpenAI's sign-in page; if browser cookies keep selecting another account, use its account-switching flow or open the printed link in a private browser window. An existing OpenAI registration is bound to its user/workspace: use `ccc gpt login 7 --new` to replace **only slot 7's** registration when changing that identity. Declining authorization keeps its previous saved sign-in.

Without a number, management commands use the active GPT session's identity (`CCC_GPT_PROFILE`), or the first configured GPT slot outside a session. Explicit numbers override that context. Mixed Claude/GPT launches use the first configured GPT identity. Usage percentages are still shown only when Codex reports a matching email; another identity may correctly show an account mismatch instead of borrowing the primary account's figures.

### How it works

`ccc gpt login` is OpenAI's [Sign in with ChatGPT plan usage](https://developers.openai.com/siwc/token-sharing-open-source), which OpenAI opened to open-source tools and personal projects that run locally. You approve **Claude Code Companion** once in the browser (existing registrations may still show `claude-multi-account`); its requests then count against your ChatGPT plan, and you can cap or cut off its share at [chatgpt.com/settings/usage](https://chatgpt.com/settings/usage). The sign-in is ccc's own, kept in `~/.claude-profiles/chatgpt/auth.json` (readable by you alone). Login/logout persistence and token refresh share a lock so a background refresh cannot restore signed-out credentials or overwrite a newer saved login. It never touches the Codex app's `~/.codex/auth.json`: OpenAI replaces the refresh token on every use, so two programs sharing one login would sign each other out.

A launch with the GPT models starts `router.cjs`, which listens on `127.0.0.1` for as long as that Claude Code runs and is the address Claude Code sends its requests to (`ANTHROPIC_BASE_URL`). By the model each request names:

- **a Claude model** goes on to `api.anthropic.com` with the account's own login — Claude Code's header, which the router passes on and never stores. The body is unchanged except that GPT-specific encrypted thinking blocks are removed from a conversation switched back to Claude. Claude's rate-limit headers come back unchanged.
- **a GPT model** is translated to OpenAI's Responses API and back. Its encrypted reasoning is carried in thinking-block signatures when thinking is enabled. Claude's private reasoning is not passed to GPT, nor GPT's to Claude; their visible conversation and tool results do carry over. Tools loaded on demand through ToolSearch become callable, and web search runs on OpenAI's.

The GPT rows reach `/model` through a `modelPicker` setting passed with `--settings`. Each "behaves as" `claude-sonnet-5` for client-side capabilities, without changing the actual GPT model ID sent to OpenAI. Its auto-compact window is capped at the catalog's stated window: currently 500K for GPT-6.1-Sol and 272K for the other listed models. The statusline uses that GPT window rather than the Claude alias's 1M. This does not unlock 1M or prove full-window recall: catalog metadata, short conversations and compaction have been checked, but a successful full-window sentinel test has not. The router does not silently truncate history.

Tool and schema serialization is deterministic. Deferred functions are appended with `additional_tools` at the discovery results that load them, rather than repeatedly changing the initial tool list and invalidating the earlier prefix. If the endpoint refuses that input type, the router retries with the complete loaded tool list instead. Full main-session history, encrypted reasoning and the selected effort remain intact; GPT-specific guidance favors concise fresh-agent briefs when cloning the whole transcript is unnecessary. These changes improve cache eligibility, not a guaranteed cache hit or subscription discount; no unsupported cache-control or retention fields are forced onto the endpoint.

A per-session key protects the loopback router. `~/.claude-profiles/chatgpt/router.log` records models, reasoning effort, status, reported token counts, cache-key/prefix fingerprints and provider reasoning counters, never prompts or credentials. Missing cache details are distinguished from a reported zero, and reasoning tokens are not added to output twice. For a locally enforced stop sequence, generation is canceled before OpenAI sends final usage; the log marks those totals as incomplete rather than claiming zero usage.

### ChatGPT usage figures

`ccc list`, `ccc gpt status` and the statusline can show limits reported by an installed Codex. ccc calls `account/read` first and requires its ChatGPT email to match ccc's own sign-in before asking `account/rateLimits/read`. Codex handles its own credentials; no coding thread or model turn is started. Discovery checks PATH, supported IDE extensions and the macOS Codex app; `CCC_CODEX_BIN` can select a binary or `none` to disable the lookup.

Plan labels use OpenAI's numbered Pro tiers: `prolite` → **ChatGPT Pro 100**, `pro` → **ChatGPT Pro 200**, and `promax` → **ChatGPT Pro 500**. Plus and Go are shown by name. These are plan names, not a calculation of your regional subscription price or invoice.

These are **Codex-reported limits, not ccc's connected-app cap**. Matching an email does not verify that both apps use the same workspace or usage bucket. Check [chatgpt.com/settings/usage](https://chatgpt.com/settings/usage) for ccc's app-specific allowance, credit spending and purchasing controls. A 5-hour window is shown only if Codex actually reports one; a missing window is not assumed to be full.

The picker and text status command request a fresh snapshot. During GPT sessions the router refreshes after answers, at most once every two minutes. The statusline also starts a background refresh when its verified snapshot is missing or due; it never waits for Codex, and failed lookups share the same cooldown. Figures older than that interval, or retained after a temporary failure, are marked cached. A detected account mismatch or signed-out Codex hides the numbers. Snapshots are bound to ccc's sign-in and cleared on login/logout, so an earlier account's usage and plan label cannot carry over. The verified cache is separate from older routers' unverified snapshots, so sessions left running across an upgrade cannot overwrite it.

### Plugins and profile setup

`ccc 1 --gpt` keeps account 1's existing Claude Code setup and adds GPT models. The separate ChatGPT profile starts with its own settings; it does not automatically inherit your plugins or user MCP servers. To merge them once:

```bash
ccc gpt sync 1
```

This adds locally installed user plugins, their non-sensitive options, public HTTP/SSE MCP endpoints, and links to local skills, commands, agents, rules and `CLAUDE.md`. Existing target choices win, including disabled plugins and custom instructions. Plugin files are reused from the source profile, so keep that profile's installed files available. Repeat the command for newly added customizations; manage existing plugin versions in the target profile normally.

The merge refuses invalid JSON or a target configuration it detects changing during the operation. It does **not** copy account credentials, inline MCP secrets, permissions, environment variables, user hooks, or Claude-account-synced skills. Skipped configurations are listed. Remote MCP servers may require a separate sign-in through `/mcp`; Claude-hosted connectors and cloud-synced customizations are not guaranteed to be available without a Claude login. Restart the ChatGPT session after syncing.

### Limits

- **Usage and billing.** When the plan or ccc's app cap is exhausted, the error links to ChatGPT's usage settings. There is no API-key fallback. Optional connected-app credit spending is controlled in ChatGPT, not by ccc.
- **Auto mode.** GPT cannot use Anthropic's server-side safeguards. The router explicitly reports that beta as unsupported, allowing Claude Code's own local classifier fallback to evaluate tool calls through GPT. Permission checks are not bypassed; classifier decisions and safety reliability can still differ from Claude's.
- **Web search** runs on OpenAI's search when a GPT model asks Claude Code's WebSearch tool, so it counts against your ChatGPT plan too. Anthropic's other server-side tools, such as code execution, run on Anthropic's servers, so a GPT model goes without them.
- **A GPT model saved as the default.** `/model` can save a GPT model as an account's default. `ccc` then adds the GPT models whenever it starts that account, but a plain `claude` cannot run it — which matters only for the default profile, the one `claude` itself opens. `ccc repair` points it out.
- **History and reasoning.** `/resume` and project memory remain in Claude Code's shared project storage. Long sessions can compact into a summary; shared history does not mean either model receives the other's private reasoning or every original token forever.
- **Settings.** Explicit `--settings` are merged without discarding per-model effort settings; invalid JSON stops the launch rather than silently dropping permission rules. GPT windows cannot be raised above the catalog limit through those settings.
- **Not an Anthropic feature.** Claude Code supports other endpoints through `ANTHROPIC_BASE_URL`, but running non-Claude models is an unsupported integration. The underlying model is still GPT, not Claude reasoning, and an identical model does not guarantee identical behavior or reliability in different coding-agent harnesses.

## How It Works

Claude Code uses the `CLAUDE_CONFIG_DIR` environment variable to determine where it reads credentials and config from. This tool manages multiple config directories (one per account) and sets the right env var before launching `claude`.

- **Account 1** uses the default `~/.claude` directory
- **Account 2+** use isolated directories under `~/.claude-profiles/`
- Shared data (projects, todos) is linked so all accounts see the same workspace
- `settings.json` is deliberately **not** shared: each account keeps its own, so each gets its own statusline
- Each account authenticates independently

The launcher is called `ccc`, not `cc`, because `/usr/bin/cc` is the system C compiler on macOS and most Linux distros. Installing a `cc` into a directory early in `PATH` would shadow it and break anything that shells out to the compiler.

### Where credentials live

On **macOS**, Claude Code stores OAuth credentials in the login Keychain rather than on disk, under these service names:

| Profile | Keychain service |
|---------|------------------|
| Default (`~/.claude`, no `CLAUDE_CONFIG_DIR`) | `Claude Code-credentials` |
| Any other profile | `Claude Code-credentials-<sha256(absolute config dir)[0:8]>` |

For example, `sha256("/Users/you/.claude-profiles/account2")[0:8]` is `04f595a6`, giving `Claude Code-credentials-04f595a6`.

`ccc` detects a logged-in account with `security find-generic-password -s "<service>"` and deliberately **no** `-w` flag. An attribute-only lookup confirms the entry exists without reading the secret, so macOS never shows a Keychain permission prompt and the check costs about 10 ms.

On **Linux and Windows**, and on older Claude Code builds, credentials are still a `.credentials.json` file inside the config directory. The picker checks that path too, so both storage models work.

The account email and plan shown in the picker come from each profile's `.claude.json` under the `oauthAccount` key, which is plain JSON and needs no Keychain access. Note that the default profile's copy lives at `~/.claude.json` in your home directory, while every other profile keeps its own inside the config directory.

### Live usage

The usage figures come from Claude Code itself — the numbers its `/usage` screen shows. For each signed-in account, `ccc` starts `claude -p` in that account's profile and sends it a single `get_usage` control request: no prompt, so no model call and no usage of its own; hooks off, no MCP servers, nothing saved. Every account is asked at once, which takes a second or two.

`ccc` never reads your login token. Claude Code reads the credentials and, when the token has expired, refreshes it under its own locks. A refresh from outside could race a Claude Code session running on the same account and sign it out. It is also why an account you have not used for a day still shows live numbers.

Set `CCC_NO_USAGE=1` to leave usage out and open the picker instantly.

## Prerequisites

- [Node.js](https://nodejs.org) (v18+)
- [Claude Code](https://docs.anthropic.com/en/docs/claude-code) installed and in your PATH
- [git](https://git-scm.com), optionally, for the branch segment

## Install

```bash
git clone https://github.com/YlunoZup/claude-multi-account.git claude-code-companion
cd claude-code-companion
```

**macOS / Linux / Git Bash:**
```bash
bash install.sh
```

**Windows (CMD):**
```cmd
install.bat
```

> Under Git Bash, `install.sh` and `ccc` do not work from a home folder whose path contains an apostrophe (`C:\Users\O'Brien`): Git Bash hands such a path to Node without converting it to a Windows path, and Node cannot open it.

The installer will:
1. Create `~/.claude-profiles/` with the picker, statusline, and config files
2. Set up an `account2` directory with symlinks to shared data
3. Configure the statusline in Claude Code's `settings.json`
4. Install the `ccc` launcher to `~/.local/bin/`

### Custom install directory

Pass a directory to install the launcher elsewhere:

```bash
bash install.sh /usr/local/bin
```

## Usage

**Account launches bypass tool approvals by default** (`--dangerously-skip-permissions`), whether you use `ccc 1`, `ccc -1`, or select an account in the picker, including GPT and mixed sessions. Use this only in trusted projects. An explicit `--permission-mode` is honored instead, for example `ccc 1 --permission-mode plan`; running `claude` directly keeps its usual defaults. Management commands such as login/logout are unchanged, and Claude Code's own first-use bypass warning and managed restrictions still apply.

```bash
# Open the interactive account picker
ccc

# Launch directly with any account by number
ccc 1        # Account 1 (default ~/.claude)
ccc 2        # Account 2
ccc 3        # Account 3 (if configured)

# Pass any Claude Code flags after the account number
ccc 2 --permission-mode plan  # explicitly choose a different permission mode
ccc 1 -c    # continue mode
ccc 3 -r "fix the bug in auth.ts"

# Every account, who it is signed in as, and its live usage
ccc list

# Inside Claude Code: carry the conversation over to another account
/swap        # pick from the list
/swap 2      # straight to account 2

# GPT models on your ChatGPT plan (see "GPT Models" above)
ccc gpt login              # sign in with ChatGPT; adds an account for them
ccc 2 --gpt                # account 2 with the GPT models added to /model

# Manage accounts
ccc add My Work            # add an account (prompts for a name if you leave it out)
ccc login 3                # sign slot 3 in again, or into a different Claude account
ccc logout 3               # sign slot 3 out
ccc rename 3 Client Work    # rename slot 3
ccc remove 3               # take slot 3 off the list (its folder is kept)
ccc repair                 # check every account and fix what can be fixed
ccc help                   # all of the above
```

`ccc login` and `ccc logout` run Claude Code's own `claude auth login` and `claude auth logout` for Claude slots; anything after the number goes along, so `ccc login 3 --email you@example.com` pre-fills the sign-in page. For GPT slots they select that slot's ChatGPT sign-in instead. `relogin` is another name for `login`. To turn an existing Claude slot into an independent GPT account, use `ccc gpt login N` first.

`ccc repair`, or `ccc repair 3` for one account, recreates a missing profile folder, relinks the shared session history and puts back a missing statusline. What only you can do — signing an account in, or giving a slot that duplicates another its own Claude account — it lists with the command that does it, and it exits non-zero while anything is left. It never rewrites a `settings.json` it cannot parse, or replaces a real `projects` folder.

## First-Time Setup for New Accounts

After installing, sign each additional account in:

```bash
ccc login 2    # signs Account 2 in
ccc login 3    # signs Account 3 in (if configured)
```

This runs Claude Code's own sign-in in that account's profile, which opens the browser. `ccc 2` works too: Claude Code asks you to sign in the first time it starts there. After that, the picker shows who the account is signed in as, and its usage.

## Configuration

### Account config

Edit `~/.claude-profiles/config.json` to customize account names:

```json
{
  "accounts": {
    "1": { "name": "Account 1 (Personal)", "configDir": null },
    "2": { "name": "Account 2 (Work)", "configDir": "account2" }
  }
}
```

- `name` — Display name shown in the picker and the statusline
- `configDir` — Subdirectory under `~/.claude-profiles/` (`null` = default `~/.claude`)

### Statusline appearance

The segments sit flush against each other, which looks the same in any font. With a [Nerd Font](https://www.nerdfonts.com) or a Powerline-patched font you can have Powerline arrows between them instead: set `SEPARATOR` in `src/statusline.js` to `"\uE0B0"`, and `BRANCH_MARK` to `"\uE0A0 "` for a branch symbol, then re-run the installer.

### Adding more accounts

Use `ccc add` to add a new account in one step:

```bash
ccc add                  # prompts for a name
ccc add Client Project   # creates with name "Client Project"
```

This automatically:
- Finds the next account number
- Creates the profile directory (`~/.claude-profiles/accountN/`)
- Updates `config.json`
- Sets up `settings.json` with the statusline

Then run `ccc login N` to sign the new account in. The picker will show it immediately.

`ccc add` is not the only way in: logging into a new slot with `ccc N` works too. `ccc` checks each profile's `settings.json` on every launch and adds the statusline when it is missing, so a profile created that way still gets one. A `statusLine` that runs something else is left alone.

## How the Statusline Works

The statusline is a Node.js script (`statusline.js`) that Claude Code runs as an external command, piping it a JSON description of the session. On each refresh it:

1. **Resolves the account** — reads `CLAUDE_CONFIG_DIR` to tell which profile is active, then looks its name up in `config.json`, falling back to the identity Claude Code recorded for that profile
2. **Reads the session** — the model, working directory, context window usage and plan limits come straight from the JSON Claude Code pipes in, so showing the limits costs no extra request
3. **Asks git for the branch** — `git rev-parse --abbrev-ref HEAD` in the working directory, given one second; set `CCC_GIT_TIMEOUT_MS` if a large repository or a network drive needs longer
4. **Prints one line** of coloured segments

If a segment is missing, run
`CCC_STATUSLINE_DEBUG=1 node ~/.claude-profiles/statusline.js < /dev/null` to see why.

## Shared Data

The installer creates symlinks so all accounts share:

| Item | Purpose |
|------|---------|
| `projects/` | Project-specific settings and memory |
| `todos/` | Todo lists |
| `statsig/`, `.statsig/` | Analytics/feature flags |

**Not shared** (per-account):
- Credentials — each account has its own login (Keychain entry on macOS, `.credentials.json` elsewhere)
- `.claude.json` — per-account identity and state
- `settings.json` — each account has its own settings (needed for individual statusline config)
- `history.jsonl`, `sessions/`, `shell-snapshots/` — per-account session bookkeeping

Because `projects/` is shared, `/resume` in one account lists sessions started under any other account, and the memory directory is common to all of them. `ccc` enforces this on every launch path, so a profile created by logging in for the first time gets the link too. An existing real `projects` directory is never replaced.

## Project Structure

```
claude-code-companion/
├── README.md
├── LICENSE
├── .gitignore
├── install.sh                  # Installer for macOS/Linux/Git Bash
├── install.bat                 # Installer for Windows CMD
├── bin/
│   ├── ccc                     # Bash launcher script
│   └── ccc.bat                 # Windows CMD launcher script
├── src/
│   ├── profiles.cjs            # Shared profile/config logic (also a small CLI)
│   ├── picker.mjs              # Interactive account picker UI
│   ├── usage.cjs               # Live usage, asked of Claude Code
│   ├── chatgpt.cjs             # Sign in with ChatGPT, and the GPT model list
│   ├── router.cjs              # Local router: Claude requests to Anthropic, GPT ones to OpenAI
│   ├── translate.cjs           # Anthropic Messages API <-> OpenAI Responses API
│   ├── answer-copy.py          # /swap: answers Claude Code's copy-to-this-account questions
│   └── statusline.js           # Statusline (account, model, branch, directory, context)
├── mod/
│   ├── .claude-plugin/         # marketplace.json: ccc's own plugin marketplace
│   └── ccc-swap/               # /swap inside Claude Code: the plugin (a Claude Code mod)
├── test/                       # Test suite (node --test, no dependencies)
├── .github/workflows/ci.yml    # Cross-platform CI
└── config.example.json         # Example account configuration
```

## Uninstall

```bash
ccc gpt logout               # if you signed in with ChatGPT: revokes ccc's access
rm ~/.local/bin/ccc          # or wherever you installed it
rm ~/.local/bin/ccc.bat      # Windows only
rm -rf ~/.claude-profiles    # Removes all profiles and config
```

Remove the statusline by deleting the `statusLine` key from `~/.claude/settings.json`
**before** you delete `~/.claude-profiles`, or Claude Code will keep trying to run a
script that is no longer there.

On macOS, deleting `~/.claude-profiles` does **not** remove the accounts' logins:
those live in the login Keychain. Delete the `Claude Code-credentials-*` entries in
Keychain Access if you want them gone.

## Development

The test suite uses Node's built-in runner and has no dependencies:

```bash
npm test          # or: node --test
```

It runs the real `install.sh`, `bin/ccc`, `install.bat` and `bin/ccc.bat` against a
throwaway `HOME` with a stub `claude` on `PATH` that records `CLAUDE_CONFIG_DIR` and
its arguments instead of launching anything. **No test touches the macOS Keychain, a
real Claude account, or your actual `~/.claude`** — a profile with no credentials is
exactly the state every test starts from. The stub `claude` answers usage requests with canned figures too, so no test ever starts the real Claude Code. The GPT tests play OpenAI with stand-ins on `127.0.0.1` — the sign-in, signed ID tokens, rotating refresh tokens, the Responses stream — so none of them reaches OpenAI either.

The Windows CMD suite (`test/windows.test.mjs`) skips on other platforms.

[CI](.github/workflows/ci.yml) runs on Ubuntu, macOS and Windows against Node 18, 22
and 24, plus a `shellcheck` and line-ending gate and a Git Bash installer job. Note
that a GitHub Windows runner is an administrator with UAC disabled, so a green
Windows job does not prove the tool degrades gracefully for a standard user with
Developer Mode off.

If you change anything the shell or batch scripts rely on, put the logic in
`src/profiles.cjs` rather than a `node -e` snippet. Paths and names reach it as
argv entries or environment values, so a home directory containing a space or a
quote cannot change what runs — and the logic stays testable.

## License

MIT
