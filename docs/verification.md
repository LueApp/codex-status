# Verification record

## Private interactive previews (version 0.13.0, 2026-11-10)

- Localhost links in remotely viewed responses open an isolated, expiring preview for the owning PC and one selected port. Nested paths, queries, fragments, assets, forms, cookies, redirects, fetch, binary responses, server-sent events, and WebSocket messages pass through the authenticated relay. Reopening a preview uses its existing private browser session; Stop preview closes active access and live connections.
- Loopback-only target validation, blocked service/bridge ports, credential stripping, per-origin cookies, one-use bootstrap secrets, parent-session checks, request/response bounds, quota accounting, and connection limits are enforced. Account changes, sign-out, expiry, and machine revocation prevent access. WebSockets and streaming reads recheck the grant after bounded waits.
- **129 automated tests** pass. The dashboard, public-site, remote-account, combined-overview, combined-action, and preview browser checks pass; the preview fixture also verifies reopening and closing a live socket. Production/site build, isolated installer/runtime verification, and Cloudflare Worker packaging dry-run pass. Browser fixtures use real local relay/PC/app transports and fixture GitHub identities; no real user Codex session is operated on.
- Updated compatible production dependency patches for Fastify, static serving, Zod, and URI parsing. `npm audit --omit=dev` reports **zero vulnerabilities**. Development-only dependency findings are outside this release's runtime audit.
- The installer manifest and matching runtime archive are generated for **0.13.0**. Preview screenshots are `artifacts/remote-preview-launch.png` and `artifacts/remote-preview-interaction.png`.
- Live activation requires the owner to configure wildcard DNS, HTTPS coverage, a Worker route, and `PREVIEW_DOMAIN`; see [setup](remote-previews.md). No Cloudflare management credentials were available locally, so that hosting configuration was not performed. The installed collector reported **one active run**, so its service update was deferred. Private configuration and databases were preserved, and no installed service was restarted.

## Direct interaction across PCs (2026-11-09)

- All PCs reuses the normal task cards, details, reply/new-task forms, and saved-session browser. Live input, Stop, Done/Reopen, images, uploads, folders, and model settings stay in the combined page and use a client fixed to the owning PC. Each upload retry and cancellation keeps that same destination. The selected-PC connection is never changed by these interactions.
- Offline PCs disable actions while retaining open reply drafts. Removed machines and signed-out accounts lose their clients and dialogs. Task/collector identities and notification tracking are scoped by PC, so matching IDs cannot collide. Summary counts, location filters, reading preferences, and desktop notifications are available in All PCs.
- The action browser test found that a bodyless Stop request was rejected by the relay's JSON forwarding. Stop now sends an explicit empty JSON object, which works through the relay and on direct connections.
- **126 automated tests**, the production/site build, the existing dashboard and remote browser checks, the account-overview browser check, and the new `test:account-actions` check passed. The action check uses two real local backends and a real local account relay with identical execution IDs. It verifies independent live-input drafts, steering/stopping only the intended PC, in-place details, PC-specific images, replies/uploads/settings, offline draft recovery, Done/Reopen, new-task routing, saved-session lists, and mobile layout. Codex and GitHub are fixtures; no user session was operated on.
- Screenshots: `artifacts/account-actions-desktop.png` and `artifacts/account-actions-mobile.png`. The installed backend/collector behavior is unchanged, so service version **0.12.3** is retained. No installed services were restarted. Production publication and real cross-network hardware behavior are not established by these local checks.

## Account device names and combined PC overview (2026-11-09)

- Account owners can rename paired PCs, including offline PCs. Names persist across browsers, PC reconnects, and relay restarts. Rename requests reject other accounts, revoked devices, invalid names, and missing CSRF protection. The remote dashboard header uses the saved account name.
- **All PCs overview** combines monitored tasks from each paired PC and identifies them by PC name, with search and PC filters. Opening a card selects its owning PC before loading session details and the existing controls. Saved conversation history remains on each PC's Sessions page.
- Connection failures retain explicitly stale cards for that PC in memory; unavailable cards cannot be opened. Healthy PCs remain available. Revocation, account changes, and sign-out remove inaccessible histories. Polling pauses while hidden and backs off for quotas.
- All **124 automated tests**, `npm run site:build`, `npm run test:remote`, and `npm run test:account-overview` passed. The new browser check uses two real local PC backends, the account relay, and two isolated desktop browser contexts. It verifies names, error recovery, offline renaming, matching task IDs across PCs, correct-PC history requests, filtering, browser reload, reconnect, revocation, sign-out, and narrow-screen layout. GitHub identity is a fixture; no real Codex task was launched. Screenshots: `artifacts/account-overview-desktop.png` and `artifacts/account-overview-mobile.png`.
- This is a website/relay change; installed backend and collector behavior is unchanged, so the service version remains **0.12.3**. No installed service was restarted and no production deployment was performed.

## Integrated clipboard path paste (version 0.8.0, 2026-10-13)

- Ctrl+Shift+V inserts original copied-file paths in new-task, reply, and live-input prompts. Ordinary text paste and Ctrl+V attachments retain their behavior. Async reads preserve a draft that changed during the request and reject insertion beyond the prompt length limit.
- The existing authenticated Linux service owns clipboard access. Requests require operator access, an explicit application header and a loopback connection; forwarded and account-relay requests are rejected. Only copied-file URI representations are requested. Reads have process lifetime, byte, path-count and concurrency limits.
- A native reader is bundled with the runtime and copied by the existing installer. Users do not install a separate clipboard tool or service. The service obtains the current graphical-session connection values on demand so desktop login after service startup does not require restarting Codex.
- All **95 automated tests**, the production/site build, the clipboard browser checks, the existing dashboard browser suite, and the packaged-runtime installation check pass. Isolated Wayland producers verify actual URI transfers over both wlr and ext data-control sockets, including original paths with spaces and Unicode. UI clipboard results and live controls are fixtures; no model task was launched.
- The generated manifest and runtime archive report **0.8.0**, and the runtime SHA-256 matches the manifest. Installation into an isolated prefix preserves the executable native reader and advertises authenticated local path-paste capability without development dependencies.
- The earlier standalone clipboard prototype, installed user service and runtime directory were removed. The installed Codex service and collector remain running with their original PIDs on **0.7.4**; the collector database still marks **three active runs**, so the local update was deferred. Their private configuration and databases were not changed. At validation time, the release had not been pushed or published, and an actual reboot had not been tested.

Executed locally on 2026-09-13–17. The original workspace was empty; no existing application or Nextcloud installation was modified during initial setup.

## App Server error details (version 0.7.3, 2026-10-08)

- Nested `error.message` is preserved, redacted and bounded before upload. Legacy top-level messages and missing-message fallbacks remain supported. The final failure outcome retains the actual turn error instead of replacing it with a generic retry summary. Notifications marked `willRetry` become notices.
- HTTP 404 during compaction stops automatic wrapper retries and reports an upgrade instruction. Transient turn failures still retry and can finish in Review outcome. CLI/spool/backend regression checks cover the real transport path, redaction, final task state, retry count, reconnect notices and legacy/missing messages.
- All **91 automated tests**, `npm run site:build` and `npm run test:distribution` pass. The generated manifest and matching runtime archive report **0.7.3**, and the runtime SHA-256 matches the manifest.
- A private copy of the reported session successfully compacted and completed a verification reply with **Codex 0.161.0** and the original model. The service had selected a stale **0.128.0** executable ahead of an already installed current CLI. The stale CLI also appended 36 records without the pagination ordinals required by the newer session format. Adding ordinals to the copied suffix preserved every record's contents and allowed the current CLI to resume it.
- The idle local service was installed through the supported installer and reports **0.7.3** at `/api/health`; authenticated login and snapshot reads pass. The executable now resolves to the current npm installation. After a private backup and an open-writer check, the same metadata-only repair was applied to the original session. All service/network/Codex configuration files were preserved byte-for-byte, and the task count was unchanged. No project task was replayed.

## Remember reply permissions (version 0.6.3, 2026-09-17)

- Replies load the session’s last dashboard-submitted bypass, non-Git and sandbox choices from the connected machine’s database. New sessions start with both switches off. Explicitly disabling either switch persists for later replies. Old executions without recorded settings return no preference; no historical permission or global setting is inferred.
- New-session IDs are recorded from the wrapper’s existing structured thread event. Operator-only settings reads use the existing authenticated executions route, including through the account relay. No credentials or browser-local preferences were added, and no Codex argument semantics changed.
- **57 automated tests**, production/site builds, distribution verification and desktop/mobile browser suites pass. Coverage includes new-session settings capture, separate sessions, explicit off, retrieval beyond the 40 most recent runs, restart persistence, authentication, and a failed settings lookup retaining the draft and blocking button/keyboard submission until retry succeeds.
- The account browser checks create a task with both flags, reload, send a reply without reopening settings and verify both actual child arguments. A subsequent reply disables both switches and selects read-only; another reload preserves those choices, while a new session still has both switches off. Worker/D1/WebSocket/backend transport is real local software; Codex and GitHub are fixtures. Screenshot: `artifacts/reply-settings-mobile.png`. No model task or production OAuth check was needed for this preference change.
- The installed PC service was left running on 0.6.2 because its execution records and collector spool showed an active Codex run. Apply 0.6.3 after that run ends. No user task was resumed, restarted or modified during verification; no Cloudflare or Nextcloud changes were made.

## Done and Reopen (version 0.6.2, 2026-09-17)

- Task cards and details offer **Done** after the Codex run ends. It moves the task to Finished; **Reopen** returns it to Active without launching Codex. Outcomes, validation, milestones, messages and Codex activity timestamps are preserved. The timeline records the user's action separately from model progress.
- Operator authentication, original-machine ownership, sequence checks and the collector's active-run lock protect the action. A pending resume also blocks Done before its child process reports a task ID. Review events use the collector's durable sequence and request receipts, so duplicate delivery, a lost response, restart or retry cannot apply an old Done action over newer activity.
- **56 automated tests**, production/site builds, distribution checks and desktop/mobile browser suites pass. Tests cover authentication, cross-account denial, stale snapshots, active/pending runs, duplicate request IDs, restart recovery and later Codex activity reopening a completed task. No new Codex run was needed for this dashboard-state change.
- Browser checks exercise Done, reload persistence and Reopen through the actual local Worker/D1/WebSocket/backend/spool path from a phone-sized browser, then repeat through desktop task details. Reopen does not add a Codex execution. GitHub and Codex remain fixtures in these checks; production OAuth and Cloudflare connectivity are not claimed. Screenshots: `artifacts/done-mobile.png` and `artifacts/done-desktop.png`. Healthy remote polling no longer displays an interrupted-connection banner.
- The idle installed service and collector were updated to **0.6.2** after checking both execution records and collector run locks. All five stored task records and both private configuration files were preserved. Health and authenticated review capability checks pass. A private runtime backup was saved under `~/.local/share/codex-status/backups/`; no real task was marked done during verification. Both the PC service and hosted relay need the new version for remote review actions. No Cloudflare deployment or Nextcloud change was made.

## Session names, Markdown and resume startup (version 0.6.1, 2026-09-16)

- Empty title fields previously produced identical `Codex task` cards; saved previews could also include the appended reporting instructions. New task names use the original prompt's first nonempty line after redaction, and explicit titles are preserved. Existing generic cards use linked session metadata as a display fallback. Native sessions and historical task events are not renamed or rewritten.
- User/assistant messages and task details render Markdown with headings, lists, tables, task lists and code blocks. Overview previews keep inline formatting within the existing fixed card layout; parsing is memoized and the preview input is bounded. Commands, output and diagnostics remain text. Tests exercise HTML/script strings, unsafe links, automatic image blocking, desktop/mobile layout and pagination. The two Markdown packages are build dependencies and do not expand the installed backend's production dependencies.
- The reported resume failed Codex's Git check in `/home/lue/agent-ws`. The browser now exposes an opt-in **Allow this run outside a Git repository** setting, independently of sandbox bypass. The wrapper positions `--skip-git-repo-check` correctly for new/resume. It changes neither global trust configuration nor the working folder's Git metadata.
- A monitor task ID was allocated before Codex's startup check, so the old reply form could close early or lock a failed draft. Execution records now distinguish native `turn.started` from monitor creation. Failed startup keeps the draft/settings editable with a fresh retry ID, including when a task ID already exists. Late polling responses cannot overwrite a newer attempt.
- **53 automated tests**, production/site builds, distribution checks and desktop/mobile browser suites pass. The browser regression holds a monitored request in startup, then delivers the exact Git-check failure, verifies draft recovery, selects the opt-in setting and retries without enabling sandbox bypass. Screenshots include `markdown-history-desktop.png`, `session-history-mobile.png`, and `non-git-resume-retry.png` in `artifacts/`.
- **Real Codex verification:** `npm run test:non-git -- --service-env` used the installed service's `/home/lue/.npm/bin/codex` **0.154.0**, an isolated temporary repository and sibling non-Git folder. A new session succeeded; resume without the override reproduced the Git-check rejection before a turn started; explicit non-Git resume succeeded in the same session and recalled the earlier marker. The read-only sandbox was selected and approval/sandbox bypass was not used. Evidence: `artifacts/non-git-smoke.json`. The user's failed Google Play request was not replayed.
- The idle installed service and collector were updated to **0.6.1**. All four stored task records and private configuration files were preserved byte-for-byte. Authenticated capability/snapshot checks pass, and the dashboard now has zero generic `Codex task` display titles for those records. A private runtime backup was saved before replacement. Live GitHub login remains deferred as requested; its existing fixture regressions pass.

## Account-owned PCs (version 0.6.0, 2026-09-15)

- Production/site builds, **49 automated tests**, the packaged-runtime installation check, and desktop/mobile browser suites pass. `test:site` includes the account browser flow through its existing npm lifecycle hook, so GitHub CI exercises it without a workflow permission change.
- GitHub OAuth state and PKCE are exercised against a fixture provider. Invalid/missing state, callback replay and expired sessions fail; browser sessions are opaque HttpOnly cookies and provider tokens are not persisted. Worker fetch uses manual redirects because Cloudflare's runtime rejects the Node-style `redirect: error` setting; unexpected provider redirects cannot forward credentials.
- Account pairing requires an authenticated claim plus explicit approval by the PC's local operator. Tests reject wrong-owner confirmation, reused/expired codes and unauthenticated local confirmation. An acknowledged cloud approval can be recovered after the PC restarts without duplicating the machine record.
- Two independent users/PCs verify ownership checks for snapshots, sessions, execution and revocation, including after PC and relay restarts. Changing a machine ID cannot cross account boundaries. Tests cover forged agent credentials, concurrent quota enforcement, oversized requests, chunked Unicode responses, persistent transfer quotas and sign-out while a request body is still uploading.
- Existing execution UUIDs still deduplicate submitted tasks and offline commands are not replayed. The remote transport keeps its strict endpoint allowlist, while each PC uses an independent Durable Object. Hidden overview tabs pause their five-second remote refresh; local SSE remains intact.
- The browser test signs in through the fixture OAuth flow, requests account pairing, requires the PC's approval, and opens its dashboard from a phone-sized browser that cannot access the PC directly. New/resume tasks, directory/model/reasoning/bypass settings, refresh, reconnection and local revocation pass. Artifacts include `account-pair-approval.png`, `account-phone-machines.png`, and `remote-phone-dashboard.png` under `artifacts/`.
- The Cloudflare deploy helper passes **dry-run packaging** with a placeholder D1 ID; no remote migrations or uploads run. Real local D1 applies the checked-in account schema in the integration tests. GitHub and Codex in the account checks are fixtures; real OAuth consent/cookies across GitHub and real Cloudflare/mobile-data connectivity remain production checks after owner configuration.
- The installed local service was updated while idle to **0.6.0**. All three task records and both private configuration files were compared before/after and preserved. Authenticated account-pairing capability and health checks pass; no account was enrolled on the user's behalf. A private runtime backup was created under `~/.local/share/codex-status/backups/`.

The first hosted release remains a bounded beta, with Linux installation support and explicit relay trust (TLS, not end-to-end encryption). GitHub OAuth setup, the D1 database/build ID, and runtime OAuth secrets are owner-managed prerequisites documented in [remote-control.md](remote-control.md). The full Docker image remains unverified here; the production Node runtime/archive passed installation tests. No Nextcloud or Cloudflare account configuration was changed.

## Phone remote control (version 0.5.0, 2026-09-14)

- `npm run site:build`, all **42 automated tests**, `test:distribution`, `test:browser`, `test:site`, and the new `test:remote` pass.
- The remote checks run the actual Cloudflare Worker/Durable Object in local Miniflare, a real PC backend, outbound WebSocket, and HTTP/SSE transport. They cover incorrect codes/agent credentials, CSRF/origin checks, route isolation, independent machine grants, changed-machine tab protection, oversized requests, duplicate launches, disconnection without command replay, PC/relay restarts, logout and revocation of an open stream.
- The mobile browser can access only the relay origin; direct PC and local-bridge requests are blocked. It enables access through the PC UI, pairs with a code, refreshes, receives live progress, submits a new task and a session reply, chooses a directory/model/reasoning/bypass, survives a disconnection, and loses access when disabled. The code/cookie is absent from JavaScript-accessible persistent storage. Screenshots: `artifacts/remote-phone-connect.png`, `artifacts/remote-phone-dashboard.png`, `artifacts/remote-pc-setup.png`.
- Codex execution in these new remote tests is a **fixture executable**. The transport is real local software; this is not a production cellular/Cloudflare test or a new model integration smoke test. The earlier real installed-Codex checks below remain applicable to the unchanged execution adapter.
- Wrangler's **dry run** validates the relay bundle, static asset binding, and Durable Object binding. No production Worker deployment, tunnel installation, Cloudflare Access change, or Nextcloud change was made. The existing static configuration stays the default until the owner switches the Cloudflare deploy command.
- The installed local service and collector were upgraded while idle to 0.5.0. Their existing task records and private configurations were compared before/after and preserved. Health and authenticated remote-management checks pass; remote access remains disabled. A private runtime backup was saved under `~/.local/share/codex-status/backups/`.

Remaining production checks: owner configures `wrangler.remote.jsonc` and the runtime enrollment secret in Cloudflare, enrolls the PC, and tests from a phone on mobile data. Optional Access login and real edge behavior/account limits require that deployment. Full Docker image validation remains unverified here (base image is not locally cached); the build stage includes the new Worker type-check sources, and the production Node archive passes its separate installation test. See [the exact setup](remote-control.md).

## Planning without a native plan tool (version 0.4.2, 2026-09-14)

The reported `usage-board` session (created at 09:49 UTC) received the reporting instructions and delivered all 32 events without gaps. Its first progress message explicitly said `update_plan` was unavailable, and it never emitted a plan. The previous instruction allowed prose-only continuation in this case. The completed session was not resumed or replayed for monitoring and no historical milestones were fabricated.

The investigation also found an environment mismatch: the shell resolved `/home/lue/.local/bin/codex` (0.128.0), while the installed user service resolved `/home/lue/.npm/bin/codex` (0.154.0). Earlier native-plan smoke tests established behavior only for the shell runtime, not the installed service. New task events record the actual CLI version, and `npm run test:progress -- --service-env` explicitly uses the running Linux service environment and prints the executable/version without exposing its credentials.

The same Codex model now reports milestones through a strict JSON envelope in assistant progress messages when native planning is unavailable. A fresh run ID scopes each report; only actual assistant messages are eligible. Malformed, oversized, quoted, previous-run, reasoning and command-output packets cannot create plans. Contents are redacted before truncation/upload. The dashboard identifies message-based plans separately from native ones; neither source confirms overall task completion.

**Real service-runtime check:** New and resumed tasks both emitted initial and completed fallback plans on Codex 0.154.0, before commands and after independently checked arithmetic tests. No planning instruction was added to the smoke task itself; only the production wrapper supplied it. Both sources were `message`, the session/task ID was preserved, and state reloaded from SQLite. The check took 86.8 seconds. Evidence: `artifacts/real-progress-service.json`. It used an isolated repository/backend/spool, existing service Codex authentication, and no extra model/key or reporting skill.

A separate read-only research check used the same 0.154.0 service environment and asked Codex to consult its official non-interactive documentation, closer to the reported session's task type. It emitted an initial and completed fallback plan in 49.2 seconds (`artifacts/real-service-research-plan.json`). The user's existing session and project were not replayed or modified.

The 39-test suite covers fallback parsing, provenance, duplicate handling, malformed/oversized reports, old run IDs, quoted examples, reasoning/command exclusion, redaction before truncation and wrapper opt-out. Browser checks cover the fallback source and actual CLI-version display alongside the existing dashboard/reply flows. Real service-runtime checks remain separate from fixtures and CI.

The local service and collector were upgraded to 0.4.2 while idle. Both existing task records and private configuration were preserved exactly; the affected completed task was not backfilled or resumed. All browser and distribution checks passed.

## Compact replies and starting folders (version 0.4.1, 2026-09-14)

Replies now open a compact prompt/Send form with optional Session settings, directly from a Sessions row or an Overview task. Once the launcher registers the task, the form returns to Overview and confirms submission. Validation and early startup failures retain the draft for correction. New tasks focus the visible Start in field and can browse folders on the connected machine. Folder endpoints require operator access and return only bounded directory names/paths; no file contents are read. Missing paths, files and ambiguous relative browser paths are rejected before a launch record is created. Concurrent duplicate submissions remain idempotent across asynchronous folder validation.

The installed CLI's `thread/read` keeps the original directory after a resume with a different `-C`. The launcher now recovers the latest recognized turn-context directory and persists each selected folder in its private spool, so future replies and collector restarts preserve it. The version-gated metadata adapter additionally selects `cwd`; session-log paths and raw contents are still omitted from upload. Explicit per-run working directories are recorded in task events and session summaries.

**Real check:** `npm run test:directories` used Codex 0.128.0, a temporary backend/spool and two isolated Git repositories, one with a space in its path. A new session wrote `pwd` to a relative file in the first repository; a resume with an override wrote it in the second; another resume without an override stayed in the second. Each invocation used a new launcher process, preserved the same session/task and remembered token, and remained Review outcome. The final check took 80.7 seconds and persisted 43 normalized events in `artifacts/real-directories.json`. Temporary repositories and databases were removed.

**Verification:** 35 tests pass, including home/symlink resolution, bounded names-only browsing, authorization, invalid paths, concurrent retries, retries after a folder moves, persisted folder choice and newer Codex context precedence. Desktop/mobile browser checks cover folder navigation/selection, direct replies, collapsed settings, prompt focus, visible Send on a compact phone dialog, automatic return, draft retention after validation/startup errors and compatibility with older services. Browser launches are fixtures; actual Codex directory behavior is verified separately above. The production build and installer/runtime distribution check pass.

The local service and collector were upgraded to 0.4.1 while idle, with a runtime backup. Saved tasks and private configuration were preserved. The installed authenticated UI passed a phone-sized compact-reply check and real folder browsing/selection without submitting work. Cloudflare deployment was not run locally.

## Model and reasoning controls (version 0.4.0, 2026-09-14)

Added model/reasoning controls for new tasks and follow-ups, configured/custom model IDs, per-model reasoning choices, and separate requested/recorded settings in task details. Saved-session catalog entries include the last recorded model/reasoning when available. The read-only App Server client now permits `model/list` and `config/read`; write/control RPCs remain rejected. Only selected model metadata leaves those responses.

The installed 0.128.0 API omits model/reasoning from `thread/read` and exec JSON. Its local `turn_context` records were inspected on isolated smoke sessions and verified to contain `model`, `effort`, and `timestamp`. The adapter reads at most a 2 MiB tail, accepts only the verified session version, caches unchanged files, and excludes pre-run context when recording live task settings. Unknown/unavailable metadata stays unknown. Raw prompts, reasoning, config secrets and log paths are not uploaded by this adapter. This fallback does not subscribe to independently running sessions.

**Real checks:** Codex's catalog omitted the configured `gpt-6-astra` model and advertised `gpt-5.4-mini`, which the current ChatGPT account rejected with HTTP 400. This established why configured/custom choices and visible availability failures are necessary. A successful isolated new/resume smoke then ran `gpt-6-astra` with `low` reasoning and switched the same session/task to `gpt-5.5` with `medium` reasoning. Both requested and recorded values matched. The remembered token, test result and explicit bypass writes were verified; the temporary repository/databases were removed. The successful check took 69.7 seconds and persisted 34 normalized events in `artifacts/real-model-settings.json`. The rejected choice is recorded separately in `artifacts/failed-model-check.json`.

**Automated checks:** 32 tests cover CLI model placement on resume, reasoning/bypass forwarding, operator-only picker access, unsupported known model/effort rejection, config-secret omission, selective/version-gated/bounded metadata reads, stale context rejection, and separate requested/recorded state. Desktop/mobile browser checks verify live settings display without card movement, follow-up prefill, model-specific reasoning options, custom model submission, saved-session resume, older-service capability gating and layout. The installer/archive and packaged production-runtime check passed. Real Codex runs are separate opt-in checks (`npm run test:models`), not fixture or CI claims.

The local service upgrade waited for an active user run to finish, then installed 0.4.0 with a runtime backup. Authentication, model-picker capability, fresh collector heartbeat, saved-session model metadata, persisted tasks and unchanged private configuration were verified. No global Codex settings or Cloudflare deployment were changed.

## Automatic milestone reporting (version 0.3.1, 2026-09-14)

The launcher now adds shared plan/progress instructions to every new/resume prompt by default, including browser launches. This is scoped to the run's stdin prompt; global/project instructions and prompt files are not edited. The instructions request native `update_plan` use before substantive work and updates as milestones finish. An explicit opt-out preserves the original prompt alone. A follow-up clears old plan/outcome/validation from the current card while retaining the timeline. Missing or malformed plans never become invented milestone completion.

**Real integration:** `npm run test:progress` completed with installed Codex 0.128.0 in 78.7 seconds, using a new temporary repository, backend database, collector spool and saved Codex session. The user task prompts did not request planning; only the shared wrapper instruction did. The new task fixed an arithmetic bug and emitted 3 native plan events across 1 milestone. A resume added negative/zero tests in the same session/task and emitted 3 plan events for its new milestone. Both delivered an initial plan and progress before commands, then milestone updates via the authenticated collector into SQLite. The smoke runner independently executed the resulting tests, confirmed the remembered token, and reloaded the persisted task from SQLite. Both tasks remained **Review outcome**, not automatic success. Evidence: `artifacts/real-progress.json` (29 normalized events). Temporary repository/databases were removed; the smoke conversation remains in Codex's local saved history.

**Automated checks:** 29 tests passed, including native plan transitions, duplicate delivery, persisted plan recovery, clearing stale follow-up summaries, malformed/empty plan rejection, missing-plan notices, and actual wrapper new/resume stdin transport against a fixture Codex executable. Browser execution tests also verify that the reporting instruction reaches the launcher. Existing authentication, reconnect, bypass and session-identity checks remain covered. Desktop/mobile browser checks passed live milestone transitions, stable card placement, missing-plan messaging, and follow-up submission. The packaged installer and production runtime check passed. Native planning is verified for the installed CLI; future tool availability and model instruction-following can still affect whether a plan is emitted.

The installed local service and collector were upgraded to 0.3.1 after confirming no active/uncertain runs. Authentication, a fresh collector heartbeat, persisted task data, and unchanged private configuration were verified; both services remained active with zero restarts. The prior runtime was backed up locally. Cloudflare deployment was not run locally.

## Overview follow-up (2026-09-14)

Added direct Follow up actions to Overview task cards and task details. Turns awaiting outcome review remain in Active, so a finished turn does not remove the task from the working view. Follow-up focuses the prompt, reuses the session/directory, and supports Ctrl/Command + Enter; optional title/directory changes are collapsed. Running or foreign-machine tasks cannot be resumed from the action.

Verified with 26 automated tests and desktop/mobile browser checks, including the running-to-review transition without card movement, correct session ID in the submitted request, automatic prompt focus, keyboard submission, and a single dialog when continuing from task details. Browser execution remains mocked in these UI checks.

## Native systemd installation fix (2026-09-14)

A real web2local installation exposed a unit-generation bug: `EnvironmentFile` paths were wrapped in quotes. systemd treated those quotes as part of the path, ignored the files as non-absolute, and restarted both processes without their credentials. The earlier isolated runtime check used Node's `--env-file` option and did not exercise systemd's directive parsing.

The generator now writes literal absolute paths for `EnvironmentFile`, retains argument quoting for `ExecStart`, and verifies that systemd registered both primary environment files before starting services. The distribution check now rejects non-absolute environment paths and checks generated directives with `systemd-analyze` when available.

On the affected machine, the two unit files were backed up and corrected, systemd was reloaded, and both services were restarted successfully. They remained active with zero restarts. An authenticated request from the configured public origin confirmed operator access, a fresh collector heartbeat, and 235 saved sessions. Existing credentials and the browser's pending pairing record were preserved. The source build, distribution regression check, and 24 automated tests passed after the fix.

## Current exec + public-site workflow (version 0.3.0)

The late workflow preference selected `codex exec`, so the interactive prototype was removed. `new`/`run` execute one prompt through JSON mode; `resume SESSION_ID` executes a follow-up prompt through `codex exec resume --json`. The WebSocket/TUI dependency is no longer part of the runtime.

## App Server live input implementation

New and resumed runs now use an App Server connection owned by the monitored runner. Task events are translated from App Server notifications, and the runner forwards authenticated live-input requests to `turn/steer` with the current thread and turn IDs. The dashboard and remote relay expose this action only while the service still controls an active run. Previous `codex exec` runs and independent terminal sessions are not steerable. The production build passes; an end-to-end live Codex run has not yet been checked.

Verified locally:

- **24 automated tests** pass, including new/resume argument positioning, authentication, one-use/origin-bound pairing, CORS/Host checks, operator-only remote execution, duplicate launch IDs, prompts kept off child argv and execution records, and redaction of split startup diagnostics.
- A **real exec new/resume check** completed in approximately **41.4 seconds** with Codex 0.128.0. Both processes exited 0, reused the same session and dashboard task, and preserved the remembered token. Both used the requested bypass flag against a read-only configuration and performed explicit writes to isolated test files outside the repository. Evidence: `artifacts/real-exec-resume.json` (19 monitoring events). The temporary repository/databases were removed; its saved Codex conversation remains in local history.
- The original dashboard browser flow passed: stable cards, pagination, literal log text, task/session views, desktop/mobile layouts, offline/reconnect and logout.
- The **public-site browser check** passed bridge-unavailable guidance, denied installation, a checksum-verified `/handshake` → `/deploy` contract, one-use pairing, cross-origin authenticated SSE and password connection, new/resume forms and bypass selection, and absence of credentials from persistent browser storage. Native bridge execution and Codex runs were mocked in this browser check; actual exec behavior is covered separately.
- The **distribution check** verified installer/archive hashes, the deployment script’s size below web2local’s 1 MiB limit, installation into an isolated temporary prefix, and boot/login of the packaged production runtime without development dependencies. It did not install user services. The runtime archive is approximately 5.8 MiB; the approved bootstrap is under 1 KiB and downloads that pinned archive.
- Cloudflare settings are prepared for a Git-connected static Worker or Pages deployment. No Wrangler login/deploy, public tunnel, native web2local deployment, or Nextcloud change was performed.

Current commands: `npm run site:build`, `npm test`, `npm run test:distribution`, `npm run test:browser`, `npm run test:site`; real Codex checks are opt-in. Public-flow screenshots are `artifacts/public-landing-desktop.png` and `artifacts/public-landing-mobile.png`. Remaining production checks are your Cloudflare/custom-domain route, native web2local approvals on the target machine, and remote HTTPS/SSH connectivity. Docker remains an optional legacy hosting path whose image build was blocked by registry timeouts.

The following records describe earlier checkpoints; they do not change the current exec workflow.

## Interactive sessions and catalog (version 0.2.0)

The interactive wrapper was verified with the actual Codex 0.128.0 TUI in a PTY, an isolated temporary Git repository, a separate collector spool, and a loopback backend. The successful permissions-checked run took **40.2 seconds**:

- Created a new interactive session with `--dangerously-bypass-approvals-and-sandbox` and ran the arithmetic test.
- Confirmed the **App Server’s response**, not only CLI argument forwarding, reported `approvalPolicy=never` and `sandbox.type=dangerFullAccess`.
- Closed the terminal normally, resumed the same Codex session ID with the same flag, and confirmed the same dashboard task was reused.
- Confirmed Codex remembered `MAPLE-42` from the previous turn and returned it after resume.
- Reconfirmed the effective bypass permissions on resume.
- Cataloged **252 saved sessions** through the supported API, across source/provider/archive filters, and read six selected history entries for the smoke session.
- Persisted 15 monitoring events. The task remained `review`, with no invented overall validation result.

Evidence: `artifacts/real-interactive-session.json`. The smoke session is saved in Codex history, while the temporary repository and test databases were removed. No preexisting session was resumed for this test. Failed initial connection probes were resolved by excluding loopback from proxy routing; the final test uses an authenticated local bridge and the user’s actual Codex terminal.

The automated suite now has **20 passing tests**, including new/resume argument handling, duplicate active monitoring claims, same-task resume, catalog pagination beyond 500 sessions, archived/source filtering, anchored history pagination, read-only RPC enforcement, redaction, and ownership/authentication of history jobs. Browser checks additionally passed session-list pagination/search and stored-history pagination on desktop/mobile, including literal script text without execution. Screenshots: `artifacts/sessions-desktop.png` and `artifacts/session-history-mobile.png`.

Stored-history reads are snapshots. Passive liveness of independently launched terminals was not inferred. The installed turn-pagination method can omit items; the verified `thread/read` fallback is bounded to 16 MiB, and larger histories remain an explicit limitation.

After restarting the local application and real collector with the new version, the authenticated Sessions API listed 252 sessions, with 40 on the first page and a continuation cursor. An authenticated browser-style history request then traveled through the running backend → outbound collector polling → local App Server → authenticated result ingestion path and returned six real history entries, including the remembered token. Anonymous catalog access returned 401. Configured credentials were absent from source, documentation and built browser assets. The Docker build was retried for this version and again failed at the Docker Hub metadata request; container runtime verification is still pending.

## Initial exec integration (version 0.1.0)

| Check                                 | Result                                                                                                             |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Installed Codex                       | `codex-cli 0.128.0`; existing ChatGPT login                                                                        |
| Local runtime                         | Node `v24.15.0`, npm `11.12.1`                                                                                     |
| Production frontend/backend build     | Passed TypeScript check, Vite bundle, and backend/collector compilation                                            |
| Automated tests                       | **14 passed**, including real loopback HTTP and disk-backed restart/retry tests                                    |
| Browser                               | Passed in Chromium 153 via Playwright 1.63.0; desktop 1440×1050 and mobile 390×844                                 |
| Real Codex integration                | **Passed** using the installed CLI, actual wrapper, separate daemon, and isolated temporary Git repository/backend |
| Dependency installation/audit         | Exact versions resolved; installation reported zero known vulnerabilities                                          |
| Compose config                        | Production, tunnel profile, and local override validate with `docker compose … config --quiet`                     |
| Docker image build                    | **Blocked before building**: Docker Hub registry metadata request timed out                                        |
| Cloudflare route/Access in production | **Not tested**: no account/server credentials or deployment details supplied                                       |
| Nextcloud navigation                  | Instructions prepared; no installation changes made                                                                |

## Actual Codex events

`npm run test:codex` ran an arithmetic test in a new temporary repository. The final successful check took approximately **26.4 seconds** and ingested **9 events**:

```text
created                 (launcher)
thread                  (real thread.started)
started                 (real turn.started)
progress                (real user-facing agent message)
command                 (real command started)
command                 (real command completed, exit 0)
progress                (real user-facing agent message)
turn-ended              (real turn.completed)
run-ended               (launcher observed process exit 0)
```

The command was `node --test arithmetic.test.cjs`. Codex reported a passing test. The application preserved **Review outcome** and **validation unavailable**; it did not turn a successful command/model turn into confirmed overall completion. The local daemon's authenticated heartbeat was received separately. Raw reasoning, full prompt, and credentials were not uploaded.

Evidence is in the ignored local file `artifacts/real-codex-events.json`. The smoke script removed the temporary repository, backend database, and collector spool. The test used existing Codex authentication and did not resume or inspect any existing sessions.

## Fixture-based and browser checks

Fixtures cover plans, explicit input requests, file changes, failures, oversized/malformed JSONL, secrets, queue overflow, duplicate conflicts, old events, terminal-state recovery, partial acknowledgments, and authentication edge cases. These do not claim those event types were all observed in the real smoke run. Cloudflare tests sign real RSA JWTs with test keys; they verify signature, audience, issuer, expiration, email identity, and separation from collector access. They do not establish a working Cloudflare deployment.

Browser checks sign in, apply large live command updates, verify that task-card position/height stays unchanged, inspect literal `<script>`/`<img>` log contents without executing them, page through 95 synthetic command events, switch task views, search, open/close dialogs, inspect machines/help, simulate browser offline/online, and sign out. There were no browser page errors. The test found and fixed a CSS collision affecting command pagination, and offline detection was strengthened with browser network events plus an SSE watchdog.

Screenshots:

- `artifacts/dashboard-desktop.png`
- `artifacts/dashboard-mobile.png`
- `artifacts/dashboard-details.png`

## Remaining verification

Docker Engine was available, but `docker build` could not fetch `node:24.15.0-bookworm-slim` from `registry-1.docker.io` because the connection timed out. The Dockerfile has not reached its build steps or runtime health check here. Retry the build on a host with working registry access before deployment.

Fill the server and Cloudflare placeholders, build/run the image, confirm the volume and health check, and run the deployment guide's access/SSE checks through the real hostname. Nextcloud linking and backup/restore should be verified against the actual server topology. None of these limitations blocks the tested local Node application.
