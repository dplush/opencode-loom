# Changelog

All notable changes to `opencode-loom` are documented in this file.

## [0.15.1] - 2026-12-28

### Fixed
- **Spending without a price:** a provider that reports no cost, such as Claude Agent, shows **Sin importe** instead of `0 $`.
- **Dispose on Node 22:** the bounded wait for usage capture keeps the process alive until it settles.

## [0.15.0] - 2026-12-28

### Added
- **Local usage ledger:** the plugin records completed assistant usage from each finished turn and from compaction starts, for Loom Coordinators and threads. It stores compact aggregated buckets by local day, project, Coordinator/thread, provider and model (tokens, catalog cost and message count) in its own atomic `opencode-projects-usage.json`; marks per session (`time.created`, then `message.id`) avoid recounting old context messages, restarts or repeated events. `startedAt` sets the real start day so no history is invented. Retention is 90 local days; read errors retry and keep pending data, corrupt files are set aside, and failed flushes keep pending data and retry. Capture runs in the background without delaying turns and dispose waits for it with a time bound.
- **Spending section in Cuotas:** **Gasto** sits under the subscriptions with **Hoy / 7 días / 30 días** and lists by model and thread. Totals and rows separate **saldo** (`chargedUsd`) from **equivalente** (`equivalentUsd`), for example `1,20 $ de saldo · 14,50 $ equivalente en suscripciones`; catalog prices are always noted. Free limits are shown per OpenCode model (`sin avisos de límite` or `<modelo> agotado hasta HH:mm`). The panel requests data when opened or restored and refreshes while open every 30 s through the existing quota poll; closing asks for nothing.
- **`getUsageBreakdown` RPC:** read-only (disk + pending, no writes), strict JSON totals for today, 7 days and 30 days by model, project and thread, with the exhausted OpenCode model list.

## [0.14.2] - 2026-12-28

### Fixed
- **Newly connected providers in the model dropdowns:** project settings and the thread model menu list what the server offers, so a provider connected while the window is open (such as OpenCode Go) can be chosen without a restart.
- **Stale values in open project settings:** fields you have not edited follow the project when it changes elsewhere, so saving no longer brings back old models.

## [0.14.1] - 2026-12-28

### Added
- **OpenCode Go in the quota meter:** its 5-hour, weekly and monthly limits, read through the host's own OpenCode sign-in, so it needs no configuration and Loom sees no key.

## [0.14.0] - 2026-12-28

### Added
- **Quota meter:** the title bar always shows what is left of each AI subscription, with two rings per provider (short window and weekly) or the prepaid balance. Red means the current pace runs out before the reset. Clicking opens a **Cuotas** panel with every limit, its reset time and the forecast.
- The meter is opt-in through `~/.config/opencode/loom-quota.json` and accepts any command that prints the documented JSON.

## [0.13.3] - 2026-12-28

### Changed
- **Native sidebar:** Loom no longer adds its own projects section above the navigation. Each project is its Coordinator's row in OpenCode's session list, which you can pin with **Fijar**. The row's badge shows threads waiting for you, threads at work or a paused project.
- **Project actions:** new thread, settings, notifications, pause, archive and delete are in the row's right-click menu.
- **Home:** lists every project, not only the pinned ones, plus the archived ones, and opens Mission Control.

### Removed
- Loom's own pin toggle, replaced by the host's.

### Fixed
- Renaming a project renames its Coordinator chat.
- "Convertir en proyecto" no longer shows on projects that were not opened yet.

## [0.13.2] - 2026-12-28

### Added
- **Model dropdowns:** project settings pick the Coordinator, thread and tier models from provider, model and effort dropdowns instead of typed text. Effort lists only the levels each model supports, and a saved model that left the catalog stays visible as unavailable.
- **Thread effort:** the thread model menu has an effort submenu.

### Fixed
- Changing a thread's model keeps its effort level when the new model supports it.

## [0.13.1] - 2026-12-28

### Fixed
- **Sidebar:** thread sessions no longer show up in the host's Recent list. They are archived from the moment they are created and open from their project. Existing threads, and sessions left behind by deleted threads or projects, are hidden at start. A session you unarchive by hand stays visible.
- **Coordinator wake-up:** when the last active thread finishes, the Coordinator wakes once with every pending notice, instead of waiting for the user to write. If it is already running, it reads them on its next step; a failed delivery keeps them.
- **Notices:** resolved threads no longer send late updates, a pull request ready for review is not downgraded to a finished turn, a steady stream of events cannot delay a batch forever, and pending batches are sent when the plugin reloads.
- **End of turn:** `project_report_status` with `idle`, `ready_for_review` or `resolved` applies when the turn really ends, after `verifyCommand`. Threads wait for their own background tasks, and resolving a working thread interrupts it.
- **Restart:** threads that finished, failed or lost their session while the server was down are reconciled and reported.
- **Pause:** a paused project no longer starts CI auto-fixes, and pausing, archiving or resuming no longer restores automations it should not.
- **GUI:** the rate-limit countdown keeps moving, the active tool and timer clear at the end of a turn, new question forms repaint the thread row, and Mission Control follows every thread change.

### Security
- Redaction also covers PEM keys (even truncated), cookies, database and Redis URLs, signing keys, and `Authorization: Basic` inside JSON. Secrets no longer travel between threads through dependency reports or memory, and cannot break the `<worker-data>` boundary.

## [0.13.0] - 2026-12-27

### Fixed
- **Paths on macOS:** projects, threads, queues and artifacts compare paths as the disk does (symlinks, letter case, Unicode form). Threads opened through another spelling of the same folder no longer stay in `working` forever.
- **State file:** pending soft updates are replayed over the state on disk instead of overwriting another process. The lock carries an owner token, a write that cannot take it fails instead of going ahead unlocked, and stale locks are removed under an exclusive guard.
- **Isolated threads:** when the worktree cannot be created the thread reports git's reason instead of running in the main folder. Resuming a resolved isolated thread checks out its own branch in a new worktree and moves the session there.
- **Cleanup:** deleting threads keeps those whose worktree has uncommitted changes and says so (`preservedThreadIDs`); working threads are interrupted first; a single thread can be targeted with `threadIDs`.
- **Events:** each session's events run in order while sessions run in parallel, so a long `verifyCommand` no longer blocks the rest. Startup and reconnection share one reconciliation that always drains the queue, and a turn is verified once.
- **Pause and delete:** a thread is only marked as stopped if its session was interrupted, late events do not wake threads of a paused project, and deleting a project also interrupts waiting and snoozed threads.
- **Settings:** a changed `verifyCommand` can be confirmed from the save dialog or Settings; failed automation deletions are reported; adopting or moving a session twice at once no longer duplicates it.
- **GUI:** stale responses no longer overwrite newer data, streaming text survives a timeline reload, memory and context changes repaint, links with `../`, dotfiles or `~` no longer point to the wrong file, and Mission Control shows the error instead of an empty overview.

### Security
- Secret redaction covers `Basic` and `X-Api-Key` headers, credentials in URLs, `*_PASS` names, and Stripe and GitLab tokens, and no longer hides type annotations or token counters.
- The approval card states what "Permitir siempre" covers. Turning external access off, or revoking from Settings, clears the stored read and manage permissions.

### Changed
- CI also runs on macOS.

## [0.12.0] - 2026-12-27

### Added
- **Real provider errors:** failed executions read the provider error and classify it (free-tier limit, 402 without credit, quota or rate limit, budget). The thread's waiting reason and the coordinator notice state the cause in Spanish, and `ThreadRecord.lastError` keeps it. Quota and credit errors no longer escalate the tier.
- **Cross-process state lock:** `state.json` writes take a `<state>.lock` (O_EXCL, orphan detection by pid and age, re-read and merge), so two OpenCode processes no longer lose writes.
- **Project instructions limit:** 16,000 characters, enforced in `createProject`, `updateProject` and session adoption, with a counter in Settings and New project.
- **`project_memory_read`:** reads full memory entries; the injected context keeps a 160-character summary per entry.

### Changed
- **Coordinator cost:** workers no longer receive the coordinator-only tools (about 1,960 tokens less per call); the coordinator prompt shrank by about 440 tokens; memory entries that repeat the instructions are skipped; active-thread lines drop session IDs and volatile subtitles of working threads.
- **Coordinator wake-ups:** idle threads without a PR or question no longer wake the coordinator; urgency detection uses word boundaries; `notifications: "off"` is honoured on the server; non-urgent notices batch in a 12 s window and flush when the coordinator goes idle.
- **Server performance:** PR polling skips unchanged writes; pending soft updates merge into the next durable write; batch thread mutations; the workspace overview uses a light projection.
- **GUI performance:** the Overview panel and thread view render per region; streaming deltas coalesce per frame and only repaint the streaming block; granular signals; timelines diff their payload and only the open thread reloads; `refreshAll` is coalesced.
- **Full delete and pause:** deleting a project stops its threads and removes its automations and Loom worktrees; pausing interrupts running threads and blocks messages and automations until resumed.
- **Startup reconcile:** a working thread whose session no longer exists moves to `waiting_on_you`, notifies the coordinator and drains the queue.
- **UX:** timeline load errors show with a Retry button; RPC failures share one policy (toast, busy state, double-submit guard); destructive actions ask for confirmation; Settings toggles save immediately and unsaved text edits are flagged; desktop notifications are muted only for the project you are looking at.

### Security
- `project_workspace_overview` and `project_read_thread` are coordinator-only, and `project_read_thread` stays within the project unless the target allows external access.
- `/btw` and `/fork` apply the coordinator role check.
- Worker-written subtitles, summaries, memory and notices reach the coordinator wrapped as `<worker-data>` rather than as instructions.
- Changing `verifyCommand` over RPC stays pending until the user confirms it.
- Secret redaction is case-insensitive and covers more key names.

### Tests
- Wall-clock thresholds removed from flaky tests; deterministic timers; end-to-end coverage for suggestions, PR refresh and CI auto-fix, and cross-project error paths. Mutation testing covers 12 modules. Test files are excluded from the published package.

## [0.11.0] - 2026-12-26

### Added
- **Suggested threads:** coordinator-only `project_suggest_threads` stores proposals on the project; the Overview panel shows "Hilos sugeridos · N" with start, "Iniciar todos" and dismiss (`startSuggestedThread`, `startAllSuggestedThreads`, `dismissSuggestedThread`).
- **Thread start mode:** per-project `threadStartMode` (`auto` | `propose`) in Settings > General, injected into the coordinator context.
- **First-turn setup:** a new git-repository project asks the coordinator to explore with a `fast` thread and call `project_propose_setup`; the "Recomendaciones de configuración" card applies the checked items (`applySetupRecommendations`).
- **Cross-project approvals:** the first message between two projects waits for "Permitir una vez" / "Permitir siempre" / "Denegar" (`decideCrossProjectMessage`); "always" stores the pair in both projects' `crossProjectAllowList`, cleared when messaging is turned off.
- **External project access:** `allowExternalAccess` setting plus `project_read_project` and `project_manage_external_thread` (stop, rename, resolve, reopen), gated by the same approval card. Everything that crosses projects is redacted.
- **Archive projects:** `archiveProject` / `unarchiveProject` stop working threads, suspend automations, and hide the project from the sidebar, home and Mission Control, with a collapsed "Archivados · N" section.
- **Restart coordinator:** `restartCoordinator` creates a fresh coordinator session and keeps threads, memory and artifacts (Settings > Advanced > "Reiniciar Claude").
- **Usage-limit behaviour:** `autoContinueAfterLimit` (default on); when off, a rate-limited thread waits in `waiting_on_you` with "Límite de uso alcanzado".
- **Per-project notifications:** `notifications` (`all` | `important` | `off`) drives desktop notices and panel dots.

### Fixed
- **Plugin dispose race:** cleanup waits for in-flight event handlers before `store.flush()` and ignores events that arrive after dispose.

### Changed
- Split `src/rpc.ts` into `src/rpc-schema-*.ts` and `gui/parsers.ts` into `gui/parsers-*.ts`; settings accessors moved to `gui/settings-state.ts`. Suite is now 131 tests.

## [0.10.0] - 2026-12-25

### Added
- **Permanent 1000-line module gate (`src/file-length.test.ts`):** every non-test `src/*.ts` and `gui/*.ts` file is scanned and the test fails if any file exceeds 1000 lines, with no exception list. Keeps future changes from regrowing the extracted modules.
- **Regression tests (`src/v010.test.ts`, 6 tests):** covers the `gh pr` command gate and verified-PR persistence, `project_report_status` verification, resolved-thread notification suppression (immediate, batched, collision), and resolved-thread event immutability.

### Changed
- **Server modularization:** `src/index.ts` (1525 → 664 lines) and `src/rpc-handlers.ts` (1240 → 77 lines) were split without touching `src/rpc.ts` (998 lines):
  - `src/plugin-helpers.ts` — model refs, locations, automation mapping, rate-limit and tool-text helpers, active thread counting, worktree creation.
  - `src/thread-runtime.ts` — `ThreadRuntimeState` and `createThreadRuntime` thread lifecycle operations.
  - `src/project-runtime.ts` — `createProjectRuntime` project CRUD, PR refresh, usage, and overview operations.
  - `src/notify.ts` — `createCoordinatorNotifier` with cooldown, resolved-thread filtering, and notification batching.
  - `src/events.ts` — `createEventHandler` typed event loop (transitions, auto-resolve, verification, escalation).
  - `src/rpc-handlers-deps.ts` — shared RPC deps and parsers; `src/rpc-handlers-threads.ts` and `src/rpc-handlers-projects.ts` — thread/project RPC handlers; `src/rpc-handlers.ts` remains a thin strict-JSON registration wrapper.
- **GUI modularization:** replaced `gui/helpers.ts` with focused Psychoscript-safe modules: `gui/constants.ts` (constants and icon/color choices), `gui/parsers.ts` (safe accessors and payload parsing), `gui/format.ts` (formatting/status helpers), `gui/init-commands.ts`, `gui/init-events.ts`, `gui/init-slots.ts`, `gui/rpc-actions-settings.ts`, `gui/rpc-actions-threads.ts`, `gui/thread-cards.ts`, `gui/thread-changes.ts`, and `gui/thread-list-toolbar.ts`, slimming `gui/init.ts`, `gui/rpc-bridge.ts`, `gui/thread-list.ts`, and `gui/thread-detail.ts`.
- **PR detection hardening:** a thread PR is only registered when it comes from `gh pr create` / `gh pr view` output of that thread's shell tool or from `project_report_status`, and is validated with `fetchPrInfo` before persisting; URLs found in arbitrary files, tests, or unverifiable `gh` results are discarded.
- **Resolved threads stay silent:** `notifyCoordinator` and `ThreadNotificationBatcher` re-read the target thread (and collision counterpart) and drop notifications for `resolved` threads; events for resolved threads no longer revive them.
- **Version & docs:** bumped `package.json` and `gui/plugin.toml` to `0.10.0`; suite now **115 tests** (`src/v010.test.ts` + `src/file-length.test.ts`), documented in `CHANGELOG.md`, `docs/architecture.md`, and `AGENTS.md`.

## [0.9.0] - 2026-12-24

### Added
- **Incremental `rpc.projects.updated` patches:** emitted project updates now include the updated `thread` (sanitized to strict JSON) alongside `projectID` / `threadID` / `reason`, so the Rune GUI applies thread patches in place and recomputes local summaries instead of refetching the full project snapshot on every change.
- **Pending forms (`pendingForms`) end to end:** `getThreadTimeline` enriches pending session forms with `fieldKey`, `question`, and `options` from the first field (inline form fields when present, otherwise a `ctx.session.form.get` lookup with safe fallback), and the Hilos list and thread detail render actionable form cards whose answers are submitted through `replyForm` (with busy deduplication and timeline cache cleanup).
- **Per-project icon & color:** projects persist optional `icon` and `color`; `createProject`, `updateProject`, and `listSummaries` return them, and pickers in New Project / Project Settings drive the sidebar, project header, and home cards.
- **Hilos filter & sort toolbar:** filter threads by `Todos / Esperando / Trabajando / Con PR / Colisiones` and sort by `Recientes / Prioridad / Más antiguos`, with active-filter chips and a clear-filter empty state.
- **Home screen projects grid:** a `home.main` slot renders pinned (or all) projects as cards with icon/color, working/waiting counts, goal, and quick creation.
- **Project usage chart:** Project Settings adds a horizontal `ui.chart` bar chart of tokens per thread with a `fast` / `standard` / `heavy` tier summary.
- **Hover-revealed actions (`revealOnHover`):** quick row actions (copy assistant response, stop working thread, quick resolve/reopen) are hidden until hover to keep the Hilos list and timeline uncluttered.
- **Batched Coordinator reports:** `ThreadNotificationBatcher` coalesces thread notifications per project within a configurable `notificationBatchWindowMs` window (2500ms in production, explicitly disabled for deterministic tests with an injected clock), flushes immediately at `maxBatchSize`, redacts secrets in batched messages, and lets `waiting_on_you` and urgent error reports bypass batching immediately.

### Changed
- **Coalesced NTFS-friendly store writes:** `ProjectStore.mutateThreadSoft` updates the O(1) in-memory cache and indices immediately while deferring the disk write; `flush()` forces pending writes, timers coalesce bursts, and durable mutations serialize and flush any pending soft edits first so no update is lost. Plugin cleanup disposes the notification batcher and awaits `store.flush()` so trailing soft edits are persisted on shutdown.
- **Strict JSON everywhere:** appearance fields, timeline `pendingForms`, `replyForm` responses, and incremental `thread` patches stay strict-JSON clean (validated with `assertStrictJsonValue` in tests).
- **Forms & docs:** added pure `src/forms.ts` helpers (`normalizeOptionalText`, `extractFormOptions`, `buildPendingFormInfo`), `src/v09.test.ts` (8 tests; **108 tests** total), bumped `package.json` to `0.9.0` to match `gui/plugin.toml`, and documented v0.9.0 in `README.md`, `CHANGELOG.md`, and `docs/architecture.md`.

## [0.8.0] - 2026-12-24

### Added
- **Deterministic formal verification (`pnpm run verify:formal`):**
  - Pure thread lifecycle FSM (`src/fsm.ts`) isolating state transitions and side effects.
  - Exhaustive BFS Model Checker (`src/model-checker.test.ts`, 24 tests, thousands of reachable states verified against safety and liveness invariants).
  - Mutation testing CI gate (`scripts/mutation-test.mjs`, `pnpm run verify:formal` enforcing `>= 90%`, currently **94.24%**) plus targeted gap coverage in `src/mutation-gaps.test.ts`.
  - Property-based testing (`src/property.test.ts`, 450 randomized operations + 2,000-thread scaling benchmark).
  - Deterministic simulation testing (`src/simulation.test.ts`).
  - AST-based GUI contract gate (`src/gui-contract.test.ts`) checking Rune/Psychoscript constraints and host API usage.
  - Total suite: **100 tests** passing with `pnpm run check` and `node scripts/mutation-test.mjs --min-score 90` running in CI (`ubuntu-latest`, Node 24).
- **Strict JSON RPC hardening & startup reconciliation:** `src/rpc-sanitize.ts` recursively strips `undefined` own properties and validates strict JSON outputs so Effect Schema RPC handlers never fail with HTTP 500 `Expected JSON value`, alongside an O(1) NTFS-backed cache in `ProjectStore` and startup reconciliation of stale in-flight threads after restarts.
- **Resilient `server-rpc` revocation handling in Rune:** `gui/rpc-bridge.ts` detects revoked `server-rpc` capability after GUI hash reloads, retries transient reload failures, and surfaces a clear **Abrir Ajustes** CTA.
- **Claude Desktop Projects visual parity:** colored sidebar icons with blue activity dot, single-line collapsed `Artefactos >` header, `Sin actividad · N` grouping, purple badges for merged PRs, collapsed `Resuelto · N >` section pinned at the bottom, and complete exclusion of `resolved` threads from Coordinator `<context>`.

### Changed
- **Full server & GUI modularization:**
  - Split `src/index.ts` concerns into `src/tools.ts`, `src/rpc-handlers.ts`, `src/server-helpers.ts`, `src/server-timeline.ts`, and `src/server-usage.ts` (covered by `src/server-modules.test.ts`).
  - Split `gui/` by replacing `gui/thread-view.ts` with `gui/thread-list.ts` and `gui/thread-detail.ts`, and extracting `gui/rpc-bridge.ts` and `gui/dialogs.ts` out of `gui/init.ts`.
- **Standard model tier updated to Gemini Helium:** project templates (`gui/templates.ts`), Settings placeholder (`gui/settings.ts`), and simulation tests now default the `standard` tier to `google-ai-plan/gemini-helium`.
- **Docs & version alignment:** bumped `package.json` to `0.8.0` to match `gui/plugin.toml` (`0.8.0`) and updated `README.md`, `CHANGELOG.md`, `docs/architecture.md`, and `AGENTS.md`.

## [0.7.0] - 2026-12-23

### Added
- **`verifyCommand` gate:** projects can configure an optional `verifyCommand`; threads/Coordinators run it as a verification gate before reporting `ready_for_review`, so "done" means the project's own checks passed.
- **CI auto-fix:** when the PR Watcher sees failing checks on a linked PR, it nudges the owning thread with the failing check context so the worker can push a fix automatically (bounded by anti-loop guards).
- **Automatic fan-in on `dependsOn`:** when a dependent thread starts after its prerequisites finish, it automatically receives their outcomes/summaries in its initial context instead of the Coordinator having to relay them by hand.
- **Automatic tier escalation:** a thread that fails or needs follow-up retries can escalate `fast → standard → heavy` so a stronger model picks up where the cheaper one got stuck.
- **Guided collision resolution:** shared-directory collisions now come with suggested resolutions (wait / serialize with `dependsOn`, isolate into a worktree, or reassign files) instead of only a warning.
- **Compact mode & new shortcuts:** a denser thread panel mode plus `Mod+Alt+W` (toggle the Hilos panel), `Mod+Alt+F` (fork the current thread), `Mod+Alt+C` (toggle compact mode), and `Mod+Alt+D` (open the Cambios/diff view).
- **Windows + Ubuntu / Node 22 + 24 CI matrix:** `.github/workflows/ci.yml` now runs `pnpm run check` across `ubuntu-latest` and `windows-latest` on Node 22 and Node 24 with `fail-fast: false`, plus `pnpm pack --dry-run` to validate the published package contents. Node 22 gets `NODE_OPTIONS=--experimental-strip-types` when needed, and `package.json` `test` passes the flag explicitly so it works on both Node 22 and Node 24+.

### Security
- **Artifact path containment:** `project_save_artifact` / `readArtifactContent` resolve and confine deliverable paths inside the project directory, rejecting `..` traversal, absolute-path escapes, and symlink escapes.
- **Tool role enforcement:** Coordinator-only and worker-only tools now verify the calling session's role, so a worker cannot invoke Coordinator controls (and vice versa).
- **Anti-loop guards:** automatic wake-ups, CI auto-fix nudges, and retry/escalation cycles are bounded and deduplicated per turn to prevent runaway agent loops.
- **Secret redaction in `HANDOFF.md`:** `exportProjectHandoff` redacts tokens, API keys, and credential-like values before writing the handoff, keeping exports safe to share.

### Changed
- **O(1) `ProjectStore` cache:** state reads are served from an in-memory cache invalidated on every mutation (`#mutate`), avoiding repeated full-state reads/scans on hot paths.
- **Granular Rune signals:** the Desktop GUI updates only the signals/views affected by an event or RPC response instead of invalidating the whole project snapshot on every change.
- **Docs v0.7:** README (including a short "Migrating from Claude Projects" section), CHANGELOG, and `docs/architecture.md` updated for the security hardening, performance work, orchestration upgrades, and new shortcuts.

## [0.6.0] - 2026-12-23

### Added
- **Global Mission Control (`/loom-inbox`):** a unified inbox across every project listing threads that need attention, powered by `getWorkspaceOverview` and the `project_workspace_overview` tool, available in both the Desktop GUI and the TUI.
- **Concurrency queue & thread dependencies:** per-project `maxConcurrentThreads` limits how many threads run at once (extra threads queue and start as slots free), and `dependsOn` lets a thread wait for its prerequisite threads before starting.
- **Shared-directory collision guard:** when threads work in the shared directory (`isolate: false`), overlapping file edits are detected and guarded against so parallel agents do not clobber each other.
- **Snooze & reminders:** `snoozeThread` / `project_snooze_thread` defer a thread and reschedule attention with a reminder.
- **Rate-limit detection:** the event loop detects HTTP `429` responses, backs off, and retries instead of failing the thread.
- **Embedded artifact viewer:** `readArtifactContent` reads saved thread deliverables inline in the GUI.
- **Handoff export (`HANDOFF.md`):** `exportProjectHandoff` and the TUI command **Loom: Exportar handoff** (`/loom-handoff`) generate a portable `HANDOFF.md` summary of the project state, active threads, and pending decisions.
- **TUI v0.6 commands:** **Loom: Mission Control (`/loom-inbox`)** and **Loom: Exportar handoff (`/loom-handoff`)** added to the OpenCode Loom command palette.
- **v0.6 docs:** README, CHANGELOG, and `docs/architecture.md` updated for Mission Control, concurrency/dependencies, collision guards, snooze/rate limits, artifact viewer, and handoff export.

## [0.5.0] - 2026-12-23

### Added
- **PR Watcher with CI and merge state:** linked PRs now track their CI checks and merge readiness alongside the thread status and PR link.
- **Live streaming in the right panel:** the embedded Rune thread view streams assistant output live in the right-hand detail panel while a worker is running.
- **Project templates:** start new projects from reusable templates (name, goal, instructions, and context defaults) instead of filling every field from scratch.
- **Convertir/Mover a proyecto session menu:** the Desktop session menu can now adopt an existing session as a Project Coordinator or move it into a project as a worker thread.
- **TUI companion (`./tui`):** new `src/tui.ts` plugin built on `@opencode/plugin/tui` and `ProjectsRpc`, exported as `./tui`. Registers **Loom: Proyectos e hilos activos**, **Loom: Limpiar hilos inactivos**, **Loom: Nuevo proyecto rápido**, and **Loom: Refrescar estado de PRs** in the command palette (plus `/loom-projects`, `/loom-cleanup`, `/loom-new` slash commands).
- **v0.5 docs:** README section for the TUI companion and updated feature overview.

## [0.4.0] - 2026-12-23

### Added
- **Model tiers & usage tracking:** configurable `fast` / `standard` / `heavy` model tiers per project, `tier` routing in `project_spawn_thread`, and live per-thread/coordinator token & USD breakdown (`getProjectUsage`).
- **Inline Coordinator thread pills & decision forms:** clickable thread chips under Coordinator messages (`session.message.footer`) and `project_ask_decision` (`ctx.session.form`).
- **Desktop notifications & taskbar badge:** native notifications via `Notifications` + `App.VisibilityChanged` and waiting-count badge via `App.SetBadge`.
- **Embedded `Chat | Cambios` view:** native `ui.diffView` inside the right-hand thread detail panel, plus manual `+ Nuevo hilo` dialog and `/btw` + `/fork` slash commands.
- **Interactive `Contexto` & `Programadas`:** add/remove/open local files, folders, and URLs in `Contexto`, plus project automations via `ctx.experimental.automation` (`project_schedule_task`, `listAutomations`, `createAutomation`, `deleteAutomation`).
- **Cross-project messaging:** `project_message_project` tool with per-project opt-in toggle (`allowCrossProjectMessaging`).
- **Modular Rune GUI:** split `gui/init.ts` into `types.ts`, `helpers.ts`, `sidebar.ts`, `footer.ts`, `thread-view.ts`, `context-view.ts`, `settings.ts`, and `init.ts`.
- **v0.4 integration tests:** 7 new test suites in `src/v04.test.ts` (27/27 passing).

## [0.3.0] - 2026-12-22

### Added
- Multi-workspace directory ownership filtering and Windows `EPERM` retries in `ProjectStore`.
- Automatic worker session recovery in `sendToThread` and graceful `sessionMissing` handling in `getThreadTimeline`.
- Live thread panel updates via `Server.OnEvent("session.")`, clean filtered conversation messages, `todos` checklist card, per-project `selectedThreadByProject` persistence, floating `#PR` pill, per-thread model picker (`setThreadModel`), and sidebar `...` menus.
- 10 new server integration tests in `src/index.test.ts` (20/20 passing).

## [0.2.0] - 2026-12-22

### Added
- Atomic `mutateThread`, `mutateProject`, and `deleteThreads` in `ProjectStore` with `ENOENT`-only empty fallback.
- Event loop per-event isolation + exponential backoff reconnection, turn-scoped `↩` deduplication, automatic PR URL detection in `execute.after`, `project_cleanup_threads` tool, and 7-day idle auto-resolve.
- 3-zone embedded thread view (fixed slim header, scrollable timeline, fixed bottom composer), inline permission approval (`replyPermission`), and Project Settings modal.
- Expanded `src/store.test.ts` and `src/prompts.test.ts` (10/10 passing).

## [0.1.0] - 2026-12-22

### Added
- Initial OpenCode V2 server plugin, typed RPC contract, and native OpenCode Desktop (Rune) GUI plugin with Projects sidebar, Coordinator agent, parallel worker threads, shared memory, and Overview panel.
