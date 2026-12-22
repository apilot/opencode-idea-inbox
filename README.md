# opencode-idea-inbox

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)
[![opencode](https://img.shields.io/badge/opencode-v2%20%E2%89%A52.4.5-blue)](https://opencode.ai)
[![npm](https://img.shields.io/npm/v/opencode-idea-inbox)](https://www.npmjs.com/package/opencode-idea-inbox)

**English** | [Русский](./README.ru.md)

You're twenty minutes deep in a refactor when a completely unrelated thought
shows up: *"...I should really try caching provider responses."*

Traditionally there are three outcomes: you type it into the chat and derail
the agent, you switch to a notes app and lose your terminal focus, or you're
sure you'll remember it later (you won't).

This plugin is a fourth option. Press `<leader>z`, type the thought, hit
Enter — it's parked in a backlog that lives in your opencode sidebar, and you
never left the task you were on. When you have a free moment, press
`<leader>i`, pick an idea, and it gets dispatched to an agent while you watch
its status tick over:

```text
○ parked  →  ◐ running  →  ● done  →  ✓ documented
```

The sidebar mid-session looks like this:

<img src="https://raw.githubusercontent.com/apilot/opencode-idea-inbox/master/assets/demo.png" alt="opencode session with the Idea Inbox sidebar showing parked ideas with live statuses" width="640">

<details>
<summary>▶ Watch the full loop — capture an idea, dispatch it, watch it finish (GIF, ~10 s)</summary>

<img src="https://raw.githubusercontent.com/apilot/opencode-idea-inbox/master/assets/demo.gif" alt="GIF: pressing leader+z to capture stray thoughts into the sidebar, dispatching one with leader+i, and watching its status move to done" width="640">

</details>

## Which version do I need?

There are two lines of this package, one per major version of opencode:

| Your opencode              | Install                            | Where it lives |
| -------------------------- | ---------------------------------- | -------------- |
| **v2** (≥ 2.4.5)          | `opencode-idea-inbox` (`latest`)   | branch [`master`](https://github.com/apilot/opencode-idea-inbox/tree/master) (default) |
| **v1**                    | `opencode-idea-inbox@legacy-v1` (currently 0.3.5) | branch [`legacy-v1`](https://github.com/apilot/opencode-idea-inbox/tree/legacy-v1) |

Not sure what you're running? Check `opencode --version`.

Supported versions for the current v2 release:

| Component | Version |
| --------- | ------- |
| opencode host | ≥ 2.4.5 |
| `@opencode/plugin` (SDK) | 2.6.6 |
| `@opencode/theme` | 2.6.6 |
| OpenTUI (`@opentui/core`, `@opentui/solid`) | 0.9.18 |

> **The #1 "it doesn't load" cause:** opencode **v2** reads the `plugins` key
> (plural) and silently ignores the v1 `plugin` key. If nothing shows up after
> install, look at that key first.

## Installation

Add one line to your `opencode.json` / `opencode.jsonc` — global
(`~/.config/opencode/opencode.json`) or per-project:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-idea-inbox@latest"]
}
```

That's the whole setup. The package exports both halves — the server part
(tools, slash commands, session events) and the TUI part (palette commands,
sidebar) — and opencode v2 loads them together. There is no `tui.json` to
create; that file only existed in v1, and the `/idea`, `/ideas` commands are
registered by the plugin itself, so there's nothing to copy around either.

**Upgrading from 0.6.x:** if you copied the old `idea.md` / `ideas.md` into
`~/.config/opencode/command/`, delete them — they take precedence over the
plugin's own `/idea` and `/ideas` commands.

For opencode **v1**, the same key in the v1 format:

```jsonc
{ "plugin": ["opencode-idea-inbox@legacy-v1"] }
```

Restart opencode after install — the config is not hot-reloaded — and verify
with `opencode plugin list`. If the sidebar panel isn't visible yet, toggle it
once with your sidebar keybind; the plugin never force-opens it.

On **opencode ≥ 2.4**, the `@latest` spec keeps itself current: opencode checks
for a newer matching version on startup and every 24 hours, installs it and
reloads the plugin without a restart.

Since **0.7.0** the plugin requires **opencode ≥ 2.4.5**. On a 2.4.0–2.4.4 host
pin the package by hand — the last release that fits is `0.6.8`:

```jsonc
{ "plugins": ["opencode-idea-inbox@0.6.8"] }
```

<details>
<summary>Installing from a local clone (development)</summary>

```bash
git clone https://github.com/apilot/opencode-idea-inbox.git ~/opencode-idea-inbox
```

Point `plugins` at the directory:

```jsonc
{ "plugins": ["file:///home/YOU/opencode-idea-inbox"] }
```

Relative paths work too (`"./plugins/idea-inbox"`); the root-level `server.ts`
/ `tui.ts` re-exports make local-directory loading work on v2.

</details>

## Your first five minutes

1. Type `/idea try caching provider responses` — the thought is parked
   instantly (a direct write, no model round-trip) and appears in the sidebar
2. Press `<leader>i` — a picker opens with your pending ideas on top. Titles
   are cut at 60 characters, so press `<space>` on an idea to read its full
   text in a preview; `space` or `esc` brings you back
3. Hit `Enter` on one — a delegation mission lands in the current session and
   execution starts immediately; the plugin turns the idea `◐`
4. When the work is done, review the result and run `/ideas done` — the plugin
   marks the idea `●` with no model call. An interactive session is never
   closed on its own: the acceptance is yours
5. Run `/ideas documented <id>` once you've written the results down, and the
   row leaves the panel for the archive

## Everyday use

### Keyboard

| Action | Binding |
| ------ | ------- |
| Open the backlog picker | `<leader>i` (command `idea-inbox.open`) |
| Quick capture dialog (no model involved) | `<leader>z` (command `idea-inbox.capture`) |
| Remove ideas — multi-select: ☑ mark, delete in one go | `idea-inbox.remove`; in the `<leader>i` picker — deletion items at the bottom of the list |
| Preview an idea — full text in a wide window | `<space>` in the `<leader>i` picker and in *Delete ideas…*; scroll with the mouse wheel, `↑`/`↓`, `PgUp`/`PgDn`, `Home`/`End`; `space` / `esc` — back to the picker on the same idea |
| Show/hide the sidebar | your opencode sidebar toggle |

Picker titles are cut at 60 characters; the preview shows the whole text, even
when it takes several screens. In the deletion mode it also keeps your ☑ marks.

All commands have stable ids (`idea-inbox.open`, `idea-inbox.capture`,
`idea-inbox.remove`, `idea-inbox.take.<id>`) — rebind them via `keybinds` in
your `cli.json` if the defaults clash. The `idea-inbox.clear` command
("Clear the visible list") is gone — its function became the "Clear all"
item of the removal menu; move your rebind to `idea-inbox.remove` if you had
one.

Since 0.9.0, backlog actions (`<leader>i`, `<leader>z`, removal) wait for the
project root: until the host resolves it, they show a toast — `project root
is not resolved yet — try again in a moment` — and touch nothing.

### Slash commands

| Command | Effect |
| ------- | ------ |
| `/idea <text>` | Park an idea (direct write, no model round-trip; with no text, the agent asks you what to write down) |
| `/ideas` | Show the active backlog table — this form goes through the model, which calls `idea_list` |
| `/ideas run <id>` | Take a `pending` idea into the current session: the plugin sets `◐` and sends the mission. Accept the work later with `/ideas done` |
| `/ideas start <id>` | Same as the `idea_start` tool: a background session (agent `build`) runs the idea. `◐` is set at once, `●` comes when that session finishes its turn and its subagents are done |
| `/ideas done [id]` | Accept the work — sets `●` directly. Without `<id>`: the only `◐` idea of the current session; if there is none or several, the command refuses and asks for an id — it never guesses |
| `/ideas documented <id>` | Archive — sets `✓` directly; the row leaves the panel |

The `run`, `start`, `done` and `documented` forms are handled by plugin code:
the status is written immediately, without a model round-trip. An unknown or
incomplete form (say, `/ideas foo`) gets a short hint from the agent.

### What the agent sees

The plugin registers four tools your agents can call:

| Tool | Purpose |
| ---- | ------- |
| `idea_add` | Add an idea from conversation context |
| `idea_list` | List active (or filtered) ideas |
| `idea_update` | Edit an idea's text. Text-only since 0.7.0: the `status` parameter is removed |
| `idea_start` | Spawn a background session with a mission prompt and mark the idea `◐` |

Agents no longer do bookkeeping: mission prompts don't ask the model to change
statuses — `in_progress` and `done` are set by the plugin (see the lifecycle
below). A call to `idea_update` with a `status` argument is rejected — the tool
answers with an error and leaves the idea untouched — so drop it from your own
prompts and skills.

Since 0.8.0 the plugin validates tool arguments on top of the host. The host
itself rejects wrong types, missing required keys and values outside an enum,
but lets unknown keys through even when the schema says
`additionalProperties: false` — so the plugin's own guard rejects those with a
clear error, and a malformed call never reaches the store.

Since 0.10.0 `idea_list` takes an optional `limit` (integer ≥ 1, default 100):
when the backlog is longer, the tool shows the first `limit` rows and ends with
a footer naming both counts (`Показано N из M`), instead of letting the host
cut the table in the middle.

Since 0.10.0 `idea_start` honours the abort signal of the calling step
(opencode 2.6.0+): if the step is already cancelled, the tool answers that the
launch was cancelled and leaves the idea untouched. Reading the signal opts the
tool into the host's cooperative stop: a stop in the middle of a launch lets
the tool finish, and its result (the session may already be spawned) is still
reported; the pre-check cancels only a launch that has not started yet. On
hosts older than 2.6.0 the context carries no signal and the tool works as
before.

### Status lifecycle

Statuses are set by the plugin — its commands, pickers and session events — never by the agent:

| Status | Glyph | Meaning | Who sets it |
| ------ | ----- | ------- | ----------- |
| `pending` | `○` | Parked, waiting for dispatch | You — capture (`/idea <text>`, `<leader>z`, `idea_add`). The plugin — on a rollback: the mission could not be sent, the session running the idea was deleted, or the turn of a background mission failed or was interrupted. Only `in_progress` ideas go back this way — `done` and `documented` are left as they are |
| `in_progress` | `◐` | Taken to work: running in the current or a background session | The plugin, the moment an idea is taken — the `<leader>i` picker, palette entry `idea-inbox.take.<id>`, `/ideas run <id>`, `/ideas start <id>`, tool `idea_start` |
| `done` | `●` | Work accepted as complete | You — `/ideas done`. Or automatically, for background missions only (`/ideas start`, `idea_start`): when their session finishes a turn and none of its subagents are still running |
| `documented` | `✓` | Results written down → hidden from the panel, kept in the DB | You — `/ideas documented <id>` |

- Interactive sessions (the `<leader>i` picker, `/ideas run`) are **not** closed automatically — accept them with an explicit `/ideas done`. A failed or interrupted turn changes nothing there either.
- A background mission closes when its session finishes a turn and none of its subagents are still running: the turn's success is reported while they work, so the idea stays `◐` until the final turn.
- A failed or interrupted turn of a background mission returns the idea to `○` — it is back in the queue. An interruption with the reason `superseded` (the turn was replaced by a new one in the same session) is not an outcome: the idea stays `◐`.
- Background missions are tracked in memory: after an opencode restart, a still-running idea is closed with `/ideas done <id>` — its session is not the one you are in, so `/ideas done` without an id won't find it.

## FAQ

**Where is my data stored?**
In `<worktree>/.opencode/idea-inbox/` — a plain SQLite database `ideas.db`
(WAL mode) plus `diag.log`, the plugin's diagnostic log. `<worktree>` is the
project root as opencode resolves it (a git worktree, an hg repository, or the
directory itself outside a repository), so an agent working in a subdirectory
writes to the same store. Both files live one per project and survive
restarts. Add `.opencode/idea-inbox/` to your project's `.gitignore`.

**I ran `/idea <text>` or `/ideas done <id>` and the chat stayed silent. Did it work?**
Yes — the direct forms (`/idea <text>`, `/ideas start <id>`, `/ideas done`,
`/ideas documented <id>`) write straight to the backlog without a model
round-trip, so there's no reply in the chat. Check the glyph in the sidebar
(it refreshes every ~2 seconds) or run `/ideas`.

**The sidebar is empty even though I have ideas.**
The panel refreshes every ~2 seconds and distinguishes its states: until the
host reports the project root it shows `waiting for the project root…`
(briefly on a project switch too); when the store cannot be read —
`list unavailable — retrying`; only otherwise is the backlog genuinely
empty. If the panel itself is not visible, toggle it once with your sidebar
keybind — it never force-opens itself.

**Something is off — where can I look for clues?**
Both parts of the plugin, server and TUI, append what they do to
`<worktree>/.opencode/idea-inbox/diag.log` (registrations, refresh ticks,
errors; rotated at ~128 KB). The file is safe to delete at any time.

**Can I rebind `<leader>i` / `<leader>z`?**
Yes — see the command ids above and the `keybinds` section of your `cli.json`.

**Why does the picker only show pending ideas?**
By design: `done` and `documented` rows are history. `/ideas done` /
`/ideas documented <id>` manage them.

**Is it safe to hand idea text to agents?**
Idea text is always wrapped in `<<< >>>` data guards in mission prompts, so a
note that happens to contain instructions can't hijack the delegation.

## How it works

```mermaid
flowchart LR
    U[User] -- "/idea text" --> CMD[Plugin command]
    CMD -- "direct write: pending" --> DB[(ideas.db SQLite)]
    U -- "leader+i" --> PICK[Plugin picker]
    U -- "/ideas run · /ideas start" --> CMD
    PICK -- "mission prompt" --> AG[Agent]
    CMD -- "mission prompt" --> AG
    PICK -- "sets in_progress" --> DB
    CMD -- "sets in_progress" --> DB
    AG -- "idea_add · idea_update (text only)" --> DB
    U -- "/ideas done · /ideas documented" --> CMD
    CMD -- "sets done · documented" --> DB
    EV[Session events] -- "background mission finished → done · session deleted, mission turn failed or interrupted → its in_progress ideas to pending" --> DB
    DB --> SB[Sidebar Idea Inbox]
```

The server half (`Plugin.define({ id: "idea-inbox" })`, exported from the
package root) registers the tools and the `/idea` + `/ideas` commands, and
listens to session events: `session.execution.succeeded` closes the ideas of
background missions (unless their subagents are still running),
`session.deleted` returns the `in_progress` ideas of the deleted session to
`pending`, and `session.execution.interrupted` / `session.execution.failed`
return the ideas of background missions to `pending` (`done` and `documented`
rows are left untouched). The TUI half (exported at `./tui`) renders the sidebar
slot and the reactive palette layer; both state stores come from the
host-owned solid runtime, so the panel updates live.

## Development

```bash
bun install
bun run typecheck   # tsc --noEmit (src + tests)
bun test            # full suite: store, tools, server, commands, TUI, live render
```

Source layout: `src/store.ts` (SQLite core), `src/root.ts` (worktree
resolver shared by server and TUI), `src/diag.ts` (the plugin's diagnostic
log, written by server and TUI), `src/server/` (tools, slash commands,
session events), `src/tui/` (palette commands, sidebar slot).

Issues and PRs are welcome at
<https://github.com/apilot/opencode-idea-inbox>.

## Support

If idea-inbox is useful to you, give it a ⭐. Once the repo reaches **25+
stars**, it qualifies for the curated
[awesome-opencode](https://github.com/awesome-opencode/awesome-opencode)
list — a PR adding it there gets accepted, making it part of the opencode
ecosystem.

## License

[MIT](./LICENSE)
