# Local conversation coordination

Codex Status resumes existing native Codex threads on one service. The coordinator (A) plans work, dispatches it, reviews worker claims and records acceptance. An integration participant has worker access. A decides when to involve it and which Git policy to use.

## Update and enroll

1. On the Codex machine, wait for active runs to finish. For an update, pause dispatch in each active group first so queued messages cannot start during installation. In the connected website, open the service version button, choose **Check again**, and verify the offered version. For this release it is **0.20.2**.
2. Select **This service runs on this Linux machine**, then **Check web2local** and **Update with web2local**. Alternatively use the exact installer and port displayed in that panel. The supported installer preserves the private configuration and data and restarts both user services. Confirm the installed version in the panel or at `/api/health`.
3. Open a monitored task or saved session. **Copy Codex thread ID** copies the native ID. **Copy coordinator reference** adds the connected service, machine, collector and observed directory. A task can show **Not available yet** until Codex supplies its ID.
4. Open the saved session or monitored task you want to use as A. Choose **Configure enrollment** in its header. If the service already has a group, choose **Create a new group**. Verify the native ID, directory, model, and permissions. Close any independent Codex terminal using that thread, confirm exclusive use of this service or its local collector, and choose **Set as coordinator**. A can be the only participant.
5. When a feature session is ready to join, open its details on the same machine and choose **Configure enrollment**. Select the intended group by its coordinator’s title and native thread ID, choose **Worker** or **Integration**, confirm exclusive use, and choose **Add this session**. You can also open A’s enrollment, choose **Add conversations**, select roles by name or native ID, and choose **Add selected conversations**.
6. Choose **Copy session A setup** in the enrollment dialog. Paste it into A on its next ordinary monitored resume. The block includes machine and group identity, native thread IDs, directories, the helper command, and the guide location. A’s helper `inspect` shows new members immediately. Newly enrolled sessions receive their helper on their next ordinary monitored launch or resume.

Adding members keeps the group identity, prior credentials, paused state, and queued work. Enrollment starts no turns. A service can run multiple independent groups, each with its own coordinator and up to 32 participants. A native thread belongs to one active group at a time. Groups share the service’s execution limit. Pausing or revoking one affects only that group. Upgrading preserves existing memberships, credentials, queued work and reports. **Overview → Manage enrollment** and **Machines → Conversation coordination** also offer group setup and additions. In **All PCs**, use the intended PC’s enrollment button.

Each thread needs a matching local collector binding and a dashboard execution with recorded settings. For a catalog-only session, use **Resume from browser** with an authorized ordinary request, the original directory, and the intended settings. Let the collector synchronize, then open enrollment again. A catalog snapshot cannot establish whether an independent terminal is active.

Enrollment snapshots each participant's directory, model, reasoning effort and service tier when recorded, Git-directory check, sandbox and bypass selection. To adopt changed settings, drain or cancel obsolete work, revoke the group, run with the new settings, and enroll again. **Revoke group** invalidates its credentials immediately and retires its pending dispatch. Group history remains in the private service database.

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

`inspect` returns group identity, participant settings, owned current execution/turn controls, and the latest 30 messages. Workers see their own participant and messages. `reports` returns up to 30 result and execution notices, newest first. Pass the oldest returned sequence to read the previous page, for example `"$coord" reports 120`. Reads do not wake another participant.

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

Retry the same submission with identical recipient, task, revision and text. A changed instruction needs a new revision. Cancellation applies to queued, undispatched assignments. It cannot undo edits. For an intentional correction to the owned current turn, copy its execution and turn from `inspect`. Generate a request UUID once and keep it across retries.

```sh
correction_id="$(node -p 'crypto.randomUUID()')"
printf '%s\n' 'Correction for the current turn: keep the existing interface.' |
  "$coord" steer "$worker" "$execution" "$turn" "$correction_id"
```

Steering records acknowledgement or an unconfirmed outcome. Inspect an unconfirmed correction before taking further action. The dashboard retains its normal stop control. After its own review, A can explicitly record acceptance of the current dispatched revision with `"$coord" accept TOR-001 1`.

### Worker onboarding text

A can append this block to a user-authorized assignment. The service includes the actual task, revision, sender, recipient and return-to thread in the assignment.

```text
Work on the task and revision in this assignment using this conversation and its recorded directory. Follow the project's agreed Git policy. Before ending your turn, use your own absolute coordination helper. Run its help command for the contract. Submit a short report for this exact task and revision. Use question or blocked if you need input, result for informational work, or ready when you have evidence for A to review. A owns acceptance.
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

Identical reports for a revision return the existing receipt. A worker may report a question and later a different result. Each is routed to the revision it names. A report can outlive its execution or be superseded by a new assignment.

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
