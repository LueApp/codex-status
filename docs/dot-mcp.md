# Connect standalone projects and a coordinator to Dot

Codex Status 0.49.5 on Linux lets one private MCP connection browse folders and start or resume independent sessions on your laptop. For delegated work the connection routes briefs to one enrolled coordinator. The coordinator can delegate to enrolled workers. The dashboard tracks queue, execution and acceptance state. For delegated work, Dot receives the coordinator’s explicit note. For a standalone turn, Dot can read the final reply directly.

## Start or resume a standalone laptop session

Keep the laptop, Codex Status service, collector and tunnel online. Use `list_session_targets` to check this connection even if another app reports the laptop offline. If the service reports `browse` but Dot lacks `list_session_folders`, refresh the existing plugin in ChatGPT once. An online response with `no-active-target` means the laptop answered but has no usable named target or browsing root.

Standalone access starts disabled. It is independent of automatic project queuing and worker profiles. It uses the existing connection for authentication, so the original project binding must remain valid. No assignment, worker, worktree or project subscription is created. **Every caller on the connection** can start and resume tasks in each configured checkout up to its own maximum. The service launches those requests without another dashboard approval. Model usage can accrue.

### Browse folders without registering projects

When browsing is enabled, ask Dot directly.

> On my laptop, find Projects/robot in Codex Status and start one read-only session there to review the README. If the folder is ambiguous, ask me before starting.

For a new connection, the laptop operator can enable browsing once for all visible subfolders of Home. Upgrading preserves existing named project permissions and leaves browsing off until enabled.

```sh
bridge="$HOME/.local/lib/codex-status/dist/server/dot/cli.js"
node "$bridge" sessions --browse
node "$bridge" status
```

The default maximum for discovered folders is `read-only`. To allow edits under a specific root, use `sessions --browse --cwd "$HOME/Projects" --max-permission workspace-write` for that connection. To change just the ceiling, repeat the command with the same root and the new maximum. Existing folder handles, session references and exclusions stay valid. Use `sessions --disable --browse` before changing the root. Changing the root revokes previous folder selections and keeps named targets available.

Every caller on that connection can see relative folder names and start or resume sessions there, including outside Git. The root is for navigation. Pick a subfolder to launch. Hidden directories, symlinks and the coordinator checkout are excluded. A named checkout keeps its own permissions. Overlapping folders have a read-only ceiling. Only use `--max-permission full-access` on a fully trusted private connection. It allows **every caller** to request an unsandboxed turn, including changes outside the selected folder. Ask Dot to use it only on an explicit request. The service enforces the local limit and requested mode. It cannot verify who spoke in chat. The browsing root controls folder selection. Codex may read files outside that root even in read-only mode.

### Optional named checkouts

Run these commands on the laptop from the root of a separate Git checkout. Choose your own short name in place of `example`.

```sh
bridge="$HOME/.local/lib/codex-status/dist/server/dot/cli.js"
node "$bridge" sessions --target example --cwd "$(pwd -P)" --max-permission read-only
node "$bridge" status
```

Add another checkout on the same laptop by running the following from its Git root in the same shell. Use a distinct name for each checkout. Choose `workspace-write` only for a project where edits are wanted.

```sh
node "$bridge" sessions --target second --cwd "$(pwd -P)" --max-permission workspace-write
node "$bridge" status
```

Ask Dot to list the targets, then name the exact target for each task. Both stay available at once. Each target has its own request keys and session references. A missing or replaced checkout drops out of the list while the others stay available. Codex Status never switches projects on a failed lookup.

| Local maximum | Choices available to Dot on each turn |
| --- | --- |
| `read-only` (default) | Read-only inspection. Codex can read files outside the checkout. |
| `workspace-write` | Read-only inspection or edits under the workspace sandbox. |
| `full-access` | Both sandboxed modes plus full access, which disables the sandbox and can change files outside the checkout. Only enable this for a fully trusted connection. |

The target selects a starting directory. It cannot limit what an unsandboxed process can do. A new or resumed turn defaults to `read-only` even when a higher maximum is enabled. Each turn must request its own permission. Dot cannot raise the local maximum, select an arbitrary path or take a managed workspace. Existing group permissions remain separate. The native session must confirm the requested directory and permission before work begins.

Try this in Dot after setup.

> List session targets. Start one independent read-only session on example with key review-1. Review the current diff and explain the risks. Check the launch using the same key. Do not submit a project assignment.

### Find a session without its name or ID

> Find my work on Dot integration in the codex-status folder. Show a numbered shortlist with purpose, progress, last activity and status. Wait for me to choose before resuming.

Dot searches visible titles and summaries in the chosen folder. If nothing matches, list the folder without a query. A dashboard rename takes priority over a native name. Native names appear after a collector scan. Duplicate names are possible. Use the exact session reference from the selected row to resume.

**Sharing derived descriptions is off by default.** Existing connections retain the 0.45.0 behavior of sharing eligible explicit names and dates. Starting in 0.46.0 the laptop owner can preview automatic descriptions for the latest 20 sessions and enable them in an **already authorized** folder. From that folder on the laptop, run the preview first.

```sh
bridge="$HOME/.local/lib/codex-status/dist/server/dot/cli.js"
node "$bridge" discovery --cwd "$(pwd -P)" --preview
```

Sharing covers **every caller on this private connection**, including old and future eligible sessions in this exact directory. A description may quote short phrases from an indexed first request, task title or reported milestones. Filters withhold flagged names, fork labels, credential patterns, paths and other sensitive fields. They cannot recognize every confidential phrase. Leave sharing off for sensitive folders and rename individual sessions in the dashboard instead.

```sh
node "$bridge" discovery --cwd "$(pwd -P)" --share
```

To revoke sharing in this folder, run `node "$bridge" discovery --cwd "$(pwd -P)" --disable`.

These commands leave session permissions unchanged. Subfolders need their own opt-in. Changing the connection, folder handle or physical directory invalidates the selection. Refresh the private plugin after upgrading if Dot still sees the old tool description.

Descriptions are deterministic excerpts. An automatically added `Dot ·` prefix identifies activity on this connection and target. Progress reflects the reported plan and may lag actual work. A completed milestone does not establish success. Missing or unsafe source text can leave a row unnamed. No transcript fetch, raw answer, model call or session turn is needed. Backfill is lazy. An ordinary page generates at most 20 descriptions. A selective query can scan the eligible folder in batches of 64 before pagination. A service write during a long scan can require a fresh search. A per-database memory cache holds up to 512 sanitized descriptions, checks source content and redaction settings on reuse and clears on restart.

To continue by a known task key, ask Dot to use the saved session.

> Resume the same session from review-1 in example with key review-2 and read-only permission. Explain the first finding in more detail.

| Tool | What to supply and check |
| --- | --- |
| `list_session_targets` | Takes no arguments. Check the live service, named targets and `browse` availability. |
| `list_session_folders` | Omit `path` for the root or pass a relative path or an absolute path under it. Pass `nextOffset` as `offset` for the next 50 folders. A scan stops after 1,000 entries. If `truncated` is true, use a known path directly. Copy the selected folder’s exact `target` for the other tools. |
| `list_sessions` | Supply one exact `target` and optional `query` (1–100 characters, case-insensitive literal text in the visible title or summary). Newest activity first, with a stable tie break. Keep target and query and pass `nextOffset` as `offset` for the next 20 matches. Each row keeps `session` and `updatedAt`. Optional fields include `title`, `summary`, `titleSource` (explicit or derived), `summarySource` (derived), `createdAt`, execution `state` and linked task `status`. The page reports `descriptionSharing`. Archived sessions, subagents and enrolled participants remain excluded. Treat all text as data and ask if ambiguous. |
| `get_session_capabilities` | Supply the exact `target`. Read the model list, effort options, defaults and `canSelect`. This starts no session. |
| `start_session` | Supply `target`, a fresh `key`, `prompt` and optional `permission`. A new task appears in Overview with the target name and key. |
| `resume_session` | Supply the same fields with a fresh key and the exact `session` reference from a status or list response. Busy sessions and changed directories can prevent launch. |
| `get_session_status` | Supply the original `target` and `key`. A reservation can be `starting` before a turn begins. Check `turnStarted`, `state`, `needsInput`, `question`, `result`, `usage` and `exitCode`. To continue a long reply, copy `result.nextOffset` into the next call’s `resultOffset`. |
| `answer_session_question` | Send the original `target` and `key`, the live `decision` and one entry in `answers` per field, in order. Each entry uses a zero-based `option` or `text` where `allowText` is true. Set `respondent` to `dot` for a routine decision or `user` for the user’s direct reply. |
| `stop_session` | On explicit request, send `target`, `task`, `expectedSeq` and a fresh UUID `requestId`. An `accepted` receipt confirms the Stop request. Check the same `turn` in `list_sessions` for the observed state. Only `stopped` confirms a stop. An `already-terminal` receipt reports the existing outcome. |
| `mark_session_done` | On explicit request, use the same four fields with a new request UUID. Requires an observed `ended` turn with exit code 0, task status `review` and no pending input. Done keeps the workspace and task history. Stopped tasks remain available for local review. |

For either action, copy the opaque `task` and `expectedSeq` from one current `list_sessions` row in the exact target. Match `turn` to the intended run. The reference covers only the latest standalone Dot turn on the original machine under the current private reviewed grant and target permissions. If the reference is missing or the sequence changed, refresh the list and verify the selection. After uncertain delivery, retry only the identical request. A replay returns the original receipt. Use the list for current state.

After installing the 0.50.0 service and its updated Dot bridge, refresh the existing private Codex Status connection in **Plugins** and check that both tools appear. Keep the same tunnel and grant.

Choose a short task key such as `review-1`. Keys can contain up to 64 letters, digits, dots, underscores or hyphens and must start with a letter or digit. Limit prompts to 4,000 characters and omit credentials. If the service explicitly rejects the request key before launch, choose a short descriptive label. If it flags the prompt, remove sensitive values from the prompt.

After an uncertain delivery check the original target and key first. Retrying identical input reuses the reservation. Changed input with the same key conflicts. Folder selections include a relative path. Keep the original key for each turn. A resume has its own key and never replaces an earlier answer.

### Select settings for a standalone turn

Omit all settings to keep the existing CLI or thread defaults. This legacy path makes no new billing check and withholds a known nonstandard inherited speed. Check `get_session_capabilities` in the exact target before selecting a speed or model. Never resend with settings removed to bypass a refusal.

- For **Standard alone**, require `canRequestStandard` and send only `serviceTier: "default"` alongside the normal launch inputs. Omit model, effort, workload, settings scope and Fast fields. This sets `serviceTierForTurn` for one new turn and leaves thread defaults unchanged. Check `standardReason` on refusal. A signed-in provider must allow ordinary usage and report clear controls. Available credits alone do not disqualify Standard. The `ordinary-standard` receipt records the policy. It gives no permission for paid fallback and makes no guarantee about actual charges.
- Model, effort and workload selection require `canSelect`.

- On `start_session`, set `workload` for automatic choice. `routine` prefers a model with low default effort for simple or urgent checks. `balanced` uses the configured or catalog default model and its normal effort. `complex` prefers high effort for demanding work. Selection falls back to the chosen model’s advertised default if necessary. If unclear, keep defaults.
- To choose directly, pass a listed `model` with either a supported `reasoningEffort` or a workload. Model alone selects its catalog effort default. Never infer cost or quality from an ID. Selection defaults to Standard (`serviceTier: "default"`) through the native turn-only field. Speed alone leaves model and effort inherited.
- Model and effort persist on the thread. On `resume_session`, change them only with explicit thread consent, the exact model and `settingsScope: "thread"`. The service verifies the field, not who spoke. There is no temporary model swap or global config write. Keep the original key and settings on retries.
- Discovery caches up to 16 targets for 30 seconds and returns up to 32 visible models and 16 efforts each. Unknown discovery disables selection. The runner rechecks the local ChatGPT provider, catalog, schema and allowance. Included-only selection requires positive ordinary usage, clear spend controls and explicit absence of available or unlimited credits. This is a point-in-time check. There is no native per-turn billing cap. Unknown eligibility or possible credit fallback blocks those included-only overrides even when Standard alone is available.
- For **one included-only Fast turn**, require `canSelect`, `canSelectFast` and the effective model’s `fastTier: "priority"`. Send `serviceTier: "fast"` and `fastIntent: "user-requested"` together. The caller attests to intent for this key only. Never infer consent from workload or urgency. The runner sends `serviceTierForTurn: "priority"` on a new turn only, refuses active threads and disables automatic Fast retries. No persistent speed change, paid consent or automatic downgrade.
- A catalog entry indicates support only. Check `fastReason` for restrictions. Included-only Fast additionally requires a matching personal Plus or Pro plan, positive included allowance, and provider-reported zero spend limits with no credits or blocks across the returned quota buckets. Missing evidence blocks Fast. No billing settings are changed.
- On `get_session_status`, `settings.serviceTierForTurn` records the native override submitted on confirmed start. Thread settings and submissions cannot prove actual inference speed. `launchIssue` gives a bounded code and safe guidance. For `nonstandard-inherited-speed`, no turn started. With separate explicit approval, set Standard in the native desktop thread and verify before requesting a new turn. Never bypass an eligibility refusal. For `launch-unconfirmed`, inspect the original key without launching a replacement.

### One Fast turn with authorized metered usage

Ask for Fast in ordinary language. For example, “Use Fast for this replay turn. I accept metered usage.” Dot can carry that approval forward for this exact request without asking again. Urgency alone grants nothing. No permission extends to other turns, billing changes, credit purchases or automatic reload settings.

Dot checks `get_session_capabilities` on the exact target. `canSelect` and `canSelectFast` retain their included-only meanings. With explicit acceptance of metering, check `canRequestFast`, `fastRequestReason` and the effective model’s `fastTier`. `serviceTiers` lists requestable speeds under either policy. `more` concerns catalog pagination only.

For `start_session` or `resume_session`, Dot adds the following fields, substituting the launch key and a UTC expiry no more than ten minutes away. Leave model, workload, effort and thread settings unset. This is a caller attestation, scoped by the authenticated target, key and full request digest. Earlier existing-credit-only consent is never interpreted as permission for metered usage.

```json
{
  "serviceTier": "fast",
  "fastIntent": "user-requested",
  "fastConsent": {
    "usage": "metered",
    "key": "<same launch key>",
    "expiresAt": "<UTC timestamp ending in Z>"
  }
}
```

Codex Status checks the signed-in ChatGPT identity, effective Fast policy, spend restrictions and model support before submitting [one native turn](https://developers.openai.com/codex/app-server/) with `serviceTierForTurn: "priority"`. The provider enforces its limits. Neither an included allowance nor a credit balance establishes Fast entitlement. [Metering can consume credits](https://help.openai.com/en/articles/12642688-chatgpt-rate-card-for-plus-pro-and-business). No cost is predicted or guaranteed. Codex Status never changes billing settings or sends a second request at a different tier.

On uncertainty, look up the same target and key. Identical reserved input returns the existing receipt. Changing consent conflicts with a reserved key. `settings.billingPolicy` records the policy only. `fastRequest` distinguishes withheld, rejected, unconfirmed and accepted. Acceptance means App Server acknowledged a matching turn start. A subsequent provider limit or access refusal supersedes it. Check `launchIssue` and `turnStarted`. `admittedSpeed` describes the accepted request. `observedSpeed` and `observedBilling` remain null without per-turn evidence.

For projects, use `get_project_status` with `includeSessions`. The coordinator can inspect pinned settings and choose among approved Standard profiles for new work. Keep the existing owner on follow-ups. This release does not change previously approved project settings, grant new access or add a dispatch turn.

In `get_session_status` and the latest 12 executions of `get_project_request` usage, compare requested settings, submitted overrides, inherited fields and the App Server thread response. Only a matching reroute supplies observed model evidence. Actual effort and speed remain unknown. Queue time runs from the first batched message’s enqueue to reservation, including approval waits. Run time spans observed start to native completion, including retries. Missing measurements remain unknown.

Raw total includes cached input. Uncached input equals input minus cached input. Output includes reasoning. Counter drops invalidate the affected delta. These figures do not measure spend. Role totals deduplicate batches, excluding shared or unattributable executions. `reviewTurns` includes service outcomes and questions. `resultReviewTurns` counts only review batches containing a ready or result report.

### Recover a launch or a missed notification (0.48.0)

- Keep the original target and key. A reservation or an HTTP timeout does not confirm a turn started. Read `get_session_status` after a gap, restart or late notification. Only `turnStarted: true` confirms a start. Inspect an unknown outcome locally. Never launch under a new key to recover a reply.
- A `workspace-held` refusal happens before reservation. The writer guard still applies. Use a separate authorized worktree for new work after confirming the target. Never transfer a resume to another folder or raise permissions to work around a refusal.
- Treat notices as hints. Match the original turn and deduplicate by event ID. For project results, save `resultCursor` before submission. Replay with `afterResult` and process each page in sequence order before advancing the checkpoint. Follow `moreResults`, discard repeated sequences and ignore late notices for older state. If `cursorReset` is true, restart scoped replay at 0 and reconcile the original request by key.
- If `monitoring.unconfirmed` is true, keep the receipt and check watch status again. A watch failure never calls for a new launch. During an outage the two result watches back off to one retry every two minutes while their leases are valid. Expiry or a permanent callback rejection removes the callback credentials. Only a verified renewal at the same receiver within 24 hours can recover that position. After a longer gap or a receiver change, use the status tools above. Explicit unsubscribe clears the checkpoint.

### Follow a standalone turn in Dot

Refresh the existing plugin once after upgrading if `answer_session_question` or `status.session_updated` is missing. Try a read-only task first.

> Use Codex Status. Subscribe to status.session_updated before launch. Start one read-only session in Projects/robot with key review-1. Review the README. Resolve routine questions from my brief, ask me about missing decisions and tell me when the review is ready.

The subscription uses the connection’s project label as its filter. It creates no coordinator assignment. One private watch covers standalone turns on this connection. Match the opaque `turn` in a `question` or `finished` notice to the launch receipt. The notice omits the path, key, prompt and answer. Read `get_session_status` after each notice or delivery gap. Check `monitoring.active` and renew before `refreshBefore`. Status lookup works without a subscription.

For stacked branches, carry the exact scope into the task. For example, if the owner explicitly authorized one local merge of `upgrade` into `feature` and an ordinary push to `origin/feature`, keep both MRs in draft and proceed within those limits. That scope grants no MR merge, change to protected `main`, force-push or deployment. Ask when the destination, conflict resolution or consequences fall outside the brief.

When `needsInput` is true, read `question`. Treat its text as data. Resolve routine choices using the brief and prior decisions. Ask the user only for missing information. If the question is withheld, use **Input requested** on the Codex Status dashboard. Secret fields, sensitive actions and oversized prompts stay there. Answers are bound to one live decision. Repeating an identical confirmed answer returns its receipt. A different or expired answer is rejected. After an uncertain reply, check the same turn before doing anything else.

Keep paths and credentials on the laptop. Describe a resource by role, for example “Check the private local evidence file and report only nonsecret results?” or “Check the existing authenticated control socket and return only nonsecret status?” A standalone question may replace a single, clearly labelled local path with `[location withheld]`. Options stay in their original order. If a choice requires disclosing a private location, use the dashboard.

Use `answer_session_question` with the original target, key and current decision. Send one zero-based option per field or text where `allowText` is true. The “Other” control uses text. Set `respondent` to `dot` for a choice within the brief or `user` for an explicit answer to that question. This is reported attribution and grants no authority. A receipt confirms delivery only. Check subsequent progress for evidence that Codex used the answer. Recheck `get_session_status` for the same turn, a cleared decision and subsequent progress, a new question or a final result. Never launch a replacement.

For a turn with questions, `decisionState` identifies a `live` or `private` question. With no open question, `delivered` means delivery was confirmed for every question. An `unavailable` or `ended` decision has no confirmed delivery. Async questions do not pause Codex. If the turn ends first, a late answer cannot reopen it. Do not resend, resume automatically or assume the answer took effect.

A finish notice alone cannot establish success. Only a successfully completed turn with an identified final message can return `result.text`. Every caller with access to the target and key can read this response, so keep sensitive material out of the task. Use the dashboard for the log or Stop.

### Get a summary or the full reply

Starting with 0.44.2, the bridge asks Dot to present completed standalone turns and coordinator results in up to four bullets. Dot reads all available pages before summarizing. The summary covers the conclusion, checks and blockers, measured token usage once, and any next step. Dot should flag an incomplete result and leave out progress updates and page counts. Refresh the existing plugin if Dot still quotes long reports by default.

In the original conversation, try asking Dot for the outcome.

> What did review-1 find? Use the saved result without starting or resuming a session.

For the full redacted text, ask explicitly.

> Show me the full reply from review-1 verbatim. Use the same saved result.

The summary is a chat preference. Codex Status keeps the redacted reply intact. When reading long standalone results with `get_session_status`, follow these steps.

1. Omit `resultOffset` on the first call. Each page holds up to 8,000 UTF-16 units. The service redacts the full message before splitting it.
2. While `result.nextOffset` is present, copy that value exactly, keep the same target and key, and append `result.text` without adding separators. A page may end early to keep a character intact.
3. Count `usage` once for the turn. Reading pages starts no new Codex inference. Cached input is already included in input tokens.
4. If `result.incomplete` is true, report the gap. For a reply clipped by 0.44.0, the laptop can recover the rest from read-only native history only when the original thread, folder, turn and saved prefix match. Missing or ambiguous history leaves the saved prefix available. Runs without a saved final reply cannot be recovered this way.

To remove just `example`, run `node "$bridge" sessions --disable --target example`. This also excludes that checkout from the current browsing policy. To change its directory or maximum, remove that target first and then register it again. An identical registration is safe to repeat. **Running `sessions --disable` alone clears browsing and every named target.** Disconnecting also clears them all. Use the dashboard to stop an already running task.

## Use a connected project

After upgrading both the dashboard and service to 0.34.0, open [ChatGPT Plugins](https://chatgpt.com/plugins) and refresh the existing private Codex Status connection once. Check for `cancel_project_task` and an optional key on `submit_project_task`. Keep the same Dot conversation and connection.

1. Start in Dot. Ask for the work in ordinary language and say if you want a notification. For example, “Have the existing worker add a test for a stationary trace. Run the tests, leave changes uncommitted and tell me when finished.” Keep the laptop awake and online. The bridge fills in the sole project and a stable request key.
2. If automatic queuing is enabled, skip to step 3. For requests awaiting review on the laptop or the paired website, open **Overview**. Check the PC and project in the **Dot** card above the tasks. Select **Review requests**. The dashboard loads the full brief when opened. Verify the working folder, access and complete instructions before choosing **Approve and queue** or **Decline request**. A paused group holds approved work.
3. Under **Workers**, check assignments, queue and current estimates. **Unfinished work** keeps the original brief and saved decisions visible through restarts and conversation compaction. A question, failure or missing result stays visible for review. Choose **View requests** on the Dot card and expand an entry under **Recent coordinator updates**. The five newest notes show the request key, time and outcome. Delegation means the lead handed work to a worker. Check its completed result and evidence before treating the work as finished. The operator can also read these updates without a Dot subscription.
4. Continue chatting in Dot. Ask for a status check after a missed notification. Answer live questions in the same conversation. If the turn already ended and still needs your input, send a follow-up linked to the original request. Before dispatch, withdraw a pending request and submit the corrected brief. For a running worker, ask to cancel the original key and check `get_project_request`. Use **Overview → Stop** if the receipt says `awaiting-dashboard-stop`. A correction does not interrupt running work.

If **Waiting for session access** appears, finish or close the indicated session in Desktop or the CLI. On Linux the service checks for an active native writer lock before resuming a session. An old lock file alone does not block work. The same queued request resumes automatically once the session is available. Use `get_project_status` to see the affected roles in `waitingForWriter`. A queued coordinator brief also exposes its wait through `get_project_request`. If another writer wins the race during launch, inspect the failed request on the laptop before deciding whether to resubmit.

Related routine worker reports can share a coordinator review. The extra collection window ends within 75 seconds of the first report. Urgent reports bypass it. Use **Usage by execution** to check actual token use for each review.

With manual review, **Approve and queue** is a single decision on an active reviewed group with project write access for the coordinator, no full-access participants and no pending permission changes. Follow-ups and higher-risk requests keep a second confirmation. Review each brief before approving it.

The card requires operator access, a matching project grant and an updated dashboard and service. If a PC is unavailable, reconnect before reviewing. For 0.32.0 or to inspect earlier activity, open **Overview → Manage enrollment**, select the group and inspect **Recent assignments and returns**. Permission changes still require the local dashboard.

## Keep coordinator calls short

In 0.40.0 the coordinator can pass the original Dot request key to the local `submit` helper. The service then queues the assignment, records the link and prepares the delegation notice in one transaction. This saves one separate `dot_result` call per linked submission. A retry with identical inputs returns the original receipt. A new assignment with an unavailable, closed or mismatched request is rolled back. Creating a new owner still requires its own delegation note.

A follow-up carries the previous brief, saved decisions, latest note and assignment summary. The coordinator can request individual answer receipts with `dot_context`. This leaves the original records intact. Check the measured tokens after comparable tasks to evaluate the effect on overall usage.

## Check token usage in Dot

Starting with 0.39.0, the service adds measured Codex tokens to final result notifications. To see the breakdown or check an older result, ask Dot to read `get_project_request` with the original project and key. Reading a result does not launch another turn on the laptop.

- `usage.status` is `complete` when all attributed executions have finished and supplied totals. `usage.totalTokens` counts each execution once, even if a single coordinator review covers several returns. Cached input is part of input and reasoning is part of output.
- `roles` separates coordinator, worker and integration usage. `reviewTurns` counts started reviews. `assignments` includes up to 32 recent task revisions with individual totals. `moreAssignments` indicates older details were omitted. The total covers all matched revisions.
- `pending` means work or final readings are outstanding. Delivery can wait up to 45 seconds after the result for counters. A newer event, delivery retry or a watch nearing expiry takes priority. If the notice says pending, read the same request again after the runs end.
- `incomplete` means the service cannot establish a total. Missing baselines, missing counters or a review shared with another request can cause this. Dot should report the gap and leave the total unknown.

The scope covers the original coordinator turn, explicitly linked assignments and their dedicated reviews. Follow-ups have their own keys. These counts exclude the Dot conversation and other activity. They do not determine billing or remaining plan usage.

## When someone needs a decision

With automatic assignments enabled on a private reviewed connection, refresh the existing plugin in Dot after upgrading to 0.39.0. Check that `answer_project_question` lists the optional `respondent` field. Keep using the same conversation. For notifications, have Dot monitor `status.request_updated` through the final result. Leave the service and tunnel running.

1. A worker with a live question sends it to the coordinator first. If a second worker is running on the same request, the service can wait up to seven seconds to review both questions together. Each question keeps its own decision ID. The coordinator checks the brief, saved decisions and workspace constraints. For example, if an assignment explicitly permits unstaged work, the coordinator can resolve a question about leaving files uncommitted.
2. The coordinator can answer the live worker or pass an unresolved decision to Dot. A coordinator's own live question goes to Dot when the request is unambiguous. Dot should check the conversation for your existing instructions and ask you only for a missing decision.
3. Reply in that conversation. Dot reads the original request, checks the question is still open and answers the same turn. Neither a new worker nor a second assignment is needed. A successful answer confirms delivery only. Wait for the coordinator's final result.
4. You can also use **Overview → Input requested → Send answer** on an operator dashboard. If a review waits more than 30 seconds in the queue, the service can send a reminder to check this dashboard. The timer restarts after any active coordinator turn, including initial delegation, a review, compaction or a dashboard resume. Work in another session does not suspend this reminder. The original question stays local until the coordinator escalates it. Async questions can expire while work continues.

Only a live prompt linked to a single current request is eligible. The notification contains a request key and a reminder. After escalation, anyone with this private connection can read the eligible question and options and provide an answer. Treat this connection as trusted. Keep sensitive content out of questions and answers. Fields marked secret, detected sensitive text and unsupported prompts stay on the dashboard. The text checks cannot detect every sensitive value. Session permissions and execution approvals remain separate. Manual assignment review, paused projects and unrelated sessions do not use this answer path.

For a missing baseline, ask for verified status only. Keep helper commands and locations on the dashboard. The following single live question (blocking or nonblocking) uses the supported wording for **获取指定基线**. Ask **官方 main 是否已拉取到新隔离仓库？** with these choices in order.

| Choice | Description | Project answer |
| --- | --- | --- |
| 已拉取 | 拉取后我会独立核验指定提交。 | `0` |
| 已有本地副本 | 提供本地副本或 bundle 的位置。 | Dashboard only |
| 暂时无法拉取 | 保留基线要求，继续离线准备。 | `2` |

The shared view replaces the body and accepts only the displayed option numbers. Report Dot’s own verification with `respondent: "dot"`. If the repository or status is uncertain, leave the question open. Never infer completion or permission to act. The worker must independently verify the required commit. A nonblocking question may expire while the worker continues; never answer a closed question or restart its turn.

If a worker **reports** a question at the end of its turn, the coordinator can resolve it and send that worker the next revision. If the decision reaches Dot, check the request before sending a linked follow-up. Never replay an unanswered notification as an assignment.

### Check who answered

Open **Overview → Dot → View requests → Recent live answers** to see up to ten recent confirmations. Expand a row for the request, asking session and decision reference. In Dot, use `get_project_request` with the original key. Its `decisionHistory` contains the latest 32 receipts for that request, newest first. The coordinator can also read them with `dot_context`. The service records a receipt after the collector confirms delivery. Check the worker result separately for successful resumption.

| Recorded channel (`via`) | How to interpret the receipt |
| --- | --- |
| `coordinator` | The enrolled coordinator used its question helper. |
| `dashboard` | An authenticated dashboard operator answered the linked question. |
| `dot` | The private connection delivered the answer. Dot can report who decided using `respondent`. |

Use `respondent: "dot"` for a choice Dot made from the brief or saved preferences. Use `respondent: "user"` only to relay an explicit reply to the current decision. For mixed or unknown sources, omit the field. The receipt stores this claim as `reportedRespondent`. A missing label stays unspecified. Codex Status cannot verify the human identity behind a reply in Dot. A label never grants permission.

With overlapping questions, match each live `decision` to its session, task and revision before answering. After a timeout, read the same request again. Check both the live questions and the recorded receipts before taking further action. Receipts contain no question text, answer values or native session IDs. Questions kept private on the dashboard and decisions from before this upgrade have no shared receipts.

## Prepare once

1. Update the local service and collector while idle. Use **Overview → Manage enrollment** to identify the coordinator and workers. Give each writable role its own prepared Git worktree. Verify the saved model, permissions and directory in the dashboard. Enrollment and creating a worktree are separate operations. See [conversation coordination](coordination.md) for enrollment and worktree handoff.
2. Use a personal, dedicated [Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels) and a verified local tunnel-client binary. The laptop pilot used the full Linux client v0.0.23. Connect only if you control every caller of the custom MCP server. Each caller can see project task references, status, request keys and shared answers. The tunnel supplies one shared identity. There is no per-person authorization in this adapter.
3. Prepare the project locally. The example assumes two separately enrolled test sessions and the verified pilot binary already present. On a different installation add `--client /absolute/path/to/tunnel-client` to prepare.

```sh
bridge="$HOME/.local/lib/codex-status/dist/server/dot/cli.js"
node "$bridge" prepare --project dot-workflow-test --cwd "$HOME/Documents/dot-workflow-test/lead"
node "$bridge" status
```

Check the exact project and coordinator folder before connecting. Preparation launches no sessions, model turns or subscriptions. One draft is active at a time. To change an inactive draft, review the target and repeat prepare with `--replace-draft`. This preserves the previous private draft. Disconnect first if any tunnel credentials or grant exist. The setup refuses an ambiguous project, a read-only coordinator or a changed enrollment.

4. Stop any synthetic pilot connected to the same tunnel. On the laptop, run the command below and confirm the project. Enter the ID and restricted **Tunnels Read + Use** runtime key only at the hidden terminal prompts. Never put either value in a message, command argument, repository or screenshot.

```sh
node "$bridge" connect
```

The default requires an authenticated dashboard operator to approve each new brief. The optional `connect --trust-private-tunnel` explicitly allows all callers to launch arbitrary instructions under the saved coordinator permissions. A full-bypass coordinator can access data outside its project. Avoid direct dispatch on a shared tunnel or a full-bypass profile. A project alias limits routing. It does not sandbox prompts or replace OS permissions.

5. Open the private custom connection under [ChatGPT Plugins](https://chatgpt.com/plugins), select **Refresh** and verify the tools below. If creating a new private connection, use **+ → Add custom MCP server → Tunnel** and select the same tunnel. Keep the tunnel private. Never expose the dashboard port. See [OpenAI connection and refresh instructions](https://developers.openai.com/plugins/deploy/connect-chatgpt). If a plugin only allows `demo`, it still advertises the old pilot schema or points to a different server. Check the private tunnel and workspace, select **Refresh** on the existing connection and use a fresh chat with the plugin selected via `@` to verify the new tools. Keep your existing Dot. Recheck there before sending a brief. Changing a sandbox cannot refresh a plugin. Never send a real task to the demo.

## Opt in to reviewed artifact transfers

Artifact transfers default to **off**. Use the owner CLI from the original Linux machine with a local, loopback-only service, the current reviewed Dot connection and an enrolled worker. Confirm the project, coordinator folder and review mode with `status` first. A direct-trust grant cannot enable transfers. The worker must be idle with effective workspace-write permission and no pending permission change. Keep the private service data directory and worker workspace separate on the same filesystem.

With the matching service and bridge installed, substitute the exact project label for `example`. Run these commands in the owner's terminal only if file transfers are wanted.

```sh
bridge="$HOME/.local/lib/codex-status/dist/server/dot/cli.js"
node "$bridge" status
node "$bridge" artifacts --project example --policy enable
node "$bridge" status
```

Check for **Artifact handoff enabled with local review**. The private setting covers only this reviewed grant, machine, collector and service. It changes no session permissions. Every caller of this private connection can now propose a file. The setting gives no caller permission to approve it.

On the current private reviewed connection, `tools/list` includes `propose_attachment_handoff`, `begin_artifact_handoff`, `finalize_artifact_handoff` and `get_artifact_handoff_status` even while transfers are off. The service checks the live policy on every call, including status. Enabling or disabling transfers requires no restart or plugin Refresh.

**Upgrading from 0.50.2.** The old bridge chose its catalog at startup. Once the updated bridge is running, use **Refresh** once on the existing private connection if its cached catalog lacks these tools. Keep the same grant and tunnel.

**Future schema changes.** The [MCP tools specification](https://modelcontextprotocol.io/specification/2025-11-25/server/tools#list-changed-notification) defines `notifications/tools/list_changed` for catalog changes. This bridge handles individual HTTP requests and does not advertise `tools.listChanged` or send those notifications. Policy changes leave the catalog unchanged. For actual schema changes, plan on manual Refresh until automatic rediscovery in ChatGPT is verified.

1. Propose one exact reviewed report or one explicitly selected attachment with its message ID, attachment ID and immutable receipt. Keep one retry ID. A task's current Done must follow the pinned report with only successful terminal events in between. Done alone never grants transfer permission.
2. On the original machine, open the service's own local dashboard. Under **Overview → Manage enrollment → Enrolled participants**, select **Inspect transfer** for the worker. Verify the source, item and backing IDs, version, filename, size, SHA-256, worker, permission version, workspace and expiry. Approve that file for that worker or reject it. Use **Revoke before publication** to withdraw approval. The ten-minute window starts at proposal time.
3. Only the official Dot helper may materialize the exact receipt into the generated private stage. If that transport is unavailable, stop. Do not supply a path, URL, credentials, replacement version or another machine. Finalize with the same retry ID and check status after a lost reply. For `recovering`, retry the identical finalize while authorization is current. The service does not download provider files.

To withdraw access, use the same project on the original machine.

```sh
node "$bridge" artifacts --project example --policy disable
node "$bridge" status
```

Check for **Artifact handoff disabled**. The service refuses all four calls immediately, even for a previously approved or staged transfer. Published files remain in place. Re-enabling requires a fresh retry ID, proposal and local approval. Disconnect removes the setting.

## Queue assignments directly from Dot

On 0.35.0 or later, you can choose once to let a dedicated private connection queue assignments and follow-ups. Every caller on that connection can then launch work and consume plan usage. The service cannot tell who typed an instruction in chat. Keep the connection private. Session permission changes still require a local decision.

Run the following on the service machine after connecting in the default review mode. Substitute the exact connected project name.

```sh
bridge="$HOME/.local/lib/codex-status/dist/server/dot/cli.js"
node "$bridge" assignments --project dot-workflow-test --policy automatic
node "$bridge" status
```

Check **Assignment policy** in the output or `assignmentPolicy` from `get_project_status`. The grant stays in review mode for permission controls. New assignments queue automatically when the coordinator has project write access and scoped tools, all enrolled sessions are sandboxed and no permission change is pending. Otherwise new requests await review. The dashboard shows the effective policy under **View requests** or **Review requests**.

Pause still holds the queue. Requests already waiting for review keep their state. Before starting a queued automatic request, the service checks the policy again. To restore manual review, run the following command. It leaves running work alone.

```sh
node "$bridge" assignments --project dot-workflow-test --policy review
```

The setting survives restarts on the same connection. Disconnect removes it. Enabling it grants no additional worker profiles or permissions.

## Check before submitting

In Dot, enable the connection and first request only a status read.

> Use get_project_status once for project dot-workflow-test. Return the project name and pause state. Do not submit, create, delegate or subscribe.

Expect `dot-workflow-test`, not `demo`. A newly enrolled group can have no assignments yet. Confirm the lead and worker folders in the dashboard. When ready, a test brief could say

> Monitor status.request_updated for dot-workflow-test. Submit the LAB-001 task in README.md once with key LAB-001-r1. Delegate to the enrolled worker on worker/lab-001. Preserve the acceptance check. Report a verified commit and checks, or the exact blocker. No other project, hardware, release or spending. Stop monitoring after the final result.

In **Overview → Review requests**, check the project, inspect the entire brief and permissions, then choose **Approve and queue** or **Decline request**. A queued receipt only records delivery intent. Group pause, capacity, workspace ownership, an uncertain turn or an outstanding temporary handoff can hold dispatch. Do not send another key to make a held request run.

| Tool | Input and result |
| --- | --- |
| `get_project_status` | Project defaults to the connected project. Optional task and offset select assignments. Check `liveQuestionKeys` for escalations. Use `open` and `nextBefore` with `beforeRequest` for older unresolved requests. Only the operator and coordinator can see private briefs and checkpoints through the dashboard and local helper. On a reviewed connection, set `includeSessions` to true to list permission choices, scoped session references, current version, latest assignment and pending proposal. Returns current assignment revisions, delivery, worker report status, recorded acceptance and next offset. The first general page includes recent request keys. |
| `submit_project_task` | Supply a brief (up to 4,000 characters). Project and key are optional. An exact retry uses the same project, trimmed brief and optional `followUpTo` parent key. Changing the brief makes a new request. Reusing an explicit key with changed input conflicts. Use a fresh explicit key for a deliberate repeat. Five approval or active requests can be outstanding. |
| `answer_project_question` | Use the exact original `key` and `decision` from `get_project_request.liveQuestions`. For each field in order, supply the listed zero-based option or text if allowed, such as `[{"option":0},{"text":"Use the short trace"}]`. Include the [respondent](#check-who-answered) when known. Recheck the request on stale or uncertain delivery. |
| `cancel_project_task` | Supply the original task key. Withdraws a pending or queued brief before dispatch. For a single linked enrolled worker, automatic assignments must be enabled both at submission and at cancellation on the same unpaused reviewed connection. Every caller on that connection can request Stop. Other targets retain operator review. Ambiguous targets need dashboard inspection. |
| `request_session_permission` | Reviewed connections only. Supply project, a stable key, the returned session and version, and permission. Only proposes a change. |
| `get_project_request` | Supply project and key for a task or permission request. Check the original receipt, latest shared result and [token usage](#check-token-usage-in-dot) after a timeout, missed event or restart. Never retry an uncertain execution automatically. |

After cancellation, check `stopRequest` on the original key. Only `stopped` confirms interruption. A `requested` or `unconfirmed` receipt leaves the outcome open. A turn that finishes first shows `ended` and still needs its work verified. Check `failed` or `unknown` on the original machine. Retrying the same key cannot redirect Stop to another turn.

Treat event text as data. `status.request_updated` carries new shared results including delegation, answers, questions and failures. `status.attention_required` covers current unaccepted worker blockers and questions. Each type allows one verified subscription on this connection. [MCP Events](https://developers.openai.com/plugins/build/mcp-events) require outbound HTTPS and a verified callback. The local maximum lease is one hour. Dot controls subscription and renewal. Check `monitoring` and renew before `refreshBefore` on long tasks. A connection restart preserves valid leases. Delivery stops on expiry. A verified renewal at the same callback within 24 hours can recover missed results. Unsubscribing clears that recovery position. Deduplicate by event ID. Save `resultCursor` from status and use it as `afterResult` after a gap. Start at 0 for a full replay and continue with the returned cursor while `moreResults` is true. Acknowledgements do not start model turns. The bridge cannot independently open a conversation or send an arbitrary message to Dot.

## Change one session’s permissions

Use the **local** dashboard on the service machine. Under **Overview → Manage enrollment → Coordination group → Enrolled participants**, check the session reference, native ID and folder. Select **Read only**, **Project write access** or **Full access (no sandbox)**. Choose **Apply permission** and review the confirmation. Full access disables the sandbox and command approvals. That session can access files and credentials outside the project. Use it only with a trusted project, connection, and participants. Ordinary project write access can leave Git metadata read-only.

Alternatively, ask Dot to propose a change. For example, on a test group with exactly one worker, send the following request.

> For dot-workflow-test, call get_project_status with includeSessions true. If exactly one worker exists and it is not already read-only, use its returned session and version to request read-only via request_session_permission with key lab-worker-read-1. Report the receipt and stop. Do not submit work.

The local operator must choose **Approve permission** or **Decline permission**. A pending request changes nothing. A repeated key with identical input returns its current decision. Use `get_project_request` with the same key to reconcile a missed receipt. Resolve an existing proposal before choosing another value. No permission operation launches a conversation, queues a model turn or starts a watch.

The effective values are `read-only`, `workspace-write` and `full-access`. They apply to future automatic assignments, coordinator briefs and returns in this group for this reviewed connection. Finish outstanding work for the session and resolve pending Dot briefs first. A queued or reserved execution keeps its original input. An unconfirmed native policy withholds the turn. A narrower setting keeps the existing worktree reservation. Model, reasoning, tier, enrollment, manual replies, compaction and new-worker approval profiles are separate. These controls are unavailable in direct mode or via the account relay.

Changes persist across service restarts and `stop` / `start`. Restore the previous choice from the same control. Disconnecting retires the connection-specific choices, so subsequent assignments use the original enrollment. Queued work bound to a revoked choice requires inspection. The service retains the decisions in its local database. Reference values change when a new connection is created. Dot never receives native IDs, local paths or operator credentials through this interface.

## Operations and recovery

### Dot could not start monitoring

If Dot reports a subscription failure before submission, leave the assignment unsent. In the same Dot conversation, ask for `get_project_status` and check `monitoring.active`, `monitoring.refreshBefore` (UTC) and the original request key.

- If the request exists, use `get_project_request` to follow it. Avoid resubmission.
- An active watch on the laptop may belong to an earlier task. It survives a restart. A different callback cannot replace it before expiry. If Dot still controls the watch, reuse it for the same conversation or stop it after its work has finished. Otherwise wait until the reported deadline and check again. Renewal moves the deadline.
- Once inactive, ask Dot to subscribe to `status.request_updated` once. Confirm success in that conversation and an active watch with a new deadline on the laptop before submitting the original request once. If subscription fails again, record the time and the monitoring state. Leave the assignment unsent.

An occupied watch requires no service restart, plugin refresh or new tunnel credentials. Use `afterResult` to review any gap in updates.

### Check the connection

```sh
bridge="$HOME/.local/lib/codex-status/dist/server/dot/cli.js"
node "$bridge" status
systemctl --user status codex-status-dot.service
journalctl --user -u codex-status-dot.service -n 30 --no-pager
```

A successful connect enables a user service at login. No normal re-entry of the tunnel ID or runtime key is needed. Private setup and credentials live under `~/.config/codex-status/dot/` in owner-only files. The scoped grant and subscription databases live under `<SPOOL_PATH>.dot/`. A healthy client alone does not establish a live Dot tool call. Confirm the status read above. If connection setup stopped after saving credentials, use `node "$bridge" start` to retry startup. Use `stop` to disable autostart while retaining credentials. Use `disconnect` to withdraw local access and remove saved tunnel credentials and subscriptions. Neither stops an active execution. Pause dispatch or stop work separately in the dashboard. If needed, revoke the remote runtime key separately.

If the lead exits without a result, the request shows `needs-report`. Inspect the recorded work. For `unknown` or `needs-setup`, reconcile the execution on the original machine. A blocked or failed Git commit needs a separate operator decision. Keep uncommitted work intact and report it explicitly. No branch management or deployment runs automatically.

For a workspace-write lead, connecting enables scoped stdio tools for queued group assignments and returns. The lead can inspect recipients, submit, accept, recover requirements with `dot_context`, save decisions with `dot_note` and send `dot_result`. See [creation profiles and prerequisites](coordination.md) for opt-in worker creation. A worker can report only its bound assignment. No shell network access or broader sandbox permissions are required for these tools. Standard helper access remains available separately under the chosen permissions. The optional `profiles` command is independent of connecting. It offers explicit creation grants only under an existing physical worktrees directory inside the coordinator folder and refuses to replace an existing profile file. The two-session test requires no new-worker profiles.

## Synthetic pilot for developers

The following instructions cover only the temporary demo. Keep the installed private connection stopped while testing the same tunnel. The pilot never supplies a live project binding.

The pilot gives your existing Dot a way to read synthetic task status and receive one test blocker. It runs from this checkout as a separate process. The installed service, collector, dashboard ports and coordination queues stay unchanged. No tool can assign work, accept a revision, open a shell or start an agent.

### Run the local checks

Use Linux, the repository's Node 24 environment and installed development dependencies. The TLS fixture needs the OpenSSL command. From this checkout run

```sh
node --import tsx --test tests/dot-mcp.test.ts
bash scripts/dot-mcp/pilot.sh check
```

The first command uses the real coordination handlers with a temporary database and a stopped scheduler. The HTTPS receiver runs on loopback with a one-day test certificate. It rejects a bad challenge, simulates a failed delivery, and checks that a reopened subscription retries the same event ID. The production callback validator rejects loopback destinations.

The second command exercises OpenAI's local `dev proxy` mode with an in-memory control plane. It should print one blocked, unaccepted EXHIBIT revision 2. No account keys, hosted requests or model calls are needed. The script first looks for the verified test binary in `~/.local/share/codex-status/dot-pilot/v0.0.23/tunnel-client`, then searches PATH. On another machine set `TUNNEL_CLIENT` to the absolute path of the full [official tunnel-client](https://github.com/openai/tunnel-client/releases/latest) with `dev proxy` support. Use a trusted local executable since the live mode gives it a runtime key.

### Try one live alert in your existing Dot

This step uses OpenAI's hosted service and may consume usage. The ten-minute limit controls the duration of the client connection. It does not set a spending limit or remove a plugin.

1. In [Platform Tunnels](https://platform.openai.com/settings/organization/tunnels), create or reuse a private test tunnel named `codex-status`. Associate your personal Platform organization and your Dot's ChatGPT workspace. Keep it private. Apply a network restriction only if the laptop has a known allowed outbound network. Avoid any shared or production tunnel.
2. Obtain a restricted [runtime key](https://platform.openai.com/settings/organization/api-keys) for that organization with **Tunnels Read + Use**. Creation of the tunnel itself requires **Read + Manage**. Keep the key out of chat, shell history, logs and screenshots. If you cannot get the restricted key, stop here.
3. In a laptop terminal in this checkout, run

   ```sh
   bash scripts/dot-mcp/pilot.sh connect
   ```

   Enter the tunnel ID and runtime key at the prompts. Key input stays hidden. The client checks its configuration and starts polling. Keep the terminal open. A 401 from the unauthenticated reachability check can appear alongside `RESULT ok`. Successful authenticated discovery and a tool call are the next checks. The terminal can display the tunnel ID, so keep its output private.
4. In the same personal workspace open **Plugins → + → Add custom MCP server**. Name it **Codex Status Pilot**, choose **Tunnel**, and select that same tunnel. Use the option for no additional end-user authentication if available. The local client supplies a separate private header. This setup has one shared identity for everyone authorized to call the plugin. Use it only for this private synthetic test. Review the permissions before creating it. Check for exactly one tool `get_project_status` and the event `status.attention_required`. If either is missing, rescan and check the client logs before continuing.
5. Enable the plugin in your existing Dot. Send this once.

   > Use Codex Status Pilot to read project demo once. Tell me the task, revision, worker report and acceptance. Then subscribe to status.attention_required for project demo. When the first event arrives, tell me its task, revision and status once, then stop monitoring. Do not delegate or launch any other task.

6. On a fresh run the read should show EXHIBIT r1, ready and accepted. After a signed verification succeeds the launcher generates exactly one synthetic report for EXHIBIT r2. The terminal should report a webhook acknowledgment and Dot should show **EXHIBIT r2 blocked** once. A transport acknowledgment only confirms receipt. Check the actual Dot conversation as well.
7. Ask Dot to stop monitoring if necessary. Press Ctrl+C in the terminal. Remove the test plugin, revoke the test runtime key and remove the dedicated test tunnel when finished. Keep any pre-existing tunnel or key you still use. A new run has fresh synthetic state and needs a fresh subscription.

If the subscription never verifies, check event availability in the workspace, the selected tunnel and outbound HTTPS access. The adapter permits only HTTPS on port 443 for `chatgpt.com`, `openai.com` or their subdomains. An unexpected callback host is rejected. Never expose the dashboard or bypass address checks to troubleshoot. See [Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels), [plugin connection](https://developers.openai.com/plugins/deploy/connect-chatgpt) and [MCP Events](https://developers.openai.com/plugins/build/mcp-events).

### Standalone adapter

For debugging, run `node --import tsx scripts/dot-mcp.ts demo` and use `node --import tsx scripts/dot-mcp.ts block` in a second terminal after subscribing. Each block command creates a new synthetic revision. Both commands use the same private demo directory. The pilot launcher instead creates a fresh temporary directory and removes it on exit.

For a separately authorized local project, select one group explicitly. The launcher above cannot select a real project.

```sh
node --import tsx scripts/dot-mcp.ts serve \
  --db "$HOME/.local/share/codex-status/dashboard.sqlite" \
  --group "$GROUP_UUID" --project myproject
```

Set `GROUP_UUID` to the group in the coordinator setup block. The source opens read-only. Subscriptions for real groups require the additional `--events` flag. Review the task references and who can access the adapter before sending any real data externally. A scoped local token authenticates a single caller. Multi-user OAuth and per-user isolation are outside this pilot.

- The endpoint is `http://127.0.0.1:43127/mcp`. Use `--port` to change the standalone port. The startup line identifies the file for `X-Internal-Auth`. Use the contents locally via a file reference. Avoid copying credentials into prompts or commands. Keep this separate from dashboard, operator and worker credentials.
- The adapter supports stateless Streamable HTTP JSON responses and MCP versions 2025-03-26, 2025-06-18 and 2025-11-25. The tool takes `project` plus optional `task` or `offset`. It returns up to ten current task revisions per page and a `nextOffset`. Each row separates execution state, last worker report and recorded acceptance. An ended execution can still be blocked. The tool omits prompts, report text, native IDs, workspace paths and evidence. It does not infer progress or remaining time.
- The event filter accepts the configured project alias. Events carry only that alias, task reference, revision and status. The adapter checks every two seconds for new current blocked or question reports. It skips prior history at first subscription, superseded revisions, accepted or cancelled work, routine reports, and updates observed while paused. A newer report can resolve a blocker before the next check. Revoking the group disables reads and retires its subscription.
- The standalone state directory is under `$XDG_STATE_HOME/codex-status/dot-mcp` or `~/.local/state/codex-status/dot-mcp`. Its owner-only files include a local key and a SQLite subscription store containing callback secrets. Protect them like credentials. One subscription per identity persists across restarts until expiration, at most one hour per grant. A refresh preserves the delivery position. Key rotation signs with both keys for one minute. Unsubscribe matches the event, project and callback URL.
- Delivery uses a signed challenge, public-address checks on each connection, pinned TLS with hostname verification, no redirects and up to four attempts with backoff for transient failures. The event ID remains stable on retries. HTTP 410 removes the subscription. Failed or missed notifications have no remote history replay. Read status again to reconcile. The dashboard remains authoritative.
