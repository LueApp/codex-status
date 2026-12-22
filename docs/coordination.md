# Local conversation coordination

Codex Status coordinates native Codex threads on one service. An enrolled coordinator can also create a fresh worker or integration thread and give it a first assignment. The coordinator (A) plans work, dispatches it, reviews worker claims and records acceptance. An integration participant has worker access. A decides when to involve it and which Git policy to use.

## Update and enroll

1. On the Codex machine, wait for active runs to finish. For an update, pause dispatch in each active group first so queued messages cannot start during installation. In the connected website, open the service version button, choose **Check again**, and verify the offered version. For this release it is **0.33.0**.
2. Select **This service runs on this Linux machine**, then **Check web2local** and **Update with web2local**. Alternatively use the exact installer and port displayed in that panel. The supported installer preserves the private configuration and data and restarts both user services. For an existing installation, the verified, extracted runtime also supports `bash scripts/install-machine.sh` with no arguments to retain both private environment files byte-for-byte. Confirm the installed version in the panel or at `/api/health`, then restore dispatch in groups you paused.
3. Open a monitored task or saved session. **Copy Codex thread ID** copies the native ID. **Copy coordinator reference** adds the connected service, machine, collector and observed directory. A task can show **Not available yet** until Codex supplies its ID.
4. Open the saved session or monitored task you want to use as A. Choose **Configure enrollment** in its header. If the service already has a group, choose **Create a new group**. Verify the native ID, directory, model, and permissions. Close any independent Codex terminal using that thread, confirm exclusive use of this service or its local collector, and choose **Set as coordinator**. A can be the only participant.
5. When a feature session is ready to join, open its details on the same machine and choose **Configure enrollment**. Select the intended group by its coordinator’s title and native thread ID, choose **Worker** or **Integration**, confirm exclusive use, and choose **Add this session**. You can also open A’s enrollment, choose **Add conversations**, select roles by name or native ID, and choose **Add selected conversations**.
6. Choose **Copy session A setup** in the enrollment dialog. Paste it into A on its next ordinary monitored resume. The block includes machine and group identity, native thread IDs, directories, the helper command, and the guide location. A’s compact helper roster updates as participants join. Newly enrolled sessions receive their helper on their next ordinary monitored launch or resume.

Adding members keeps the group identity, prior credentials, paused state, and queued work. Enrollment starts no turns. A service can run multiple independent groups, each with its own coordinator and up to 32 participants. A native thread belongs to one active group at a time. Groups share the service’s execution limit. Pausing or revoking one affects only that group. Upgrading preserves existing memberships, credentials, queued work and reports. **Overview → Manage enrollment** and **Machines → Conversation coordination** also offer group setup and additions. In **All PCs**, use the intended PC’s enrollment button.

Adoption of an existing thread needs a matching local collector binding and a dashboard execution with recorded settings. For a catalog-only session, use **Resume from browser** with an authorized ordinary request, the original directory, and the intended settings. Let the collector synchronize, then open enrollment again. A catalog snapshot cannot establish whether an independent terminal is active.

Enrollment snapshots each participant's directory, model, reasoning effort and service tier when recorded, Git-directory check, sandbox and bypass selection. For a reviewed Dot connection use [per-session workflow permissions](dot-mcp.md#change-one-sessions-permissions) to change access for future automatic work while preserving enrollment. To replace the underlying enrollment settings, drain or cancel obsolete work, revoke the group, run with the new settings, and enroll again. **Revoke group** invalidates its credentials immediately and retires its pending dispatch. Group history remains in the private service database.

### A coordinator and legacy writers sharing one workspace

For a group enrolled before 0.21.0, several writable profiles may refer to the same physical worktree or non-Git project directory. A full-bypass session still participates in workspace ownership checks. An operator can open **Manage enrollment → Hand shared workspace to coordinator** after affected participants finish their work. The service checks pending assignments, native launcher claims, uncertain outcomes, active writers and other groups before recording the handoff. Close independently launched writers yourself.

Manual replies to A and automatic coordinator returns can then use A’s enrolled workspace and permission choices. Reopen the reply form to load the selected settings. Other members’ queued writable turns in the shared directory wait. Give workers distinct prepared worktrees for further writable work. Read-only replies with bypass off remain available. **Release workspace handoff** restores ordinary ownership checks and reply defaults. The handoff and release start zero turns.

The operator endpoint is `POST /api/coordination/workspace` with `{ "action": "claim", "group": "<group UUID>", "coordinator": "<native A thread UUID>", "cwd": "<physical enrolled directory>" }`. Use `"action": "release"` with the same identifiers to undo it. The group view exposes `coordinatorWorkspace`, and the authenticated reply-settings lookup for A exposes `replyWorkspace` and `replySettings`.

#### Let one independent session use the coordinator's exact folder

With service 0.30.0 or later, first finish or inspect outstanding work and close independent writers. Leave the coordinator handoff in place. In **+ New task**, enter the coordinator's exact physical directory. Select **Sandbox → Allow changes inside the project**. Check **Allow this run outside a Git repository** only for a trusted non-Git folder. Select **Temporarily hand this workspace to the new session** and submit the real task when ready. Opening the form or checking the box starts nothing. The new session uses the choices in its own form and receives no group credentials.

The service records the temporary owner in the first execution's reservation transaction. A competing writer is refused. Resume the same native conversation for further edits. Enrolled writable turns in this workspace wait across restarts. Other workspaces and ordinary read-only access remain available. The service cannot control independent terminals or keep an agent with unrestricted access inside the selected directory.

When finished, use **Overview → Manage enrollment → Return workspace to coordinator** on the original machine. This restores the prior owner and allows queued work to continue, subject to existing pause and execution limits. A failed startup can also be returned here. For an unknown result, check the original machine and saved session, then **Release after inspection** only after verifying the old process is gone. The outcome remains unknown. Return the workspace before downgrading to a service without this feature.

The authenticated operator can list handoffs with `GET /api/coordination?workspaces=1`. A writable `POST /api/executions` with `mode: "new"` may include `workspaceHandoff` equal to the selected group UUID. Reuse the identical execution request on a transport retry. The operator group view's `workspaceGuest` gives the first execution, native thread when available and any inspection hold. To hand back, use `POST /api/coordination/workspace` with `action: "return"`, the same group, coordinator and cwd, and `execution` equal to the original guest execution UUID. A stale return cannot release a later owner.


## Find and use a native subagent

In **Overview**, the coordinator card lists its **Native workers**. **Manage enrollment** shows the same workers above **Enrolled participants**. Select a name to read its saved history. The list shows the last saved update and marks archived sessions. It refreshes from the machine’s catalog every minute. Native workers receive follow-ups through their parent. Enrollment controls and automatic assignment delivery apply to the enrolled roster.

Each native worker card shows its latest turn status and **Time remaining**. A completed, failed or interrupted turn shows its end time. Completion describes that turn only. During a monitored turn that uses native workers, the parent’s App Server supplies live running, waiting-for-input and waiting-for-approval states. A saved start without a confirmed end is labeled **Turn started · end unconfirmed**. An older collector or an unreadable turn shows **Status unavailable**.

For an estimate, ask the worker to include a standalone `Time remaining: about 5–10 minutes` line in an ordinary progress update when it can estimate the work. The collector checks up to 48 recent items from the current turn. The dashboard counts down a reported range from the original message timestamp, marks an expired range overdue, and shows **No recent worker estimate** when none was found. An overdue catalog refresh hides the estimate for an open turn. Reading these cards starts zero model turns.

Open **Sessions** on the parent’s machine and search for `subagent`, a worker nickname, its agent path, or the native parent thread ID. **View session** opens saved history and shows the parent thread. The collector uses App Server ancestry queries to discover persisted descendants, including archived ones, on its regular catalog sync. In the parent conversation, ask for the worker by name or agent path and describe the follow-up you want.

For a Codex Status assignment with FIFO delivery, structured reports and acceptance, open **Overview → Manage enrollment** to see A’s enrolled recipients. Ask A to submit the real assignment using the recipient’s native thread ID and an available enrolled workspace. Native subagent discovery is read-only and starts zero turns. A Status-managed creation requires an operator-approved role profile and a prepared directory.

### Runtime logs on the collector machine

Each native worker has a Codex rollout, normally under `~/.codex/sessions/YYYY/MM/DD/rollout-…-<native-thread-id>.jsonl`. Use the worker’s saved history in the dashboard, or locate its original file with `find ~/.codex/sessions -name "*-<native-thread-id>.jsonl"`. Codex Status service and collector diagnostics go to the systemd user journal:

```sh
journalctl --user -u codex-status.service -u codex-status-collector.service --since today
```

The private service setting `DB_PATH` points to the dashboard’s recorded events. The collector’s `SPOOL_PATH` points to its local delivery queue. A project’s own build and validation logs stay at the evidence paths supplied by its worker.

## Connect one Dot project

Follow the [private Dot connection guide](dot-mcp.md). In 0.34.0 the default route sends each brief to **Overview → Review requests** for review before queuing. An enrolled lead can publish an explicit shareable note. Only the note and compact task metadata are intended for the private connection. Keep logs, credentials and local paths out of notes.

```sh
"$coord" dot-context
"$coord" dot-context REQUEST_KEY
"$coord" dot-note REQUEST_KEY < decisions.txt
"$coord" dot-result REQUEST_KEY delegated TASK 1 < note.txt
"$coord" dot-result REQUEST_KEY completed < result.txt
```

After a restart or compaction, list outstanding keys with `dot-context`, then load the specific brief, latest decision and linked revisions by key. Use `dot-context before SEQUENCE` with the returned nextBefore for older entries. Save the current decisions and remaining checks together. Each `dot-note` replaces the previous private checkpoint. Only the coordinator can write these notes. Keep sensitive data out of them.

Use a short shareable result up to 800 characters. Other result states are `blocked`, `question` and `failed`. Each delegation links an assignment to the request key. Later return batches carry the linked keys. On a network-isolated lead, use the equivalent `dot_result` tool when advertised. Worker creation profiles may explicitly select `"reportTransport": "stdio"` to provide a task-bound reporting tool on this App Server. A failed probe withholds the turn.

## Local helper

The executable named `coordinate` lives under `<absolute collector spool path>.coordination/<native thread ID>/<group UUID>/`. Use the quoted absolute path supplied by the dashboard or the current resume, from any working directory. Each executable sets `CODEX_STATUS_COORD_CONFIG` internally and invokes the installed Node helper with a sibling mode-0600 runtime file. The service authenticates the sender against a hash. Prompts, setup blocks and command arguments contain no bearer token.

The helper needs permission to execute the wrapper and Node, read its runtime file and reach the service's loopback HTTP listener. Each enrolled resume runs a read-only probe through Codex App Server's sandboxed `command/exec` using the resumed permissions and directory. An ordinary manual turn shows a setup notice if the probe fails. Automatic work withholds the turn and records the setup failure. Check the local service, file access and permission policy before submitting a new revision. With Codex CLI 0.171.0, read-only and workspace-write permission probes passed with network access enabled and failed with networking disabled. Full access also passed. Keep the selected permissions if that restriction is intentional. Enrollment grants application access among trusted local agents running under one OS user.

Set the shell variable below using **your own absolute helper path** from the setup block or resume. The generated setup block includes a directly runnable read-only command.

```sh
coord='/absolute/path/from/your/enrolled/resume/coordinate'
"$coord" inspect
"$coord" help
"$coord" reports
```

Contract v2 uses the installed `coordinate` executable. The copied block sets `coord` to its absolute path. Use `help` on first use, on a contract change, or after an error.

| Command | Result |
| --- | --- |
| `"$coord" inspect [offset]` | Group, self, coordinator, pause, pending creation count and up to eight participants with current assignment/report, queued count, hold and live controls. Continue at `nextOffset`. Workers see their own state. |
| `"$coord" detail SEQ` | One complete authorized message, including payload, execution, delivery outcome and diagnostic. |
| `"$coord" history [before-sequence]` | Up to 30 full authorized records, newest first. |
| `"$coord" reports [before-sequence]` | Up to 30 reports and execution notices, newest first. |
| `"$coord" reports after SEQ` | Only newer reports and notices, ascending. Start at zero or the last saved sequence. Continue with the returned cursor. |
| `"$coord" profiles` | This group’s operator-approved creation profiles and directory roots, available to A. |

Mutation receipts contain identifiers and state. Keep the sequence for audit. A delivered return includes the report fields, sender, sequence, revision, current revision, superseded flag and acceptance as recorded when the batch was reserved. Read history when investigating or replaying a cursor gap.

### Coordinator commands

Use the native recipient from the setup block. The logical task and its revisions identify the work. Start at revision 1. A follow-up uses the next consecutive revision. The service returns a durable receipt without waiting for capacity, a worker, or a result.

```sh
worker='<enrolled native worker thread ID>'
printf '%s\n' 'Implement the approved change and report the tests and ready commit.' |
  "$coord" submit "$worker" TOR-001 1
printf '%s\n' 'Also cover the empty input case in the approved change.' |
  "$coord" submit "$worker" TOR-001 2
"$coord" cancel TOR-001 2
```

For an existing Dot request, supply `requestKey` to the local coordinator’s `submit` tool. The CLI accepts the same key after the dependency argument. Use an empty string for no dependencies.

```sh
printf '%s\n' 'Check the empty input case.' |
  "$coord" submit "$worker" TOR-002 1 routine '' "$request_key"
```

This call links and notifies Dot in the assignment transaction. Skip a separate delegated note for this submission. Keep the same request key on retries. Existing two-call helpers and `create` can still link through `dot-result`.

Retry the same submission with identical recipient, task, revision and text. A changed instruction needs a new revision. Cancellation applies to queued, undispatched assignments. It cannot undo edits. For an intentional correction to the owned current turn, copy its execution and turn from `inspect`. Generate a request UUID once and keep it across retries.

```sh
correction_id="$(node -p 'crypto.randomUUID()')"
printf '%s\n' 'Correction for the current turn: keep the existing interface.' |
  "$coord" steer "$worker" "$execution" "$turn" "$correction_id"
```

Steering records acknowledgement or an unconfirmed outcome. Inspect an unconfirmed correction before taking further action. The dashboard retains its normal stop control. After its own review, A can explicitly record acceptance of the current dispatched revision with `"$coord" accept TOR-001 1`.

### Worker onboarding text

Use this contract when onboarding a worker. The service includes the actual task, revision, sender, recipient and return-to thread in the assignment.

```text
Work on the task and revision in this assignment using this conversation and its recorded directory. Follow the project's agreed Git policy. Before ending your turn, use your own absolute coordination helper. Submit a short report for this exact task and revision. Use question or blocked if you need input, result for informational work, or ready when you have evidence for A to review. A owns acceptance.
```

Pipe a JSON report on stdin. All fields below are required. Each text field has a maximum of 800 characters. Give a full commit SHA when applicable, otherwise use null. Provide concise test results and artifact references.

```sh
"$coord" report TOR-001 1 <<'JSON'
{
  "status": "result",
  "behavior": "Confirmed the selected thread can report to A.",
  "branch": "none",
  "worktree": "Original working directory",
  "commit": null,
  "tests": "Read-only helper inspection passed.",
  "evidence": "The returned group and native thread matched the assignment.",
  "dependencies": "none",
  "blockers": "none"
}
JSON
```

For [live decisions](dot-mcp.md#when-someone-needs-a-decision), the lead receives a review with the worker's question and an opaque decision reference. Check `dot_context` and prior instructions before asking for input. Use `resolve_question` with the decision reference and an ordered array of answers, or `escalate_question` with that reference if the choice remains unresolved. Continue the original assignment after an answer. Only accept after verifying the worker's result.

Identical reports for a revision return the existing receipt. A worker may report a question and later a different result. Each is routed to the revision it names. A report can outlive its execution or be superseded by a new assignment.

## Approve a profile and create a session

The operator configures grants in `<absolute SPOOL_PATH>.creation-profiles.json`. A standard user-service install uses `~/.local/share/codex-status/collector.sqlite.creation-profiles.json`. Edit the file privately on the service machine with mode 0600, preserving entries for other groups. A grant names one group UUID, profile reference, role, physical directory root and execution settings. Populate the model, reasoning and tier with choices approved for this machine. The example shows the file structure.

```json
{
  "11111111-1111-4111-8111-111111111111": {
    "feature": {
      "role": "worker",
      "root": "/srv/project-worktrees",
      "model": "operator-selected-model",
      "reasoningEffort": "high",
      "serviceTier": "default",
      "sandbox": "workspace-write",
      "bypass": false,
      "skipGitRepoCheck": false
    }
  }
}
```

Use the group from **Copy session A setup**. A profile for integration uses role `integration`. Each request names its profile explicitly. A group without grants can adopt existing conversations. Grants are read again before allocation and before the first turn. Prepare an existing physical directory beneath the approved root. A writable profile requires the Git worktree top level inside that root. Paths through aliases and subdirectories reserve the same worktree. Separate linked worktrees have separate roots. Close independent terminals using a managed worktree. The registry can check service-managed writers and monitored launcher claims.

On 0.34.0, automatic preparation is optional. For a trusted connected Git project with a physical `worktrees` folder under the coordinator root, the local operator can run `node "$bridge" profiles --auto-base FULL_COMMIT_ID` using the [installed bridge](dot-mcp.md). Inspect the selected commit and profile before confirming. Existing profiles stay unchanged. This grants the coordinator permission to start new worker and integration sessions, which can consume plan usage. Leave profiles unconfigured to use only existing workers.

With an approved `workspace-write` profile that pins `autoBase`, A can use `@new` for the directory. Starting in 0.36.0 the service prepares an isolated worktree on a new local `codex-status/<id>` branch at that commit. Before launch it checks the repository, branch, base and clean working tree. A branch name collision or a changed checkout stops preparation. The service leaves existing worktrees alone. Review and retain the resulting work before removing the worktree. Existing profiles without that grant still require a prepared directory.

A can declare up to eight required revisions on submit or create. For example, append `substantial '[{"task":"PARSER","revision":1}]'` after the revision argument. Each prerequisite must be the current accepted and ended revision when submitted and when dispatched. A superseded prerequisite holds dispatch for review. The integration worker must still combine changes, resolve any conflicts and report checks. The service never merges branches on its own.

If the sandbox protects Git metadata, leave edits unstaged. Report changed paths, file checksums and test results. For automatic checkouts the assignment includes local source worktrees in `acceptedSources` for accepted prerequisites created with `@new`. Read the source files without changing them, verify them against the report, and combine them in the integration worktree. Stop on a mismatch. Uncommitted work in another directory is absent from the pinned base unless explicitly brought into the integration worktree.

**Create and assign** with a short task brief and document references. This example uses a preapproved profile and an already prepared worker directory.

```sh
"$coord" profiles
printf '%s\n' 'Implement the parser change in docs/parser-brief.md. Run its specified checks.' |
  "$coord" create parser-worker-01 worker 'Parser implementation' /srv/project-worktrees/parser feature PARSER 1
"$coord" creation parser-worker-01
```

The receipt contains a durable creation key, assignment sequence, execution ID, and `thread: null` while queued. A can finish immediately even on a one-slot machine. Once allocated, `thread` is the native ID for subsequent submissions, visible and copyable in enrollment. Keep the same key, normalized inputs and revision on retry. A change conflicts. The initial assignment reserves its revision once. A helper for a worker or integration participant has no creation authority.

The scheduler uses fresh `thread/start`, persists its returned identity, enrolls it, provisions its scoped helper and probes it under the native permissions. On the same connection it starts the actual assignment. The service supports create-and-assign. In an isolated CLI 0.171.0 check, closing a zero-turn thread left no rollout to resume.

| Creation state | Meaning or action |
| --- | --- |
| `queued` | Initial work and a participant slot are reserved. Group pause and machine capacity apply. |
| `allocating` | The launcher has permission to issue one native allocation. |
| `allocated`, `enrolled` | Identity saved. Enrollment and the permission probe precede inference. |
| `work-authorized` | First inference may have started. Use the execution and assignment detail to check progress. |
| `ended`, `failed`, `stopped` | Initial execution finished. A reviews its report or failure evidence. |
| `needs-setup`, `unavailable` | First work withheld. Inspect the assignment detail. Repair access or restore the recorded thread. |
| `repair-queued`, `recovering` | Setup retry using the original reservation and known native ID when allocated. |
| `uncertain-allocation` | Native allocation may have succeeded. Recovery requires an unambiguous binding to this execution or its spool task. |
| `uncertain-work` | Native turn dispatch was authorized and its outcome is unknown. Inspect before releasing later work. |
| `cancelled`, `revoked` | Queued creation retired. |

After a service restart, use the same key. For example:

```sh
"$coord" creation parser-worker-01
"$coord" detail 42            # replace 42 with the returned assignment seq
"$coord" repair parser-worker-01   # after inspecting and correcting a pre-turn setup failure
```

Use `"$coord" attempts parser-worker-01 [before-attempt]` for archived pre-turn execution attempts, ten per page. The current execution remains available by its original ID.

A verified pre-turn recovery resumes the same native ID. If the saved empty thread cannot resume, it stays held and the execution slot is released. For an ambiguous allocation, repair checks the monitored execution and spool binding. An ambiguous first turn requires inspection of the machine, worker history and artifacts. A crash can separate a native side effect from database persistence. Never issue a fresh key merely to retry an uncertain create.

The helper posts JSON to the loopback-only `POST /api/coordination/agent` endpoint using its enrolled capability. Its create body has `op: "create"`, `key`, `role`, `name`, `cwd`, `profile`, `task`, `revision`, `text`, and optional `reporting`. Targeted lookup uses `{"op":"creation","key":"parser-worker-01"}`. Both derive the group and coordinator from the authenticated sender.

## Reporting modes, compaction and usage

Assignments default to substantial reporting. Append `routine` to `submit THREAD TASK REVISION` or to the create command for a deterministic script or status inquiry. A substantial assignment retains the enabled milestone and progress instructions. A routine assignment requests the result, checks and evidence. The scheduler supplies the concise decision-and-next-action mode for coordinator returns.

For ordinary ready/result messages the scheduler collects for 1.5 seconds from the first queued event, with a 750 ms scheduler tick and the usual capacity/ownership constraints. When a single routine report arrives and a second worker linked to the same Dot request is starting or running, the scheduler can collect both for one review. This delay ends when the peer finishes, another message arrives or the first report reaches 75 seconds. A reported question, blocker or execution notice bypasses this delay. A single live Dot question has its own seven-second collection window only while another worker on that request is starting or running. The second queued return releases that wait. Each decision still requires its own answer or escalation. A queued reminder gets a fresh 30 seconds after any active turn in the coordinator session. Initial delegation, other reviews, compaction and manual resumes count. Stopped and unrelated sessions do not hold the timer. A return batch includes at most 32 messages and 40 KiB of UTF-8 review text, plus the helper path and short launcher guidance. The exact batch freezes after capacity becomes available. For a task and revision, newer routine updates coalesce older undelivered ones. Acceptance and supersession retire unreserved routine returns. Full evidence remains available by sequence. Questions, blockers and execution failures retain their own records.

Codex’s automatic context compaction stays enabled as configured. A can queue an explicit native compaction for itself or a group participant at a task boundary:

```sh
"$coord" compact "$worker" parser-boundary-01
"$coord" detail 57            # replace 57 with the compaction receipt seq
```

Keep the same recipient and key on retry. The request waits for FIFO, the session claim, an available slot and group resume. It calls `thread/compact/start` on the owned, resumed thread. Completion requires a matching native context-compaction event and successful turn completion. Missing confirmation leaves an inspection hold. Submission, completion and status reads create zero acknowledgment turns. Coordination history, queues, acceptance and creation records live in SQLite across compaction.

**Session tokens** shows the native cumulative total and its measurement time in the card tooltip and session details. **Usage by execution** groups raw counters by execution, role and assignment or return batch. A batch has one review wake-up once its native turn starts. Creation setup consumes zero model turns. A failed probe has no model usage reading. The launcher differences a fresh pre-turn cumulative baseline and matching `thread/tokenUsage/updated` snapshots. A fresh native allocation begins at zero. Missing or reset counters display as unknown. Cache is a subset of input and reasoning is a subset of output. Measurements apply through the displayed timestamp. Use comparable subsequent assignments to evaluate the effect of manual compaction, including its own measured usage. The service assigns no price or quota value and adds no automatic compaction trigger.

For a Dot request the service uses the same execution counters to [report usage to Dot](dot-mcp.md#check-token-usage-in-dot). A combined review contributes one execution. A review across requests cannot be attributed exclusively to one request and leaves each total incomplete.

The demo rebuild belongs in the user's project. A can run or delegate its fixed command using immutable feature SHAs, agreed checks and short evidence. An unchanged, previously validated input set and relevant configuration can reuse the prior result.

## Delivery, pause and recovery

- Ordinary messages wait in order for each recipient. Separate threads can execute up to the service's configured capacity. A may end its dispatching turn immediately, including when capacity is one. Waiting reports and execution notices can share one coordinator wake-up.
- **Overview → Manage enrollment** shows recent assignments, execution and return-delivery states, report contents, and explicit acceptance. An ended worker execution without a report queues a missing-report notice. A failure after a report preserves both. A coordinator turn ending never creates a new notification.
- Overview groups enrolled sessions under their coordinator on both the direct dashboard and **All PCs**. Worker and integration cards show the role, current stage, reported time, session tokens and task controls. **Session tokens** is the cumulative total for that Codex conversation. It refreshes when the collector syncs the saved session and shows **Unavailable** until Codex supplies a total. Open **View details** for the full timeline. The default **Active** view includes finished group members alongside open work. Search, location, **Needs attention** and **Finished** show matching sessions. On machines with more than 500 monitored tasks, Overview allocates room for a whole group at its most recent member’s position.
- **Time to worker reports** uses the remaining time reported by each outstanding assignment’s current worker or integration turn. For parallel turns, the latest expected report sets the group estimate. For example, simultaneous estimates of 5–10 and 8–15 minutes give 8–15 minutes. The range counts down from when each worker reported it. Queued work, a request for input, a missing bounded estimate, or an overdue estimate leaves the group ETA unavailable with a reason. A worker can provide a line such as `Time remaining: roughly 5–10 minutes` in an ordinary progress update. The estimate covers assigned work through report arrival. Coordinator review, acceptance and future integration work can take additional time.
- An idle coordinator with outstanding assignments shows **Waiting for workers** in Active. When a report or execution notice is pending delivery, it shows **Worker update queued**. These states suppress the review badge, review alerts, and **Done** action. The dashboard shows the coordinator’s actual turn status when it resumes and returns to ordinary review after its turn ends with no outstanding work. A paused group retains its waiting status.
- **Pause dispatch** preserves queued work and incoming reports. A running turn continues. Use its ordinary **Stop** control for an explicit interruption. **Resume dispatch** resumes the queue.
- Before launch, the service saves the exact input and execution request ID. After restart, undispatched work can reuse that reservation. An execution whose launcher outcome is unknown holds later work for that thread. Inspect the original machine, task timeline, artifacts and working directory. After confirming the old run has ended, choose **Release after inspection** to allow later messages. The original outcome stays unknown. A decides whether to issue a new revision. Code changes across a crash cannot be guaranteed exactly once.
- A failed coordinator wake leaves its report or notice readable with `reports` and in the dashboard. A can inspect it on its next ordinary resume. Service execution should remain on its enrolled machine, collector and loopback address. A group is bounded to 32 participants.

## Optional real smoke test

Select disposable existing A and worker threads whose owner has authorized this status-only check. After enrollment, give A its copied setup block and the instruction below. Use a fresh logical task name if it was previously used.

```text
Use your local helper to submit SMOKE-001 revision 1 to the selected worker's native thread ID. Ask it only to run its own read-only inspect command and report whether its group, thread and directory match. Make no repository changes. Finish your dispatching turn after the receipt. When the report returns, describe the worker's claim.
```

Close the browser after the receipt. Reopen **Overview → Manage enrollment** and check that the original worker ran, its report arrived, A resumed on its original native ID, and no additional wake followed. The fixture suite exercises this sequence without using production conversations.

From a source checkout, run `node --import tsx --test tests/coordination.test.ts` for the isolated fake-Codex scenarios. Run `npm run site:build` followed by `npm run test:browser` for native ID copying and the missing-ID state.

## Fixture measurements for 0.21.0

The same six-report burst and 10,000-character assignment ran against the reviewed 0.20.2 checkout and the 0.21.0 fixture. Sizes are UTF-8 bytes. Response sizes use compact JSON serialization of the returned helper object, excluding terminal formatting.

| Observation | 0.20.2 | 0.21.0 |
| --- | ---: | ---: |
| Coordinator review turns | 2 | 1 |
| Review prompt bytes, summed across turns | 9,232 | 2,376 |
| Assistant reply bytes (fixed fixture reply) | 32 | 16 |
| Default inspect response bytes | 11,324 | 470 |
| Submit receipt bytes | 10,279 | 83 |

The explicit compaction fixture issued one native request with a confirmed completion and zero acknowledgment turns. Its supplied counters advanced from 120 to 132 total tokens, including 8 input and 4 output. The fixture verifies accounting. Real compaction cost and subsequent input savings require comparable native workloads and timestamped measurements.
