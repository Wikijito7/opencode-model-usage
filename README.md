# Model Usage

OpenCode plugin that tracks and visualises model usage, token consumption, and costs across sessions.

## OpenCode v2 (2.0.27+) — supported path

The supported v2 floor is **OpenCode 2.0.27** (`@opencode/plugin`). Live checks here use 2.3.2; API compatibility was reviewed against 2.0.27. v1 remains in transition until February 2027.
Both generations share **one normal-root layout**:

| Concern | v2 (2.0.27+, supported) | v1 (deprecated) |
|---|---|---|
| Server entry | `model-usage-server.ts` — **shared combined default** `{ id, server, setup }`; v2 reads `id` + `setup` | same file — v1 reads `server` |
| TUI entry | `model-usage/tui.tsx` — `Plugin.define({ id, setup })`, `createV2Host` (the `model-usage/` directory's only entry) | `model-usage.tsx` — `TuiPlugin` + `createV1Host` |
| Dialogs | `model-usage/v2/{usage,analyze,sidebar}.tsx` | `model-usage/{usage,analyze,sidebar}.tsx` |
| Host adapter | `createV2Host` (`wlib/src/host/v2`) | `createV1Host` (`wlib/src/host/v1`) |

**Never mix the two host APIs in one adapter.** v2 modules import only the v2
adapter and v2 APIs; v1 modules import only the v1 adapter and the raw
`TuiPluginApi`.

### Installation

Use the [deploy skill](.agents/skills/deploy/SKILL.md) for the plugin file layout,
v1 and v2 registration, sync exclusions, and optional isolated data root. Both
versions can use the normal config root; a separate home is only needed if you
want separate user data and requires its own plugin copy.

### Runtime data

Model Usage writes its runtime state outside the plugin install. The default
cache root is `~/.cache/opencode/model-usage/`; an absolute `XDG_CACHE_HOME`
replaces `~/.cache`.

| File under the cache root | Purpose |
|---|---|
| `usage.db` | v2 per-message usage ledger and saved history views |
| `snapshots.db` | Captured system prompts and tool definitions for Analyze |
| `.usage-cache.json` | v1 history cache, also used as a v2 preview before indexing finishes |
| `logs/` | Opt-in debug logs; each logger keeps a current and previous file, each capped at 2 MiB |

Alternate host databases put the three data files under `profiles/<id>/` in the
cache root. The default profile can import legacy cache and snapshot files
without deleting the originals. The deploy does not move or copy runtime data.

### Data sources

OpenCode's SQLite database is read-only to the plugin. Historical lookups honor
`XDG_DATA_HOME` and `OPENCODE_DB`; set `OPENCODE_DB` explicitly if a custom host
build uses a database filename the plugin cannot infer.

- **v2:** A background worker merges stored v1 and v2 usage by message ID,
  preferring v2 when both contain the same message. The ledger supplies history,
  sidebar cost attribution, and Analyze's conversation-wide Models tab. The
  sidebar can show native session totals while attribution catches up. A
  separate worker reads the full stored transcript for Analyze's current-session
  Context tab.
- **v1:** `/usage` keeps its legacy read-only queries and accounting. On a hybrid
  database those queries choose one source per table family, so they do not merge
  partially migrated history the way the v2 ledger does.

## Features

### Server (`model-usage-server.ts` — shared v1/v2; `model-usage/server-setup.ts` — v2 setup)
The flat root `model-usage-server.ts` default-exports `{ id, server, setup }`: OpenCode v1 reads `server`, OpenCode 2.0.27 reads `id` + `setup` and ignores `server`. The v2 setup lives in the non-entrypoint `model-usage/server-setup.ts` (plain `setup` export, no default), so the `model-usage/` directory exposes only its `tui.tsx` entry and v2 never loads a second server.

The v2 server's `session.hook("context")` captures the assembled system parts and effective tool definitions for primary requests. Title generation uses a separate hook and is also skipped defensively. `/analyze` reads the captured text and per-fragment estimates from `snapshots.db`; the persona-injector sidecar can still supply the final system override. Identical snapshot content is stored once, and sessions unused for 30 days are eligible for pruning.

The v1 server (`ModelUsageServerPlugin`, the same file's `server` property) uses the v1 `experimental.chat.system.transform` + `tool.definition` hooks.

### Sidebar
Recorded conversation cost in v2, with a price-weighted split for the input and output lines, plus provider-specific quota:
- **GitHub Copilot** — premium request counting + monthly quota from GitHub API
- **opencode-go** — rolling (5h), weekly, and monthly quota from the OpenCode Go usage API (`GET https://opencode.ai/zen/go/v1/usage`). Requires a Bearer API key; cookie-only users are prompted to sign in again

When the active provider exposes a monthly quota, the sidebar also projects month-end usage: `X% projected by <month end>` once at least 3 days of the month have elapsed (before that, `calculating projection...`).

> **Known upstream limitation (OpenCode v2, OpenCode Go):** v2 stores the cost the
> provider reports and treats a reported zero as authoritative
> (`packages/core/src/session/usage.ts`), so Go subscription requests are recorded
> as `cost: 0` even though they consume real credit. The sidebar and
> `/model-usage` display that stored value as **reported $0**, not as evidence that the
> request used no quota. v1 still uses its existing cost accounting.

### `/model-usage` command (`Ctrl+Shift+U`)
> **OpenCode 2.3.2 and later** ship a native `/usage` command (`usage.show`) for OpenCode Console
> limits. The v2 plugin uses `/model-usage` on all supported versions. The
> `Ctrl+Shift+U` shortcut is unchanged, and **v1 keeps `/usage`**.

Per-model token and cost breakdown for any month, week, or day. In v2 the background usage ledger merges v1 and v2 message history by ID. The dialog paints from its saved views when available, keeps the displayed period visible during navigation, and refreshes off the TUI thread. It precomputes the last 12 closed monthly views where history exists, and only waits for indexing when it has no complete snapshot or legacy period to show. Progress bars show each model's share of the period; `o` cycles the sort between tokens, cost, and price. Counts and the Sessions view cover the selected period, not the lifetime of those conversations.

In v2, the sidebar, historical usage, and Analyze model usage share one token basis: **non-cached input + cache writes + visible output + reasoning**. Cache reads are listed separately. The date-range view sums the cost recorded on messages, while the sidebar shows the full cost recorded for the conversation, including activity that OpenCode may not attach to messages.

| Key | Action |
|---|---|
| `←` / `→` | Navigate periods |
| `t` | Jump back to current period |
| `m` | Toggle mode (month ↔ week ↔ day) |
| `o` | Cycle sort (tokens → cost → price) |
| `g` | Toggle trend series (last 12 months/weeks or 30 days, with peak weekday) |
| `e` | Export — format → destination (Clipboard / File); Markdown / CSV / JSON / plain text |
| `r` | Reload current data |
| `↑` / `↓` | Scroll |
| `PgUp` / `PgDn` | Page scroll |
| `h` | Toggle help |
| `esc` | Close |

### `/analyze` command (`Ctrl+Shift+A`)
Per-session context breakdown for the open session. In v2 a worker reads the full stored transcript, not just the messages already loaded in the TUI. Recently viewed results paint from memory while they refresh. Text, media, and compaction summaries are estimates; hidden reasoning uses stored telemetry when available.

**Tabbed layout** — `←` / `→` to switch tabs (arrow-only; `h` opens help):
- **Context** — estimated tokens by category in the analyzed messages, not a measured usage total
- **Per-Tool** — tool-level token breakdown (output + call arguments) grouped by tool name
- **System** — per-fragment system token breakdown (agent prompt, instructions, environment, skills, MCP, refs, plugin-injected persona…). Fragments are split from the assembled prompt via `Instructions from:` markers, XML section tags, and plugin injection boundaries. Tab only appears when ≥2 fragments exist
- **Tool Defs** — per-tool definition token breakdown from server-captured fragments, with telemetry/residual-based estimates where applicable (per-session attribution can be approximate under concurrent/subagent calls). Tab only appears when ≥2 tool defs exist
- **Models** — measured per-model token and cost breakdown with message counts. In v2, the sidebar and `/model-usage` ledger also powers conversation-wide model breakdowns. Before the ledger is ready, Analyze labels the available results as current-session usage. Analyze exports use the same v2 model totals: input includes cache writes, output includes reasoning, and cache reads are separate. Cache writes and reasoning are breakdowns, not additional tokens to add to the total.
- **Extra Info** — Top Contributors, usage cost with its scope, Compaction events, Model switches, Hotspot messages (expandable via digit keys 1-5 or mouse click)

**System token sources:**
1. **Server snapshot / sidecar** — primary raw system text from `snapshots.db` (persona-injector sidecar override wins when present)
2. **Telemetry** — fallback reconstituted from API telemetry when the server snapshot is unavailable
3. No data — SYSTEM omitted

**Additional controls:**

| Key | Action |
|---|---|
| `v` on System / Tool Defs | Toggle raw text visor (up to 50k chars) |
| `c` on System / Tool Defs | Copy the raw text to clipboard (while the visor is open) |
| `r` | Reload / recalculate |
| `↑` / `↓` | Scroll |
| `PgUp` / `PgDn` | Page scroll |
| `e` | Export — format → destination (Clipboard / File); Markdown / JSON / plain text — no CSV |
| `h` | Toggle help |
| `esc` | Close |
| `1`-`5` on Extra Info | Expand hotspot messages |

All exports choose a **format** then a **destination** (`Clipboard` / `File`): `enter` on a format shows the destination list. Choosing `Clipboard` copies the export and closes the popup with the `copied!` flash **only when `writeClipboard` succeeds**; if the clipboard write fails the popup stays open on the destination step with no flash and no result popup. Choosing `File` writes the file and opens a result popup reporting the outcome — on success it shows the saved path with `← →` focusing `Close`/`Open` (`enter` activates the focused chip, `o` opens the folder), and on a file-write error only `Close` remains (`enter`/`esc` close, other keys do nothing). Exports include the full raw system prompt and raw tool-definition text, preserved in full (not truncated). Background auto-poll every 60s keeps the dialog in sync.

## Requirements

No single credential is required, and the plugin can run without any of them
(the affected quota simply shows unavailable). What each feature needs:

- **GitHub Copilot quota** uses `GITHUB_TOKEN`.
- **opencode-go quota** uses the first available credential, in priority order —
  any one of these is sufficient:
  - `OPENCODE_GO_API_KEY` — Console API key, sent as `Authorization: Bearer` to the usage API (preferred)
  - `~/.local/share/opencode/auth.json` — `opencode-go` entry
    with `type: "api"` (used when the env var is unset). The path is
    `homedir()`-relative: without isolation both generations read the normal
    `~/.local/share/opencode/auth.json`; under the **optional** v2 sandbox
    (`HOME="$V2_HOME"`) it is the separate `$V2_HOME/.local/share/opencode/auth.json`.
    The sandbox does not inherit credentials, so authenticate it separately or
    set `OPENCODE_GO_API_KEY`.
  - Legacy browser cookies are no longer used for quota requests. Run
    `opencode auth login` or set `OPENCODE_GO_API_KEY` to restore the Go quota display.

## Trends follow/lock

The `/usage` trends chart **follows** the live clock by default: the trailing
window always ends at the current instant. Set
`OPENCODE_MODEL_USAGE_TRENDS_MODE=lock` to anchor the window to the selected
month/week/day instead, so navigating to an older period rewinds the whole
series. Press `l` inside the dialog to toggle the mode at runtime.

## Debug

Set `OPENCODE_COPILOT_DEBUG=true` to enable plugin debug logs in `$XDG_CACHE_HOME/opencode/model-usage/logs/`, or `~/.cache/opencode/model-usage/logs/` by default. Set `OPENCODE_WLIB_DEBUG=true` to enable logging from the shared `wlib` helpers.

## Structure

```
model-usage/                          # shared plugin directory (deploy → $HOME/.config/opencode/plugins/model-usage/; see .agents/skills/deploy)
├── tui.tsx                           # v2 TUI entry (Plugin.define + createV2Host + slots/commands)
├── server-setup.ts                   # v2 server setup helper (plain `setup` export; imported by the root server file)
├── v2/                               # v2 TUI implementation
│   ├── ledger-sidebar.tsx            # Sidebar's reactive ledger/host input
│   ├── sidebar.tsx                   # Sidebar rendering and quota UI
│   ├── usage.tsx                     # Cache-first /model-usage dialog
│   ├── analyze.tsx                   # Full-session /analyze dialog
│   ├── commands.ts                   # v2 command ids/slashes (pure; avoids native collisions)
│   ├── quota-store.ts                # Shared quota refresh state
│   ├── usage-ledger*.ts              # Per-message ledger and background transport
│   ├── ledger-history.ts             # Period, trends and Sessions queries
│   ├── usage-view-cache.ts           # Bounded saved period views
│   ├── host-usage.ts                 # Read-only v1/v2 telemetry adapters
│   └── session-analysis*.ts         # Read-only transcript analysis and worker transport
│
├── analyze-domain.ts                 # Per-session message analysis (pure)
├── analyze.tsx                       # DEPRECATED v1 /analyze dialog
├── cache.ts                          # Legacy period cache (v1 and v2 preview migration)
├── db.ts                             # Read-only host SQLite queries
├── quota.ts                          # Copilot + opencode-go quota
├── sidebar.tsx                       # DEPRECATED v1 sidebar widget
├── types.ts                          # Type definitions
├── usage-domain.ts                   # Usage data domain logic (pure)
├── usage.tsx                         # DEPRECATED v1 /usage dialog
├── version.ts                        # Plugin name + version
├── helpers/                          # Pure utility modules
│   ├── compaction.ts                 # Compaction delta estimation
│   ├── cost.ts                       # Cost splitting / cache-hit rate
│   ├── dates.ts                      # Date utilities
│   ├── debug.ts                      # Debug logging
│   ├── export/                       # Export serializers
│   │   ├── usage.ts                  # /usage export (Markdown/CSV/JSON/text)
│   │   └── analyze.ts                # /analyze export (Markdown/JSON/text)
│   ├── format.ts                     # Token formatting
│   ├── fragments.ts                  # System prompt fragment splitting
│   ├── hotspots.ts                   # Unusually large message detection
│   ├── model-tab.ts                  # Model comparison tab
│   ├── model.ts                      # Model definitions
│   ├── models.ts                     # Per-model usage breakdown
│   ├── projection.ts                 # Month-end cost projection
│   ├── snapshot-store.ts             # Deduplicated captured prompt/tool snapshots
│   ├── usage-accounting.ts           # Shared v2 display formula
│   └── tokens.ts                     # Token estimation (char/4)
└── wlib/                             # Shared helper submodule (git submodule)
    └── src/
        ├── core/                     # Pure + host-agnostic helpers (system, clipboard, scroll, keys, theme, log, reload, command, dialog-fit, file, open-folder, export, export-state, help)
        ├── ui/                       # SolidJS/TUI components (dialog, copied-flash, export-controller, export-overlay, export-result-overlay, help-overlay)
        └── host/                     # Host adapters: types.ts, v1.ts (deprecated), v2.ts (production)

model-usage.tsx                       # v1 TUI entry point (registered via tui.json)
model-usage-server.ts                 # shared v1/v2 server entry point (default { id, server, setup })
tests/                                # Unit tests (tests/model-usage/*.test.ts)
```

See `docs/opencode-v1-to-v2-migration.md` for the full migration record and
`.agents/skills/plugin-development` for entrypoint/hook rules.
