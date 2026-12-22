# Codex Status

A public introduction and installer that becomes your private Codex dashboard when you connect a machine. Follow task progress, inspect saved sessions, and run or steer Codex sessions from a computer or phone.

Target website: **https://codex-status.lue-app.com**. Cloudflare deployment is configured by the owner in its dashboard; this repository does not deploy itself.

## Account usage

On a Linux PC with a systemd user session, Node.js 24.15+ (24.x), and a signed-in Codex CLI:

1. Open [Codex Status](https://codex-status.lue-app.com) on that PC. Choose **Install with web2local** and approve the installer, or choose **Download installer**, run `bash ~/Downloads/codex-status-install.sh`, and leave the tab open until it connects.
2. Open **Usage**. **This PC’s Codex account** automatically shows the subscription allowance from the Codex CLI’s existing ChatGPT sign-in. If the CLI is signed out, run `codex login` on this PC as the user running the service and choose ChatGPT. Polling picks up the sign-in.
3. Wait for the first reading. Each card shows the remaining percentage and reset time for every quota window Codex reports. A stale card shows the time of the last successful reading. The service refreshes every three minutes by default, including while the browser is closed.
4. For another subscription, enter an account name, choose **Add account → Sign in**, and enter the device code on the ChatGPT verification page for that account. For these additional accounts, **Use reset** asks for confirmation before spending a reset chance. **Polling and reset settings** lets you adjust the polling interval, low-allowance warning, and optional automatic resets.
5. For a floating Linux monitor, open **Linux desktop mini ball → Enable mini ball** on a direct connection to the installed service. It requires a graphical session and Python 3 with PyQt6. Hover to see quotas, drag the ball to reposition it, or pin the panel. It can refresh usage, use an eligible reset, and show desktop expiry reminders. **Disable mini ball** turns off the viewer and its autostart. Account polling continues.

For everyday work, choose **+ New task** to start a run, **Overview** to follow its progress, and **Sessions** to reopen a conversation. Runs and the automatic usage card use the machine’s regular Codex CLI login. Manage this account’s sign-in and resets in Codex.

Codex Status owns sign-in, quota polling, reset handling, and settings for the accounts you add. It keeps their private homes, caches, and reset journals in `usage/` beside its dashboard database. Removing an account from monitoring retains its saved login on the PC. The Linux mini ball uses the machine’s authenticated Status API. Paired PCs show their readings through **Usage**; account changes and widget setup use a direct connection.

A separate **Usage Watch accounts** section appears only if a previous installation is detected. Those cards display saved readings from that installation. Confirm a fresh reading under **Codex Status accounts** before uninstalling a previous watcher.

## Run summaries

Open a finished run’s **View details → Summarize this run** to generate a suggested title, outcome, changes, checks and next action. Expand an event citation to read the dated excerpt. A summary is advisory and does not rename the task or change its status.

On the service machine, save an OpenAI project API key as the only line in `~/.config/codex-status/openai-summary.key` in an owner-only file (mode `0600`). The service reads it when you generate a summary, so adding or rotating the key needs no restart. For an alternate path or a container-mounted secret, set `CODEX_STATUS_SUMMARY_KEY_FILE` in the service environment. The default model is `gpt-6-luna`; `CODEX_STATUS_SUMMARY_MODEL` accepts a Responses model supporting structured outputs and low reasoning effort.

Opening details loads the local SQLite cache. Pressing the button sends bounded, redacted excerpts from the latest run to the OpenAI Responses API using the project's API billing and `store: false`. These include request and progress text, commands and exit status, file-change paths, and reported checks. The summarizer skips captured command output and earlier runs and does not open workspace files. Incomplete evidence is labeled. Other operators viewing the same task reuse the cached result until its event sequence changes.

## How it works

1. Open the website. With web2local running on the Codex machine, click **Install with web2local** or **Start / connect existing service** and approve the native dialogs.
2. Without web2local, use **Download installer** and the displayed terminal instructions. Keep the tab open for one-use pairing.
3. For access from another PC or phone, sign in with GitHub, connect each PC locally, and approve your account under **Machines → Remote access**. Later, sign in on the other device and select your PC. Use **Rename [PC]** to distinguish devices, or **All PCs overview** to view and control their sessions together without switching dashboards. The owner configures [the account relay](docs/remote-control.md) once; users need no Cloudflare credentials.
4. The connected dashboard shows tasks and all saved sessions. To rename a session from **Overview**, open its card with **View details**, choose **Rename** beside the title, and select **Save name**. Operators can also rename the same session from its **Sessions** card. The name stays searchable across collector refreshes. **New task** and **Resume from browser** submit a single prompt to Codex on that machine.

The public host serves the interface and checksummed downloads. An optional Cloudflare Worker relays authenticated remote dashboard traffic through an outbound connection from the PC. Task databases and Codex execution stay on the PC; the relay can read traffic in transit. web2local handles local installation/start/pairing. [Remote setup, privacy and limits](docs/remote-control.md)

Service **0.13.0+** adds **Open preview** for localhost links in remote responses. View and interact with the source PC's web app in an isolated tab, including forms and live connections. The website owner must first configure a wildcard preview hostname; see [private preview setup and limits](docs/remote-previews.md). Update the PC service only after active runs finish.

## Local development

Requires **Node.js 24.15+ (24.x)** and npm. Codex CLI must already be installed and signed in for actual runs. Dependencies are pinned in `package-lock.json`.

```bash
npm ci
npm run setup:local
npm run build
npm start
```

Open **http://127.0.0.1:4310** and enter `VIEWER_PASSWORD` from the private `.env` file. In another terminal:

```bash
npm run collector -- daemon
```

Setup generates separate random viewer/session/collector credentials without printing them. It refuses to overwrite existing `.env` or `.collector.env`; **skip setup when those files already exist**. To enable browser execution on an older development configuration, set `EXECUTION_ENABLED=1`, `LOCAL_COLLECTOR_ID=local`, and `SPOOL_PATH=./data/collector.sqlite` in `.env`.

The local preview includes five clearly labeled demo tasks. Set `ENABLE_DEMO=0` and choose a fresh database path to start empty; disabling demo does not delete existing rows. `npm run dev` plus `npm run dev:ui` provides backend development and Vite at loopback port 5173.

To preview the public introduction, installer downloads, and connection flow separately:

```bash
npm run site:dev
```

Open **http://127.0.0.1:4320**. Allow that exact origin in the service’s `ALLOWED_ORIGINS` for manual password connection. Fresh setup includes this preview origin and the target public origin. `site:build` produces `site-dist/` for Cloudflare; ordinary `build` produces the private runtime in `dist/` and its UI in `web-dist/`.

## New, resume, and live input

Create a saved session:

```bash
npm run collector -- new --title "My task" --cwd /absolute/path/to/project \
  --prompt-file /absolute/path/to/task.txt \
  -- --dangerously-bypass-approvals-and-sandbox
```

Resume a past session, using the **Codex session ID** from the Sessions page:

```bash
npm run collector -- resume SESSION_ID \
  --prompt-file /absolute/path/to/follow-up.txt \
  -- --dangerously-bypass-approvals-and-sandbox
```

You can use `--prompt "Your instruction"` or piped stdin instead of a prompt file. `run` remains an alias for `new`. Title and objective metadata are optional; unavailable information is labeled accordingly. The full prompt is sent through the App Server protocol, never as a child-process command argument.

For normal permissions, omit the bypass flag and use `-- --sandbox read-only` or `-- --sandbox workspace-write`. The bypass flag also works before the separator as a wrapper option. App Server runs support model/reasoning overrides, sandbox selection, approval/sandbox bypass, non-Git-folder selection, and image inputs. Other native `codex exec` flags are not currently supported by this runner. Use `--cwd` (or `-C`) before `--` for the directory.

Resume requires an explicit saved session UUID and a follow-up prompt; there is no interactive picker. The wrapper reads its stored metadata, restores the saved directory unless `--cwd` is supplied, then resumes the thread through Codex App Server. A session already tracked by this collector reuses its task ID and sequence. The separate dashboard task ID is used by `report`, not by `resume`.

Close another active terminal for that session before resuming. The spool rejects overlapping claims from this wrapper, but cannot establish whether an independently started Codex terminal is still using the same session. Reading a session in the browser never resumes it. No extra OpenAI API key or custom reporting skill is needed.

## Titles, message formatting and non-Git folders

An empty task title uses the first meaningful line of the original prompt. Explicit titles remain available. Saved-session previews omit the launcher’s reporting footer, and older generic task cards use the linked saved-session title when available. This changes dashboard presentation without renaming native Codex sessions or rewriting task events.

Conversation messages and task details render Markdown headings, lists, tables, emphasis, fenced code and Mermaid diagrams. Mermaid source stays available while a diagram loads, when rendering fails, and in a collapsible source view after rendering. Diagrams use strict security settings. Select **Enlarge diagram** to fit a chart to the viewer, inspect it at **100%**, or zoom and scroll. Press **Escape** or **Close** to return to the conversation. Commands, output and diagnostics remain plain text. Raw HTML is not executed, and only HTTP(S), mail and fragment links are clickable; local file paths remain text.

For a local image referenced in a Codex response, select **Show image** to load it from the original machine. Use **Enlarge image** to view it at its original size, zoom, and scroll; press Escape or Close to return to the response. Service **0.12.0+** supports PNG, JPEG, GIF and WebP images up to 4 MiB inside the task or session's recorded working directory. Operator access is required, and the image must still exist and be referenced by the retained response or loaded session history. The service does not fetch external image URLs or automatically load local images. Non-text attachments in the underlying conversation are not collected.

Task details and saved conversations open at the size of the browser window. Use **Reading preferences** on the dashboard to configure **Focus reading for responses**. It applies more spacious, higher-contrast text and a comfortable line width to Codex responses in task details and saved conversations. Existing bold phrases receive a soft highlight to make them easier to find; the original wording and emphasis are unchanged. The preference is on by default and saved in this browser across machines and visits.

Saved conversations and task timelines group each request with all of its Codex replies, commands, file changes and other activity. Exchanges start collapsed, showing the request and latest reply preview. **Expand exchange** opens the whole group in chronological order; **Fold all** / **Expand all** applies to groups. Fold choices survive refreshes and live updates while the details view stays open. **Load older activity** appends saved-history pages to the existing exchange, rather than splitting it into separate cards. Partially loaded exchanges are labeled. Service **0.9.0+** includes the request even when it is on an earlier history page and records a redacted, bounded request with each new monitored run. Older records without a request are labeled explicitly; retention and collection limits still apply.

Each exchange has its own **Bottom** button to open that block at its last loaded Codex activity, including messages, commands, and file changes, skipping turn-end and run-end markers. This works on older blocks as well as the newest one, even when collapsed. While reading an expanded exchange, the sticky **Top**, **Bottom**, and **Fold** controls let you return to that block’s request, jump to its last activity, or collapse it.

If Codex reports `Not inside a trusted directory and --skip-git-repo-check was not specified`, choose a Git project folder or, for a folder you trust, enable **Allow this run outside a Git repository** in the run settings (under **Session settings** for replies). It is off for new sessions and independent of the sandbox/approval bypass. The dashboard remembers your selection for later replies to the same session. The wrapper also accepts `--skip-git-repo-check` before or after its `--` separator for new and resumed runs. No `.git` directory or global trust setting is created automatically.

Failed startup keeps the prompt and settings editable, even when a monitoring task ID was already allocated. A reply closes only when Codex reports that its turn started; uncertain runs still require inspection. The real CLI check is `npm run test:non-git -- --service-env`: it uses isolated temporary folders and a read-only sandbox, reproduces the default rejection, and verifies explicit resume in the same session.

## Browser execution

Use **Desktop notifications: Off** in the connected dashboard to enable PC alerts and approve the browser's notification prompt. Alerts identify the task and machine when a monitored run ends for review, reports completion, stops, fails, or is interrupted. Click an alert to open its task. This preference is saved in this browser; the same control turns it off. Historical tasks and demo tasks do not trigger alerts when connecting, and marking an outcome done does not send a second alert.

Use **Send test notification** after enabling alerts to check desktop delivery without running a job. If the test does not appear, check the site's notification permission, browser/OS notification settings, and Do Not Disturb. Alerts default to Off until you enable them in this browser.

Keep the dashboard tab open and connected. Notifications require browser support and HTTPS or localhost, and browser/OS notification settings must allow delivery. They do not run after the tab closes. With notifications enabled, remote dashboards continue polling while hidden; browser suspension, throttling, or lost connectivity can delay alerts. Service 0.6.7+ records each run's start so a resumed run that starts and ends between snapshots can still alert, even when both snapshots show Review outcome.

On **Overview**, the session with the latest attention action appears first, including across PCs. Starting a follow-up, sending live input, requesting a stop, or reaching **Review outcome** brings that session to the top of the current filters. Commands, progress updates, and collector heartbeats keep the order steady.

Linked task cards show the session’s cumulative total token count when available. Use **Follow up**, or choose **Reply** directly on a **Sessions** row. On wide screens, **Follow up** opens the previous response beside your draft. On smaller screens, **Show response** opens it above the draft. Scroll the response or hide it while typing. When replying from **Sessions**, use **Show conversation** to read the saved exchanges. Press **Ctrl/⌘ + Enter** or **Send reply**; once monitoring registers the run, the form closes and returns to Overview without another confirmation step. Errors keep the reply text available. **Session settings** optionally exposes the folder, model/reasoning and existing permission controls. For a run launched by this App Server based service, use **Send live input** on its task card or details to steer the active Codex turn. Older `codex exec` runs, independent terminal runs, and tasks left uncontrolled by a service restart cannot be steered. **New task** creates a separate session.

To retry a failed or interrupted task, open **Overview → Finished → Retry**. Review the prompt, folder and settings, then select **Retry task**. A retry continues the saved session when available or starts a new one on the same PC. Service **0.28.1+** saves the submitted prompt and upload references on the machine as soon as it accepts a dashboard launch. Failed attempts keep this private retry draft, including failures before Codex creates a session. The service redacts credentials in the saved text. Older attempts use their recorded request when available. If no prompt was recorded, the form shows the task title separately and asks you to enter the prompt.

### Revert a reply or fork a conversation

With service and collector **0.29.0+**, open **View details → Conversation history** or **Sessions → View session**. Choose **Revert / fork** beside the exchange. Newly monitored requests also have this control in the task timeline. Older timeline entries lack native turn IDs, so use Conversation history for those.

- **Revert exchange** removes the selected request, its responses and all later turns from the same Codex conversation and future context. The button shows the number of turns when more than one will be removed. For a dashboard-controlled active turn, **Stop and revert** waits for interruption first. A changed conversation requires a fresh confirmation.
- **Fork before this exchange** creates a separate session ending just before the selected request. **Fork through this exchange** includes it. A fork needs at least one finished turn to keep. The original session remains available.
- Revert and fork-before open the selected request as an editable, unsent text draft. Check for redactions or truncation, reattach files and verify the session and permission settings before sending. Fork-through opens an empty draft. Closing the form discards the draft.

Revert is permanent. Files, executed commands, external effects, usage and retained monitoring records remain. Reverted activity is excluded from the dashboard timeline and task summaries. Live input belongs to the whole turn. Close other clients editing the same thread before reverting. A run owned by a separate launcher must finish there first. Reverting requires persistent paginated Codex history. Legacy sessions offer forks on compatible CLIs. Tested on Codex CLI 0.177.4. These controls require operator access on the owning PC and an updated relay for remote use.

Run `npm run build` and `npm run test:exchanges` to check the browser, service, collector and installed CLI with temporary threads and a loopback model fixture.

On service **0.6.3+**, replies reuse the bypass, non-Git and sandbox choices from the most recent dashboard submission to that session. These choices live in the connected machine’s database and survive browser refreshes, phone connections and service restarts. The compact form shows the choices in use; open **Session settings** to change them, including turning either switch off. New sessions start with both switches off. A failed settings lookup blocks submission with a retry button instead of silently replacing your choices. Older releases and independent CLI runs did not save these dashboard preferences: select them once on the next dashboard reply. The native CLI/global configuration is unchanged.

Use **Attach images or files** or **Attach folder** in a new task or reply, drop files/folders onto the prompt, or paste files/images. Folder paste is handled when the browser exposes directory entries on the clipboard. Some browser/file-manager combinations expose only text paths or no folder data; use **Attach folder** or drag-and-drop in that case. Pasting a path does not transfer its contents. Updated services transfer files separately in 1 MiB chunks and return a copyable `file://` location on the connected machine. Task messages carry upload IDs instead of file data. This location is private to that machine, not a public download link. Folder paths are preserved; empty folders are omitted. Each transfer supports up to 1,000 files totaling 256 MiB, with up to eight transfers per message. Progress and cancellation are available; transient failures retry each chunk safely. After a persistent failure or cancellation, select the files again. Browser reloads do not restore pending selections.

Files are stored privately in `<SPOOL_PATH>.attachments/transfers`. Removed/cancelled transfers are deleted when possible; unused transfers expire after 24 hours. Files referenced by a task remain available for follow-up replies and require manual cleanup when no longer needed. Small PNG, JPEG, WebP, and GIF inputs are also passed as images (up to eight uploaded images, each at most 4 MiB); larger images and other files are supplied by location for Codex to inspect with its tools.

On Linux service **0.8.0+**, copy files or folders normally in your file manager, then press **Ctrl+Shift+V** in a new-task, reply, or live-input prompt to insert their original full paths, one per line. The clipboard reader is included in the existing service and installer; no separate helper installation or service is required. Ordinary text paste and Ctrl+V attachments retain their behavior. Path paste requires operator access and a direct loopback connection to the service on the computer where the files were copied; it is not exposed through the remote account relay. SSH forwarding points to the other computer's service and cannot provide your browser computer's clipboard. Paths reference the original files without uploading them.

The service starts automatically through its existing user-service setup. Clipboard access becomes available after desktop login, including after a reboot; the reader obtains fresh graphical-session settings on demand without restarting active Codex runs. Supported Linux builds include a reader for their build architecture and use the desktop's Wayland data-control or X11 libraries. Unsupported desktops or unavailable clipboard access report an error and preserve your draft. Source builds need a C compiler; installed users do not.

Update both the machine service and remote relay for this upload protocol. Remote account request and byte quotas still apply, including base64 transport overhead: uploads count toward the 2 GiB daily relay quota for each machine, including when a file is within the 256 MiB per-file limit. Older services retain the inline attachment flow (eight files totaling 4 MiB per message).

A paired browser or local password login has operator access. When `EXECUTION_ENABLED=1`, use **New task** to specify a directory on the connected machine and a prompt. Open a saved session and choose **Resume from browser** to continue it. The bypass checkbox is **off by default** and explicitly passes `--dangerously-bypass-approvals-and-sandbox` when selected.

The service launches only the supplied exec wrapper, with a bounded prompt and fixed new/resume options. It exposes no arbitrary shell or Codex RPC proxy. Authentication, exact-origin checks and a custom request header protect execution requests. Request UUIDs make retry delivery idempotent. A service restart marks unfinished launch records **unknown** and never automatically replays them. Up to eight dashboard-launched runs can execute concurrently per service by default. Set `MAX_CONCURRENT_RUNS` to a positive integer in the installed machine's `~/.config/codex-status/service.env` (or `.env` for development) to change the cap; restart only after active runs finish. Excess launches are rejected rather than queued, and the error reports the configured cap. Separately launched terminal sessions and completed tasks awaiting review do not occupy these slots. Inspect task/session history before intentionally resubmitting an uncertain run.

Execution happens on the machine hosting the connected service. A central monitoring-only backend can still receive other collectors, but it does not launch commands on those machines; connect to the machine’s service directly or through its paired account.

### Choose the starting folder

**New task → Start in** requires a project folder on the connected machine. Type its absolute path (or `~/…` on an updated service), or use **Browse folders → Use this folder**. The browser lists folders on the service machine, including when you are visiting from a phone. It can navigate Home/Parent or a typed path; it does not create folders or read file contents. Listing is bounded to 100 folders and 1,000 inspected entries; type a full path to reach a folder outside that listing. Normal Codex repository/workspace checks still apply.

The form shows up to eight recent folders from this browser, connected task history, and saved sessions on the selected machine. Press **Tab** in the working-directory or browser path field to complete a folder name; when several names match, choose from the suggestions. Older services can complete known recent paths; update the machine service to browse and complete other folders. A new folder joins the browser's recent list after a task is accepted.

Replies show the saved folder near the prompt. Open **Session settings** to change it. An untouched reply omits the override and reuses the saved location. Codex 0.128.0 can keep the original folder in thread metadata after an override; the wrapper therefore uses the latest recognized turn location and a durable local record of the last selected folder. The location survives collector restarts. The backend validates existing, accessible directories before accepting a new launch; relative browser paths, files and missing folders receive a clear error. CLI `--cwd` also validates folders and retains relative-path support. Symlinks and home shortcuts resolve on the Codex machine. Acknowledged request retries return their original record even if the folder later moves.

Task/session details show the full reported working directory when available. The collector redacts these paths before upload. Folder browsing and saved-location resolution require operator access on an execution-enabled service; the selected paths are sent in POST bodies, not URLs. Upgrade the machine service for browsing; older services retain manual absolute-path entry.

On Linux service **0.10.1+**, the collector checks the original launcher's process identity before expiring a heartbeat. A launcher that survives system sleep keeps its task and session claim even if the collector wakes first. Exited launchers still become interrupted after their heartbeat expires; recovery never restarts or replays work. Older runs without process identity retain heartbeat-based recovery. The service also rejects a second resume while the same session has a starting or running execution, without appending failed-launch events to the active task. Use live input to steer that run, or wait for it to finish before replying.

## Model and reasoning settings

**New task**, **Follow up**, and **Resume from browser** include model and reasoning selectors. The form reads the connected machine's Codex model catalog and the configuration for the chosen project directory. Configured/saved models remain selectable even when absent from the catalog; **Custom model…** accepts another provider-supported ID. Known models show their advertised reasoning levels. Catalog entries can still be restricted by your Codex account: a real check here found an advertised model that the ChatGPT login rejected. Such failures remain visible; the service never silently changes your selection.

**Codex defaults** sends no override. Follow-up forms prefill recorded settings when the selected task/session has them; you can change either value for the next prompt. Choosing a catalog model selects its advertised default reasoning level. These are per-run CLI overrides: global/project configuration is not written, and already-running turns are not changed.

CLI equivalents (place wrapper options before `--`):

```bash
npm run collector -- new --cwd /absolute/project --prompt-file task.txt \
  --model MODEL_ID --reasoning-effort high
npm run collector -- resume SESSION_ID --prompt-file follow-up.txt \
  --model MODEL_ID --reasoning-effort medium \
  -- --dangerously-bypass-approvals-and-sandbox
```

Model and reasoning flags also work after `--`, including `-m MODEL_ID` and `-c 'model_reasoning_effort="high"'`. The App Server based runner rejects other `codex exec` flags until they have a supported App Server equivalent.

Fast mode is available alongside model and reasoning settings for new tasks and session replies. Choose **Codex defaults** to leave the tier unchanged, **On** to request Fast processing, or **Off** to clear Fast mode and use standard processing. The choice is remembered for replies to the same session. Fast mode may use more credits and remains subject to model/account availability. Requested and recorded tiers appear separately in task details.

Collector runs accept `--service-tier fast` or `--service-tier default` before `--`. The `default` choice clears the App Server service tier with `null`; it is not passed as a Codex service-tier enum. Config flags such as `-c 'service_tier="fast"'` (and the `priority` alias) also work after `--`.

Task cards/details distinguish **requested** overrides from **last recorded** model/reasoning. Saved-session entries show recorded values when available, including their timestamp/source in details. Unknown settings stay unknown; current machine defaults never stand in for an old session's configuration.

On the verified CLI **0.128.0**, `model/list` and `config/read` provide picker/configuration data, but `thread/read` and exec JSON events omit effective model/reasoning. The collector therefore uses a **version-dependent metadata fallback**: a read-only, at-most-2-MiB tail of the saved session file supplied by Codex, selecting only `turn_context` model, effort, working directory, and timestamp. It uploads no prompts, reasoning, commands, or session-log file paths through this reader. It caches unchanged files, rejects stale pre-run context for live tasks, and returns unknown for unsupported versions, unavailable files, or context outside the bound. This is not a live subscription to independent Codex terminals. Upgrade the backend and collectors together (backend first for a central installation), because this release adds normalized settings events. The website checks the service capability before offering model overrides; older services show an update instruction. Finish active runs before using the installer to update the local service.

Use `npm run build && npm run test:models` for the opt-in isolated real new/resume model-and-reasoning check. It uses the existing Codex login; account/model availability applies.

## Saved sessions and live tasks

**Sessions** lists all saved sessions returned by each collector’s Codex storage: CLI, IDE, exec, App Server, subagent and archived sessions. Each row shows the cumulative total token count when available, so you can scan usage without opening the session. Pagination/search/machine/archive filters cover the full catalog, including more than 500 sessions. Metadata refreshes every minute; **Refresh list** reloads the uploaded catalog.

Opening a session requests a bounded stored-history page through the collector. It shows user/assistant text, plans, commands and optional output, and file-change summaries. Page anchors preserve position as new turns arrive. The collector must be online to fetch uncached history. History requests expire after two minutes; responses are cached for ten minutes. Ephemeral/deleted sessions have no saved history to enumerate, and only configured machines/storage roots can be listed.

The **Session information** panel shows cumulative total/input/output/reasoning tokens, cached input tokens and cache reuse, the model context-window limit, and local session file size alongside recorded settings and timestamps. Cached tokens are part of input tokens; reasoning tokens are part of output tokens. Session totals do not represent current context occupancy. The collector reads only the latest validated `token_count` snapshot from an at-most-2-MiB file tail, without summing repeated snapshots or uploading log paths or raw content. Unchanged files are cached. Missing files, absent counters, or usage outside that bound display **Unavailable**. Catalog scans update metrics every minute; **Refresh history** requests a fresh read from the collector. Older services/collectors remain compatible but cannot supply these metrics.

In task details and saved sessions, use **Copy** above a command or script code block. It copies only that block’s code, preserving indentation and internal line breaks, without the surrounding explanation or Markdown fences. The final newline added by Markdown rendering is omitted. Collection limits still apply to truncated replies.

Wrapped App Server runs provide live structured events and accept live input. Sessions started directly in Codex are browsable as **stored snapshots**; history reads do not subscribe to their live events. `notLoaded` in the reader’s App Server never becomes a guessed idle/complete/stuck task status.

### Answering Codex questions

Questions with choices appear directly on the task card and in task details. Select an option or enter your own answer when offered, then select **Send answer**. Blocking questions show **Input requested**. Codex can keep working while an asynchronous question is open. A paired device can answer the same live question.

If a turn ends with an unanswered asynchronous question, select an answer and choose **Prepare follow-up**. Review the draft and select **Send reply** to continue the session. Ordinary response text and older records containing only text remain readable as messages.

This uses the installed Codex App Server’s native question tool. Standalone terminal sessions and stored history have no live dashboard answer channel. Remote answers require the updated PC service and relay.

## Status semantics

| Status                 | Meaning                                                                              |
| ---------------------- | ------------------------------------------------------------------------------------ |
| In progress            | A monitored run/turn started. Silence does not prove it is stuck.                    |
| Input requested        | Explicit input information was provided. Exec has no browser approval/reply channel. |
| Review outcome         | The turn or process ended; overall completion is not confirmed.                      |
| Failed                 | A failed turn or nonzero/unknown process exit was observed.                          |
| Stopped                | The user stopped the Codex run; existing changes are kept.                           |
| Monitoring interrupted | The launcher was interrupted or its local lease expired; execution may be unknown.   |
| Completed              | Completion was explicitly recorded with Done or a local report.                      |

**Stop** on a task card or in task details requests termination of that run. The button shows **Stopping…** until the launcher exits; Codex gets five seconds to terminate before a forced stop. On Linux/macOS, termination targets its process group, including commands in that group. Changes already made are kept. Stopped tasks stay in Active until you click **Done**, and can be followed up when a session ID is available.

Stop requires operator access and is available only for executions launched and still controlled by the current machine service. Tasks launched in another terminal and runs surviving a service restart must be stopped on the machine. Remote stopping requires both the machine service and hosted relay to include this update. A disconnected browser does not cancel a run.

Active includes running work, coordinators waiting for workers or queued returns, input requests, stopped jobs, and turns awaiting outcome review, so they remain available for follow-up. After reviewing an ended run, click **Done** on its card or in task details to move it into **Finished**. **Reopen** moves it back to Active without running Codex. These actions preserve messages, milestones, validation results, elapsed time and task history. They are available to an operator connected to the task’s original machine; running work and unsynchronized updates cannot be marked done. Both the machine service and the hosted relay must be updated for remote use. Needs attention includes input, review, errors/interruption and active tasks without a recent collector heartbeat. Finished distinguishes ended runs from reported completions. Task cards remain stable while bounded command details update separately.

### Automatic plans and progress

Every new task and follow-up launched through this service/wrapper **includes a shared reporting instruction by default**. It asks Codex to publish a short plan before substantive work, update milestones as work finishes, and give concise progress, blocker/input, and final validation messages. Every user-facing reply must reassess time remaining on a standalone line. Once the work is scoped, Codex should give a broad, qualified range from remaining steps and observed checks when evidence supports one, instead of waiting for certainty. If an external wait makes total completion time unknown, it should say why and separately estimate time to the next check it controls when possible. A completed task reports that no time remains. Native `update_plan` is preferred; when unavailable, the same Codex model emits a strict JSON plan envelope in its assistant progress messages. Small tasks can use one milestone. The full instruction is in [progress-instructions.ts](src/collector/progress-instructions.ts).

Task cards and details show the latest `Time remaining:` line from a Codex reply and when it was reported. When total completion time is unknown, they can also show a separate `Next checkpoint in:` estimate. The collector extracts these lines before shortening long messages. It ignores quoted examples, fenced code, user messages and command output. If the next reply omits a line, the corresponding value is cleared; a follow-up also clears the previous run’s assessments. These are Codex’s assessments, not countdowns or verified completion times.

The instruction is added to the initial prompt for that run. It does **not** edit global/project `AGENTS.md`, Codex configuration, or your prompt file. Your original task text is preserved. It applies to browser and CLI new/resume. Live input is a separate user message added to the active turn; it does not change the reporting instruction already sent. There is no extra model, API key, custom skill, or log-summary service.

Codex’s native `todo_list` events or the explicitly requested structured-message fallback supply milestone text and completion flags. Fallback envelopes carry a fresh run ID and must match a strict, bounded schema. Old run IDs, quoted examples, reasoning, command/tool output, and malformed packets cannot become milestones. Task details label the plan source and record the CLI version actually used. The dashboard never fabricates a plan or turns a prose checklist into completion. While waiting it shows **Plan requested · waiting for Codex**. If neither a native nor fallback report arrives, it shows **Milestones not provided**, with an explicit timeline notice. Model instruction-following still applies; unavailable tools no longer require dropping the plan. Demo milestones are synthetic.

On a follow-up, the previous run’s plan and validation remain in the timeline while the card waits for the new run’s reports. An all-complete plan or a successful model turn still leaves the task in **Review outcome**. Validation prose appears in Codex’s messages; the separate validation field requires an explicit local report.

To attach your own workflow preferences to monitored new tasks and replies, save a short UTF-8 file at `~/.config/codex-status/launch-guidance.md` on the collector machine (up to 4096 bytes). The launcher rereads it for each run that requests reporting. Editing or removing it takes effect on the next such run. Its text goes to Codex with the request, so keep credentials out of it. Routine coordination and live steering use their existing prompts.

For a task that must receive only the original prompt, pass `--no-progress-instructions` **before** the `--` separator. To disable the reporting instructions for all launches on a machine, set `CODEX_STATUS_PROGRESS=0` in its `service.env` (browser launches) and `collector.env` (CLI launches). Defaults require no configuration change. Restart the relevant service only after active runs finish. Direct Codex sessions listed through stored history do not receive these instructions automatically.

Run `npm run build && npm run test:progress -- --service-env` for the opt-in real new/resume milestone check against the running Linux user service’s Codex environment. It prints the selected executable/version and uses an isolated repository/backend/spool. Omitting `--service-env` tests the shell environment instead; these can be different installations. Automated fixture checks are part of `npm test`.

Collector heartbeats are independent of task activity: normally every ten seconds, with a 35-second freshness threshold. Browser SSE connectivity is shown independently and reconnects with a persisted snapshot. Elapsed time is wall time from first monitored start to last recorded end; resumed tasks include intervening pauses. The dashboard displays only Codex-reported time assessments and does not infer progress percentages, estimates or success.

Temporary service failures retry automatically while preserving the current session and dashboard state. Returning to the tab or restoring network connectivity triggers another connection attempt, and stale streams are replaced after computer sleep. Account and local-service sessions last up to 30 days and renew during use, at most once per day. Sessions that have already expired still require signing in or pairing again.

After reviewing an outcome, optionally record it locally:

```bash
npm run collector -- report --task DASHBOARD_TASK_UUID \
  --status completed --text "Reviewed and accepted" \
  --validation "Tests passed; mobile flow checked"
```

`report` also accepts `--stage`, `--status running`, or `--status needs_input`. Reports update monitoring data; they do not control Codex. A passing command alone does not imply overall validation.

## Installation, connection and Cloudflare

See [Cloudflare settings](docs/deployment.md) for the exact dashboard values and `codex-status.lue-app.com` custom domain. A public [setup guide](docs/guide.html) is included in the site build so users do not need access to this private repository.

The Linux installer requires Node 24.15+ (24.x), Codex CLI, curl, and a systemd user session. It downloads a SHA-256-verified runtime with production dependencies included, uses no sudo, and preserves existing credentials/configuration. The web2local deployment script stays below its 1 MiB limit. Start/connect pairs a browser and starts stopped services without restarting an active service.

The local dashboard and **All PCs** check each connected service against the published version. A newer version opens the update panel for that PC. On a paired Linux PC with service 0.27.0 or later, click **Install [version] on [PC]** from another computer. The PC verifies the official release and checks that all runs have finished before restarting its service and collector. The panel verifies the installed version after reconnection. For an older service, use the installer on that PC once to enable remote updates. The local update button uses web2local. The panel remains available from the dashboard even when the versions match.

| Location                                       | Contents                                      |
| ---------------------------------------------- | --------------------------------------------- |
| `~/.local/lib/codex-status`                    | Installed runtime                             |
| `~/.config/codex-status/service.env`           | Private server configuration and password     |
| `~/.config/codex-status/collector.env`         | Collector identity/ingestion settings         |
| `~/.local/share/codex-status`                  | SQLite databases and temporary pairing record |
| `~/.config/systemd/user/codex-status*.service` | Independent user services                     |

Network proxy/custom-CA environment settings can be preserved in private `network.env`; OpenAI/dashboard credentials are not copied into it. For custom working directories use an absolute `SPOOL_PATH`. Manual Node runtime startup is documented in the public guide; macOS/Windows installation has not been verified. Windows users can connect through SSH to a Linux service.

For phone access without a shared LAN, use [Remote control with your account](docs/remote-control.md). The owner configures one GitHub OAuth App and Cloudflare D1 database, then uses `npm run deploy:cloudflare` in Cloudflare Builds. Each user pairs their PC with explicit local approval. Remote workspaces poll the selected PCs independently and slow down when idle. Local dashboards use SSE. Version 0.5 shared keys/codes are retired and existing PCs must pair with an account. The static-only deployment remains available.

Direct connections remain available through a private HTTPS service address or an SSH tunnel such as:

```bash
ssh -N -L 14310:127.0.0.1:4310 USER@YOUR_MACHINE
```

Then connect the public page to `http://127.0.0.1:14310`, or open that address directly if the browser blocks public-page access to loopback. Authorize the exact site origin and, for private HTTPS, the service hostname. Browser local-network permission may be required. A bridge on Windows or another computer does not install services on a separate Linux machine.

## Privacy and reliability

Pairing uses a browser-generated random secret held only in memory. Only its SHA-256 and the exact public origin enter the approved script and a private, one-use record, which expires after fifteen minutes. The browser proves possession directly to the service. Installation is not considered successful until authenticated service access works. Cross-origin sessions use renewable bearer tokens kept in tab-scoped session storage so refresh can reconnect; signing out removes them. Saved connections in persistent storage contain addresses/labels, never credentials. Same-origin local login also supports an HttpOnly/SameSite cookie.

Local password/pairing grants operator access. Collector ingestion tokens cannot view or execute. Optional legacy Cloudflare Access mode verifies JWT signatures, issuer, audience and identity; execution additionally requires the email in `OPERATOR_EMAILS`. The public introduction itself contains no secrets and need not be Access-protected. CORS permits only exact approved origins; Host checks protect against DNS rebinding. Public-site-to-Access-protected API cookie flows depend on browser/Access settings; use the private service’s own Access-protected page when needed.

Selected user-facing messages, redacted launch requests (up to 8,000 characters), explicit task metadata, command strings, file paths/kinds and errors are collected. Catalog titles and first-message previews are redacted. Opening stored history uploads selected conversation text. Reasoning, tool arguments/results, non-text attachments, environment dumps and raw diffs are omitted. Command output is off by default (`CAPTURE_OUTPUT=0`).

Redaction runs locally before uploading and before output truncation. It handles common credentials/private keys and known secret environment values. Add tested regex strings through `REDACTION_FILE` (example: `redaction.example.json`). It is best effort: encoded, split, novel or unknown secrets can survive; broad/expensive patterns can lose useful data or slow processing. Inspect representative output before enabling capture. Keep configuration/databases/backups private and outside untrusted project directories where practical.

| Bound                          | Default                                                        |
| ------------------------------ | -------------------------------------------------------------- |
| Exec JSONL line                | 1 MiB; larger events get an omission notice                    |
| Command output                 | Off; opt-in 4,000 characters, configurable up to 8,000         |
| Fallback plan report           | 32 KiB JSON / 50 explicit milestones                           |
| Normalized event               | 64 KiB                                                         |
| Upload batch                   | 50 events / 768 KiB                                            |
| Durable spool                  | 10,000 events / 32 MiB queued JSON; up to 100 undelivered runs |
| Server timeline payloads       | Latest 1,000 sequence positions per task                       |
| Task overview / detail page    | 500 tasks / 40 events                                          |
| Session catalog                | All returned sessions, 40 per browser page                     |
| Stored-history response / page | 16 MiB local read / 40 selected entries, up to 700 KiB         |
| History cache                  | Ten minutes; 100 jobs per collector / 200 total                |

The spool reserves pending creation/latest events and evicts oldest intermediate events at capacity; dropped counts and sequence gaps are visible. UUIDs/sequences persist before upload. Only committed ingestion is acknowledged; duplicate IDs are checked by digest and ownership, and older events cannot overwrite newer summaries. SQLite uses WAL/full synchronization. Retries use bounded backoff/jitter. A wrapper renews its local lease every five seconds; after 45 seconds without it, the daemon reports interruption without resuming/restarting a task. Metadata/deduplication records remain indefinitely; physical SQLite files include index/WAL overhead beyond JSON caps.

### Delivery holds (0.47.0+)

A verified task ownership, creation or event identity conflict rolls back the whole upload. The collector checks the server's rejection against the upload ID, task, event and sequence. It holds only that task in SQLite and picks the next batch from the remaining queue. A mismatch between a local queue key and its event is held before upload. A hold never stops or restarts Codex.

**Machines** shows the hold count after the next heartbeat. On the original PC, a local operator can inspect the task ID, reason and sequence. Check that the collector ID, server, spool and dashboard database belong together. After correcting the underlying mismatch, choose **Retry delivery** for that task. The spool owner can also use these commands with the original collector configuration.

```sh
npm run collector -- status
npm run collector -- retry-delivery --task TASK_UUID --hold BATCH_UUID
```

Use the current `taskId` and `batchId` from the same hold. Retry keeps the original IDs and sequence. A repeated conflict creates a new hold. An unresolved collision needs operator investigation. Never delete or renumber the queued events. Held tasks and sent events awaiting acknowledgment survive restart and count against both queue limits. If only protected rows remain, writes that would exceed capacity fail explicitly. A crashed upload can take up to 30 seconds to become eligible again.

Upgrade the server and all processes sharing a spool together. Older collectors do not honor holds. Older servers still accept uploads but cannot identify the offending event. Untyped conflicts, missing creation, invalid requests, authentication failures, network errors and unknown responses retain the batch for normal retries and can still delay delivery.

## Codex error details and compaction failures

Service **0.7.3+** preserves the App Server's nested error message in the timeline and final failure outcome. Codex's own reconnect attempts appear as notices. A missing compaction endpoint (HTTP 404) stops wrapper retries and reports an instruction to upgrade Codex CLI; transient failures retain bounded retries.

If a run reports `Error running remote compact task: unexpected status 404 Not Found`, check `command -v codex` and `codex --version` on the service's machine. Multiple installations can leave an obsolete executable earlier in the service's `PATH`, even after `npm install -g @openai/codex@latest` updates another installation. Use the current CLI for new runs and the collector. Sessions created with newer paginated history must not be resumed by an older CLI. Finish active runs before changing or restarting services, and preserve private configuration and session history.

## Integration and verification

Earlier verification covered the one-prompt `codex exec` runner. The current runner owns each active thread through a per-run App Server connection; live input uses `turn/steer` with the active turn ID. Catalog/history retain a separate read-only App Server client. The App Server transport and dashboard compile in the production build; live behavior still needs a real Codex runtime check. [App Server protocol](https://github.com/openai/codex/blob/main/codex-rs/app-server-protocol/src/protocol/v2/turn.rs) · [App Server overview](https://learn.chatgpt.com/docs/app-server)

```bash
npm run site:build
npm test
npm run test:distribution
npx playwright install chromium
npm run test:browser
npm run test:site
# Optional real Codex checks; use existing login and normal Codex usage:
npm run test:codex
npm run test:exec-resume
```

Tests cover processing, duplicate delivery, recovery, authentication, pairing, CORS/Host boundaries, operator execution, idempotent launch, session/history pagination, text-only logs, mobile layout, bridge denial/success contracts, and packaged runtime boot. Real exec tests create/resume an isolated session and verify the bypass flag against a read-only configuration. Native web2local approval/deployment and production Cloudflare routing remain deployment checks. Details: [verification record](docs/verification.md).

Docker/Compose remain available for an independent central monitoring service beside Nextcloud. No Nextcloud installation is modified. The Node service and collector also run directly; Docker is not needed for the public website or Linux installer. See the deployment guide for the optional architecture, backup and Nextcloud link settings.

## Coordinating existing Codex conversations

On service 0.19.0 or later, open a saved session or monitored task and choose **Configure enrollment**. For a separate coordinator, choose **Create a new group**, then **Set as coordinator**. Each native thread belongs to one active group at a time. Add feature sessions later from their own details by selecting their coordinator and choosing **Add this session**, or use **Add conversations** from the coordinator’s enrollment. **Overview → Manage enrollment** also provides the group controls for the selected machine. The coordinator can queue assignments and receive worker reports while the browser is closed. Starting with service 0.20.0, Overview groups each coordinator with compact worker and integration cards. An idle coordinator shows the time to its outstanding reports when each assigned turn has supplied a current estimate. Service 0.21.0 adds scoped create-and-assign with operator-approved role profiles, compact receipts and review batches, per-execution usage, and explicitly queued native compaction. The operator guide includes installation, the participant helper commands, the reporting contract and a status-only smoke test. [Conversation coordination](docs/coordination.md)

On 0.34.0, refresh the private Codex Status plugin once after upgrading. Give your existing Dot an assignment in plain language. The bridge fills in the sole connected project and a stable request key. On the local or paired dashboard, choose **Overview → Review requests** on the Dot card for the intended project and PC. By default, review the full brief and permissions, then approve or decline. With service 0.35.0 you can [enable automatic queuing](docs/dot-mcp.md#queue-assignments-directly-from-dot) for a private sandboxed project. Every caller on the connection can then queue work, while permission changes still need local review. Choose **View requests** to review workers, unfinished work, stop requests and recent coordinator updates. The local operator can change workflow permissions per session and review permission requests from Dot. [Setup and recovery](docs/dot-mcp.md)

On service 0.46.0, Dot can [browse folders and start or resume laptop sessions](docs/dot-mcp.md#start-or-resume-a-standalone-laptop-session) without registering each project. Ask Dot to find an existing session by its visible name. For older or unnamed work, the laptop owner can [preview and share searchable descriptions for one folder](docs/dot-mcp.md#find-a-session-without-its-name-or-id). Sharing is off by default. Enable browsing once on the private connection. Each turn defaults to read-only and can request a higher permission within the local limit. Dot can receive standalone notifications, answer routine questions, and read every page of a result. By default, Dot gives a short summary with the conclusion, checks, token usage and any next step. Ask to see the full reply to get the original text without rerunning the task. Use Codex Status for sensitive questions, full logs and Stop. Delegated assignments still use one enrolled coordinator.
