# Community proposal draft

Post this to <https://github.com/awesome-opencode/awesome-opencode/discussions>
(category: plugin proposals / showcase) before or alongside the YAML PR.

---

**Title:** Plugin proposal: opencode-idea-inbox — a persistent idea backlog with native TUI dispatch

**Body:**

## The problem

During a long session you constantly get stray thoughts — "it would be nice to also add caching here", "the tests for that module need a rerun" — but acting on them immediately breaks your focus, and writing them into a file means they are never seen again. Native todos are agent-managed and per-session; there is no user-owned backlog that lives in the TUI, survives restarts, and can be dispatched when you are ready.

## What it does

`opencode-idea-inbox` adds a capture → park → dispatch loop to the TUI:

- **Capture** — `/idea <text>` or `<leader>z`: the thought is parked instantly, and you stay in your current task
- **Park** — ideas live in a per-worktree SQLite backlog that survives restarts, shown in the `Idea Inbox` sidebar slot with live statuses (`○ pending`, `◐ in_progress`, `● done`, `✓ documented`)
- **Dispatch** — `<leader>i` opens the picker with pending ideas on top; `<space>` previews an idea's full text, `Enter` injects a delegation mission into the current session and execution starts immediately. `/ideas start <id>` runs an idea in a background session instead

Statuses are set by the plugin — its commands, the picker and session events — never by the agent. Marking work done (`/ideas done`) or switching a status is a direct write: no model round-trip, no tokens spent. The idea turns `◐` the moment it is dispatched, a background mission is closed by its session's events (`●` on a successful turn, back to `○` when the turn fails or is interrupted), and an interactive mission is accepted by you with `/ideas done`. The `idea_update` tool edits text only: the `status` parameter was removed in 0.7.0, and a call that passes it is rejected with an error.

Agents can still help with the backlog through the `idea_add` / `idea_list` / `idea_update` / `idea_start` tools. Since 0.8.0 the plugin validates tool arguments strictly: the host itself does not check tool input against the schema, so a malformed call gets a clear error and never reaches the store.

## Built on supported primitives

The plugin is built entirely on supported extension points: keymap command layers, the host dialog (`ctx.ui.dialog`), the `sidebar.content` slot, and `session.prompt` for prompt injection. No custom chrome, no hacks — and the UX still feels native: one hotkey, one Enter.

## Compatibility

- opencode v2 (≥ 2.4.5, verified end-to-end); no runtime dependencies beyond the host-provided SDK
- English and Russian READMEs; MIT license

Repository: <https://github.com/apilot/opencode-idea-inbox>

Happy to hear feedback on the UX and the status semantics — in particular whether `documented` (auto-hide from the panel, keep in DB history) matches how others would expect a backlog to behave.
