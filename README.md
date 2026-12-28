# opencode-loom

**Weave parallel coding threads from one Project Coordinator — natively inside OpenCode V2 and OpenCode Desktop (Rune).**

[![CI](https://github.com/rechedev9/opencode-loom/actions/workflows/ci.yml/badge.svg)](https://github.com/rechedev9/opencode-loom/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

`opencode-loom` brings the **Projects (Coordinator + Parallel Threads)** workflow directly into OpenCode V2 without forking OpenCode or running a second Electron app:

- **One Coordinator chat per project:** drop bugs, ideas, PR reviews, or multi-part tasks into a single conversation. Quick questions are answered inline; substantial work fans out into parallel worker threads.
- **Native OpenCode Desktop (Rune) UI:** each project is one row of OpenCode's own session list (pin it with **Fijar**, act on it with a right click), right-hand **`Hilos | Contexto | Programadas`** overview panel, 1-click embedded thread view with live streaming in the right-hand panel, checklist (`todos`), native **`Chat | Cambios`** diff viewer (`ui.diffView`), and clickable inline thread pills in Coordinator messages.
- **Global Mission Control:** a unified inbox across all projects showing the threads that need your attention, backed by `getWorkspaceOverview` and `project_workspace_overview` (also available in the TUI as **Loom: Mission Control** / `/loom-inbox`).
- **Concurrency queue & dependencies:** per-project `maxConcurrentThreads` queues extra threads until a slot frees up, and threads can wait on prerequisites with `dependsOn`. When threads share a directory (`isolate: false`), a file-collision guard detects overlapping edits before they clobber each other.
- **Snooze, reminders & rate-limit recovery:** defer a thread with `snoozeThread` / `project_snooze_thread` to get reminded later, and let the event loop back off and retry when a provider rate-limits (HTTP `429`).
- **PR Watcher & project templates:** watch linked PRs with their CI and merge status, and start new projects from reusable templates.
- **Security hardening (v0.7):** artifact save/read paths are confined to the project directory (blocking `..`, absolute and symlink escapes), tools enforce the caller's Coordinator/worker role, automatic wake-ups and retries are bounded by anti-loop guards, and `HANDOFF.md` exports redact tokens, API keys, and credential-like values.
- **Closed-loop orchestration (v0.7):** an optional per-project `verifyCommand` gate checks work before `ready_for_review`, failing PR checks trigger CI auto-fix nudges to the owning thread, `dependsOn` threads automatically receive a fan-in of their prerequisites' outcomes, stalled threads auto-escalate `fast → standard → heavy`, and shared-directory collisions come with guided resolution options.
- **Fast state & UI (v0.7):** `ProjectStore` serves reads from an O(1) in-memory cache invalidated on every mutation, Rune updates granular signals instead of re-rendering whole snapshots, and a compact thread-panel mode plus shortcuts (`Mod+Shift+P` panel, `Mod+Alt+W` next waiting thread, `Mod+Alt+F` search, `Mod+Alt+C` Chat/Cambios, `Mod+Alt+D` density) keep large projects snappy.
- **Formal verification & reliability (v0.8):** pure thread lifecycle FSM (`src/fsm.ts`), BFS model checker over thousands of reachable states (asserting no truncation), mutation testing enforced in CI (`pnpm run verify:formal`, `>= 90%` threshold across the targeted core modules), property-based testing (450 randomized ops + 2,000-thread benchmark), deterministic simulation testing, and an AST GUI contract gate. Run `pnpm test` for the current suite count and `pnpm run verify:formal` for the current mutation score.
- **Strict JSON RPC & resilient Rune bridge (v0.8):** recursive strict-JSON sanitization (`src/rpc-sanitize.ts`) prevents HTTP 500 `Expected JSON value` errors, `ProjectStore` adds an O(1) NTFS-backed cache with startup stale-thread reconciliation, and `gui/rpc-bridge.ts` handles revoked `server-rpc` permissions with transient reload retries and an **Abrir Ajustes** CTA.
- **Claude Desktop Projects visual parity (v0.8):** colored sidebar icons with a blue dot, collapsed single-line `Artefactos >`, `Sin actividad · N` group, purple merged PR badges, collapsed `Resuelto · N >` pinned at the bottom, and `resolved` threads excluded from Coordinator `<context>`.
- **Faster Hilos panel & project identity (v0.9):** filter threads (`Todos / Esperando / Trabajando / Con PR / Colisiones`) and sort them (`Recientes / Prioridad / Más antiguos`), hover-revealed quick actions (`revealOnHover`), per-project icon & color rendered across sidebar/header/home, actionable **pending form cards** (`pendingForms` + `replyForm`), a `home.main` projects grid on OpenCode Desktop's home screen, and a `ui.chart` token usage breakdown in Settings.
- **Incremental updates & coalesced writes (v0.9):** `rpc.projects.updated` now carries a sanitized incremental `thread` patch that the Rune GUI applies in place without refetching the project; `ProjectStore.mutateThreadSoft` updates the O(1) cache/index immediately while coalescing NTFS-friendly disk writes until `flush()` (a durable mutation flushes pending soft edits first, so nothing is lost); Coordinator report notifications are batched through `ThreadNotificationBatcher` within `notificationBatchWindowMs` (12000ms in production) while `waiting_on_you` and urgent errors bypass the batch immediately.
- **Session to project in one click:** the session menu includes **Convertir/Mover a proyecto** to adopt an existing session as a Coordinator or thread.
- **Terminal companion (`./tui`):** a lightweight OpenCode TUI plugin that adds **OpenCode Loom** commands to the command palette to browse projects and active threads, open Mission Control, export a handoff, clean up idle threads, create projects, and refresh PR status without leaving the terminal.
- **Local-first & multi-model:** runs on your machine with all your local MCP servers, git hooks, and skills. Route threads by tier (**`fast` / `standard` / `heavy`**, with `standard` defaulting to **`google-ai-plan/gemini-helium`**) or switch any thread's model on the fly, with real per-thread token & cost tracking.
- **Shared memory, context & artifacts:** durable `MEMORY.md` shared across Coordinator and threads, live local file/folder/URL context links, and thread deliverables surfaced in Overview with an embedded viewer (`readArtifactContent`). Export the whole project as `HANDOFF.md` with `exportProjectHandoff`.
- **Optional git worktree isolation:** work in the shared repo by default (`isolate: false`, saving RAM and letting agents see shared code) or isolate colliding edits into per-thread git worktrees (`isolate: true`).

---

## Install

### Option 1: Install from GitHub via OpenCode CLI

```sh
opencode plugin add github:rechedev9/opencode-loom
```

### Option 2: Add directly to `~/.config/opencode/opencode.json(c)`

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    "github:rechedev9/opencode-loom"
  ]
}
```

### Enable the Desktop GUI

In **OpenCode Desktop**, open **Settings → Extensions → Plugins**, approve **OpenCode Loom** (`server-rpc`, `server-write`), and reload if prompted.

### Notes

- `gh` is optional. PR and CI status need it installed and authenticated (`gh auth login`); on macOS it must also be on the `PATH` the OpenCode server inherits.
- State is local to each machine (`~/.config/opencode/opencode-projects-state.json`) and holds absolute paths, so it cannot be copied between Windows and macOS.
- To uninstall, run `opencode plugin remove github:rechedev9/opencode-loom`. The state file is kept until you delete it.

---

## Quick Start

1. Open **Inicio** → **+ Nuevo proyecto** (or press `Ctrl/Cmd+P` → **Proyectos: Nuevo proyecto**).
2. Name your project, point it at a local repository, and add standing instructions.
3. Open **⚙ Ajustes** to configure your model tiers (`fast`, `standard`, `heavy`) and inspect token/cost usage.
4. Talk to the Coordinator as your chief of staff — or launch threads manually (`+`), branch side thoughts with `/btw`, fork a thread with `/fork`, or ask the Coordinator to clean up idle threads.
5. Working from the terminal? Run the TUI and open the command palette → **OpenCode Loom** (see [TUI Companion](#tui-companion-tui)).

---

## Key Features

| Area | What it includes |
|---|---|
| **Coordinator & Threads** | `project_spawn_thread`, `project_send_to_thread`, `project_read_thread`, `project_report_status`, `project_resolve_thread`, `project_cleanup_threads`, `project_snooze_thread`, automatic `↩` wake-ups via `ctx.session.synthetic` |
| **Mission Control (v0.6)** | Unified cross-project inbox of threads needing attention (`getWorkspaceOverview`, `project_workspace_overview`), concurrency queue (`maxConcurrentThreads`), dependencies (`dependsOn`), shared-directory collision guard, and `429` rate-limit backoff |
| **Live Thread View (Rune)** | 3-zone layout (slim header + scrollable timeline & checklist + pinned composer), `Chat \| Cambios` native `ui.diffView`, inline `Aprobar / Denegar` permission cards, actionable pending form cards (`pendingForms` / `replyForm`), hover-revealed copy actions (`revealOnHover`), floating `#PR` pill, per-thread model picker |
| **Hilos Filtering, Sorting & Appearance (v0.9)** | Filter by `Todos / Esperando / Trabajando / Con PR / Colisiones`, sort by `Recientes / Prioridad / Más antiguos`, hover-revealed quick actions, per-project icon & color pickers persisted in projects, `home.main` projects card grid, and a `ui.chart` token usage bar chart in Project Settings |
| **Incremental RPC & Coalesced Store (v0.9)** | `rpc.projects.updated` emits a sanitized `thread` patch applied in place, `ProjectStore.mutateThreadSoft` + `flush()` coalesce high-frequency writes with immediate O(1) cache/index updates and durable-before-timer safety, and `ThreadNotificationBatcher` batches Coordinator reports (`notificationBatchWindowMs`, immediate bypass for `waiting_on_you`/urgent errors) |
| **Model Routing & Usage** | Per-project `fast` / `standard` / `heavy` model tiers (`standard` defaults to `google-ai-plan/gemini-helium`), automatic tier escalation on stuck/failed threads (v0.7), Coordinator vs thread default models, live token & USD usage breakdown (`getProjectUsage`) with a per-thread `ui.chart` and tier summary |
| **Security & Guardrails (v0.7–0.8)** | Project-confined artifact paths, role checks on tools, anti-loop bounds on automatic wake-ups/retries, secret redaction in `HANDOFF.md`, strict JSON RPC sanitization (`src/rpc-sanitize.ts`), and resilient `server-rpc` revocation recovery with **Abrir Ajustes** CTA |
| **Formal Verification (v0.8)** | `node:test` suite covering the pure FSM (`src/fsm.ts`), BFS model checker (verifies it never truncates), property-based testing (450 ops + 2,000-thread benchmark), deterministic simulation testing, AST GUI contract gate, and CI mutation testing (`pnpm run verify:formal`, `>= 90%` over the targeted core modules) |
| **Orchestration (v0.7)** | `verifyCommand` gate, CI auto-fix for failing linked PRs, automatic fan-in into `dependsOn` threads, guided collision resolution |
| **Context, Memory & Artifacts** | Live `<context>` injection (`ctx.session.instructions.entry.put`), shared `MEMORY.md`, interactive `Contexto` links opened via `Workspace`, `project_save_artifact`, embedded artifact viewer (`readArtifactContent`), and `HANDOFF.md` export (`exportProjectHandoff`) |
| **Decisions, Automations & Cross-Project** | `project_ask_decision` (`ctx.session.form`), `Programadas` tab & `project_schedule_task` (`ctx.experimental.automation`), `project_message_project`, desktop notifications & taskbar badge (`App.SetBadge`) |
| **PR Watcher, Templates & Session Menu** | Linked PRs with CI and merge state, reusable project templates, and the **Convertir/Mover a proyecto** action in the session menu |
| **TUI Companion (`./tui`)** | Command-palette actions and slash commands powered by `ProjectsRpc` via `@opencode/plugin/tui` |

---

## Quota Meter

Loom can show what is left of each AI subscription in the title bar: two rings per provider (the short window outside, the weekly one inside) that turn red when the current pace runs out before the reset. Clicking them opens the **Cuotas** panel.

An **OpenCode Go** plan shows on its own once you are signed in to OpenCode (**Ajustes** → **Proveedores** → **OpenCode**). The other subscriptions are off by default, and Loom never reads a credential itself. To turn them on, create `~/.config/opencode/loom-quota.json` with a command that prints the quotas. The program needs an absolute path and runs without a shell, at most every 10 minutes:

```json
{ "command": ["/absolute/path/to/loom-meter", "snapshot", "--json"] }
```

Any program works if it prints this JSON to `stdout`:

```json
{
  "schema_version": 1,
  "providers": [
    {
      "provider_id": "claude",
      "display_name": "Claude",
      "status": "ok",
      "official": true,
      "stale": false,
      "fetched_at": 1798481536,
      "balance_amount": null,
      "balance_currency": null,
      "windows": [
        { "id": "5h", "label": "Claude 5h", "window": "5h", "used_pct": 45, "resets_at": "2026-12-28T20:50:00Z" }
      ]
    }
  ]
}
```

`status` is `ok`, `warning`, `exhausted`, `unavailable` or `disabled`. `window` is a length such as `5h`, `7d`, `weekly` or `monthly`. A prepaid provider sends `balance_amount` and no windows. The pace forecast follows the idea of Minerva by kidandcat (MIT).

### Spending (local usage ledger)

Under the subscriptions, **Cuotas** shows a **Gasto** section with **Hoy / 7 días / 30 días** and lists by model and by thread. It reads the local ledger Loom keeps in `~/.config/opencode/opencode-projects-usage.json` (beside the state file, never inside it).

- **What is recorded:** each finished turn (succeeded, failed, interrupted or idle) and each compaction start reads the session's completed assistant messages for Loom Coordinators and threads. Only messages after that session's last mark (`time.created`, then `message.id`) enter; unfinished messages and invalid tokens or cost are ignored. Capture runs in the background, one pass per session at a time, so a slow `session.context` never delays turn handling.
- **Aggregated buckets:** the file stores buckets by local day (`YYYY-MM-DD`), project, Coordinator (`threadID: null`) or thread, provider and model, with summed input, output, reasoning, cache read, cache write, catalog cost and message count. Writes are batched, atomic and compact JSON; pending work is re-read under a lock and merged against the disk marks, so several plugin instances never lose or double-count messages. A failed flush keeps pending data and retries.
- **Storage and retention:** 90 local days; marks older than that are dropped. Read errors such as `EBUSY`/`EPERM` retry briefly and never quarantine a healthy file; only a file that was read and is not valid JSON/schema is set aside as `opencode-projects-usage.json.corrupt-*`, never deleted.
- **No invented history:** the file stores `startedAt` when created, messages created before it are ignored, and `sinceDay` comes from `startedAt`.
- **Cost:** totals and rows split **chargedUsd** (pay-as-you-go balance) from **equivalentUsd** (subscription catalog price). The panel shows both when non-zero, e.g. `1,20 $ de saldo · 14,50 $ equivalente en suscripciones`, and always notes that prices are catalog prices. Subscriptions include `claude-agent`, `antigravity-acp`, `opencode-go` and `google-ai-plan`.
- **Free limits:** `free_limit` errors store an exhausted-until time per model. The panel lists only `opencode` models: **OpenCode gratis: sin avisos de límite**, or one **OpenCode gratis: &lt;modelo&gt; agotado hasta HH:mm** line per exhausted model.
- **On demand:** the GUI asks `getUsageBreakdown` only while the Cuotas panel or dialog is open: immediately when opened or restored, and at most every 30 s while open using the existing quota poll (no new timer). Closed means zero requests. The RPC is read-only (disk + pending, no writes) and returns strict JSON totals for today, 7 days and 30 days by model, project and thread.

---

## Shortcuts & Slash Commands

`Mod` is `Ctrl` on Windows/Linux and `Cmd` on macOS. These are the real bindings registered in `gui/init-commands.ts`:

- `Mod + Shift + P` — Abrir/cerrar el panel derecho **Hilos** (`Proyectos: Abrir panel de hilos`)
- `Mod + Shift + M` — Abrir/cerrar **Mission Control**
- `Mod + Alt + W` — Saltar al **siguiente hilo esperando respuesta** (`Proyectos: Siguiente hilo esperando respuesta`)
- `Mod + Alt + F` — **Buscar en hilos**: abre el panel y enfoca el filtro
- `Mod + Alt + C` — Alternar **Chat / Cambios** en el hilo abierto del proyecto activo
- `Mod + Alt + D` — Alternar densidad **cómoda / compacta** de la lista de hilos
- `/new-project` — Abrir el diálogo **Nuevo proyecto**
- `/btw <task>` — Spin a side task into its own parallel thread without derailing the current chat (server command)
- `/fork [note]` — Fork the current thread/session into a new parallel thread (server command)

Command palette entries without a default key binding: **Proyectos: Ajustes del proyecto** and **Proyectos: Nuevo hilo manual**.

---

## Migrating from Claude Projects

Already organize work as a **Claude Project** with custom instructions, knowledge files, and a main chat? Here is the short map to `opencode-loom`:

| Claude Projects | `opencode-loom` |
|---|---|
| Project + custom instructions | Project + standing instructions (`project` → **⚙ Ajustes**) |
| Project knowledge / files | `Contexto` links (local files, folders, URLs) + shared `MEMORY.md` |
| Main project chat | **Project Coordinator** chat |
| Separate chats for sub-tasks | Parallel worker **threads** (`project_spawn_thread`, `/btw`, `/fork`) |
| Copy-pasting results between chats | `dependsOn` fan-in, inline thread pills, linked PRs, and thread deliverables in **Overview** |
| "Where did I leave off?" | `HANDOFF.md` export (`exportProjectHandoff`) and **Mission Control** (`/loom-inbox`) |

To adopt work you already started in Claude, copy your project instructions into **⚙ Ajustes**, add your reusable files under **Contexto**, move durable facts into `MEMORY.md`, then drop the current task into the Coordinator chat. You can also adopt an existing OpenCode session via **Convertir/Mover a proyecto** in the session menu instead of starting from scratch.

---

## TUI Companion (`./tui`)

`opencode-loom` also ships a lightweight terminal companion exported as `./tui`. When the plugin package is installed, OpenCode discovers that entrypoint automatically and registers the **OpenCode Loom** group in the TUI command palette.

| Command | What it does |
|---|---|
| **Loom: Proyectos e hilos activos** (`/loom-projects`) | Lists projects and their active threads; selecting one jumps to its Coordinator or thread session |
| **Loom: Mission Control** (`/loom-inbox`) | Shows the global overview of every project and highlights the threads waiting for attention; selecting one opens its session |
| **Loom: Exportar handoff** (`/loom-handoff`) | Generates a `HANDOFF.md` summary for a chosen project via `exportProjectHandoff` and shows the suggested filename and a preview to save |
| **Loom: Limpiar hilos inactivos** (`/loom-cleanup`) | Resolves or deletes `idle`/`resolved` threads older than 24 hours from a chosen project |
| **Loom: Nuevo proyecto rápido** (`/loom-new`) | Prompts for name, goal, and directory, creates the project, and offers to open its Coordinator |
| **Loom: Refrescar estado de PRs** | Re-reads every thread with a linked PR from the server, lets you open the thread session, and shows its PR URL in a toast |

The companion talks only to the existing `ProjectsRpc` contract (`listProjects`, `getProject`, `createProject`, `cleanupThreads`, `getWorkspaceOverview`, `exportProjectHandoff`), so it stays in sync with the server plugin and the Desktop GUI.

---

## Development

Requires **Node.js 22.6+** (CI tests Node 22 and 24 on Ubuntu, Windows, and macOS), **pnpm**, and **OpenCode V2 (`2.6.x`)**. The `test` script passes `--experimental-strip-types` explicitly so TypeScript tests run on both Node 22 and Node 24+; on Windows CI the matrix also sets `NODE_OPTIONS=--experimental-strip-types` for Node 22 and runs `pnpm pack --dry-run` to validate the published package.

```sh
git clone https://github.com/rechedev9/opencode-loom.git
cd opencode-loom
pnpm install
pnpm run check
pnpm run verify:formal
```

`pnpm run check` runs server typecheck, GUI typecheck, and the full `node:test` suite. `pnpm run verify:formal` additionally runs mutation testing (`node scripts/mutation-test.mjs --min-score 90`), which is also enforced in CI on `ubuntu-latest` / Node 24. The runner prints the current score, the platform, and any equivalent or platform-masked survivors excluded from the gated score.

To test a local checkout in OpenCode Desktop, add the local directory URI to `~/.config/opencode/opencode.json(c)`:

```jsonc
{
  "plugins": [
    "file:///path/to/opencode-loom"
  ]
}
```

See [docs/architecture.md](docs/architecture.md) for the internal server, RPC, and Rune GUI module layout, and [AGENTS.md](AGENTS.md) for coding conventions.

---

## License

MIT — see [LICENSE](LICENSE).
