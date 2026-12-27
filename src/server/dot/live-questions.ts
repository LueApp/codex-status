import type { DatabaseSync } from 'node:sqlite';
import type { AgentCommand, DecisionReceipt, MessageInfo } from '../../shared/coordination.js';
import type { QuestionAnswer, QuestionControl } from '../../shared/questions.js';
import { configuredRedactor } from '../../collector/redact.js';
import type { Executions } from '../execution.js';
import { digest, DotError, type DotInput, type Grant } from './binding.js';
import type { DotInbox } from './inbox.js';
import { sessionReference } from './permissions.js';

type Live = {
  request: number;
  stopping?: boolean;
  session: string;
  decision: string;
  key: string;
  role: string;
  task: string;
  revision: number;
  prompt: Pick<QuestionControl, 'executionId' | 'token'>;
  visible: ReturnType<typeof questionView>;
};
type Source = Pick<
  MessageInfo,
  'seq' | 'kind' | 'task' | 'revision' | 'sender' | 'recipient' | 'state' | 'accepted'
>;
type Review = Extract<AgentCommand, { op: 'resolve-question' | 'escalate-question' }>;

// Keep the runner's token on this machine. Decision IDs have no authority on
// their own, and a replacement prompt in the same turn has a different ID.
function view(q: Live) {
  const { decision, key, task, role, session, revision, visible } = q;
  return {
    decision,
    key,
    role,
    session,
    task,
    revision,
    ...visible,
  };
}
export function questionView(prompt: QuestionControl) {
  return {
    blocking: prompt.blocking,
    questions: prompt.questions.map(({ question, options, isOther, header }) => ({
      header,
      question,
      allowText: isOther || !options?.length,
      options: options?.map(({ label, description }, option) => ({ option, label, description })),
    })),
  };
}

// These ordinary text checks supplement the explicit secret flag and the
// collector's redactor. They cannot determine consent or interpret arbitrary prose.
const credential =
  /\[REDACTED\]|(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{43,}(?![A-Za-z0-9_-])|\b(?:secrets?|passwords?|credentials?|api[ _-]?keys?|access[ _-]?tokens?|private keys?|one[ -]time codes?|passphrase|bearer|authorization)\b/i;
const location = /(?:^|[\s"'`(:=])(?:~?\/|[a-z]:\\)|:\/\//i;
const operatorAction =
  /\b(?:permissions?|full[ -]access|unsandboxed|sudo|bypass|disable (?:the )?sandbox|approv(?:e|al)|purchas(?:e|es)|payments?|deploy(?:ment)?|publish|delete|erase|overwrite|force[ -]push)\b/i;
function sensitiveText(text: string, redact = configuredRedactor()) {
  return redact(text) !== text || credential.test(text) || location.test(text);
}
export function privateText(text: string, redact = configuredRedactor()) {
  return sensitiveText(text, redact) || operatorAction.test(text);
}

// A statement of an existing prohibition can contain "force-push". Recognize
// only that grammatical use in a question body. Never normalize
// the data sent to Dot, options, answers, or the input to the redactor.
const existingConstraint =
  /(?<![\w-])no[ -]force[ -]push(?= (?:instructions?|rules?|polic(?:y|ies)|constraints?) (?:still )?(?:(?:prevent|forbid|prohibit|block|disallow|remain|stay)s?|appl(?:y|ies))\b)/gi;
const privilegedGit = [
  /--force\b|\bpush\b[^.?!\n]{0,100}\s-f\b/i,
  /\b(?:push|merge|rebase)\b[^.?!\n]{0,120}\b(?:into|to|onto) (?:the )?(?:protected |origin\/)?(?:main|master|protected branch)\b/i,
  /\bgit push\b[^.?!\n]{0,100}[ :](?:refs\/heads\/)?(?:main|master)\b/i,
  /\b(?:ignore|override|relax|lift|waive|remove|suspend|violate|circumvent)\b[^.?!\n]{0,100}\bno[ -]force[ -]push\b/i,
];
const privateLocation = /(?:^|[\s"'`(=:])\.{1,2}\/|\\\\|\b[\w.-]+\.sock\b/i;
export function privateSessionAnswer(text: string) {
  return (
    privateText(text) || privateLocation.test(text) || privilegedGit.some((rule) => rule.test(text))
  );
}

function questionParts(prompt: QuestionControl) {
  return prompt.questions.flatMap((q) => [
    q.header,
    q.question,
    ...(q.options ?? []).flatMap((o) => [o.label, o.description]),
  ]);
}
function withheld(prompt: QuestionControl) {
  return (
    prompt.questions.some((q) => q.isSecret) ||
    Buffer.byteLength(JSON.stringify(prompt.questions)) > 6000
  );
}
export function shareable(
  prompt: QuestionControl,
  scope: 'project' | 'standalone' = 'project',
  redact = configuredRedactor(),
) {
  if (withheld(prompt)) return false;
  const parts = questionParts(prompt);
  const text = parts.join('\n');
  if (scope === 'project') return !privateText(text, redact);
  if (
    sensitiveText(text, redact) ||
    privateLocation.test(text) ||
    parts.some((part) => redact(part) !== part) ||
    privilegedGit.some((rule) => rule.test(text))
  )
    return false;
  return prompt.questions.every(
    (q) =>
      !operatorAction.test(q.header) &&
      !operatorAction.test(q.question.replace(existingConstraint, 'restriction')) &&
      !q.options?.some((o) => operatorAction.test(o.label) || operatorAction.test(o.description)),
  );
}

// Only restate a labelled resource in the body of a result-only question.
// A single simple path must end at a known delimiter. Leave ambiguous
// locations, options, headers and other fields subject to the normal checks.
const resultOnly = /\bonly non[ -]?secret (results?|status|summary|output|findings?)\b/i;
const localResource =
  /\b((?:private )?local evidence (?:path|file|directory|folder)|existing authenticated control[ -]socket(?: (?:location|path))?)(?: at| is|:)? (`?)~?\/[\w.-]+(?:\/[\w.-]+)+\2(?=$|[.,;?](?:\s|$)| (?:and|to|for|but) )/i;
export function standaloneQuestion(prompt: QuestionControl, redact = configuredRedactor()) {
  if (withheld(prompt)) return;
  const text = questionParts(prompt).join('\n');
  if (redact(text) !== text) return;
  const questions = [];
  for (const field of prompt.questions) {
    const raw = field.question;
    let question = raw;
    if (resultOnly.test(raw)) {
      // Run the original redactor and action guards before removing any path.
      const checked = raw.replace(resultOnly, 'only nonsecret $1');
      if (
        redact(raw) !== raw ||
        credential.test(checked) ||
        operatorAction.test(raw) ||
        privilegedGit.some((rule) => rule.test(raw))
      )
        return;
      question = checked.replace(localResource, '$1 [location withheld]');
      if (/[\\/]/.test(question)) return;
    }
    questions.push({ ...field, question });
  }
  const projected = { ...prompt, questions };
  return shareable(projected, 'standalone', redact) ? questionView(projected) : undefined;
}

// A label alone cannot tell us what answering it would authorize. Accept only
// this status question, with at most one literal repository path. In particular,
// never try to strip a command or interpret the rest of a private paragraph.
// A native status question may be nonblocking; the current turn and
// collector acknowledgement still determine whether it can be answered.
const baselineBody =
  /^(?:两次只读 Git fetch 均被拒绝，缺少指定基线。)?官方 main 是否已拉取到新隔离仓库(?: `(?:\/[\w-][\w.-]*){2,}`)?？$/;
const baselineOptions = [
  ['已拉取', '拉取后我会独立核验指定提交。'],
  ['已有本地副本', '提供本地副本或 bundle 的位置。'],
  ['暂时无法拉取', '保留基线要求，继续离线准备。'],
];

export function projectQuestion(prompt: QuestionControl) {
  if (!prompt.questions.length || withheld(prompt)) return;
  const redact = configuredRedactor();
  const fields = prompt.questions;
  const [field] = fields;
  // Never fall through to the ordinary view for a malformed baseline request.
  if (
    fields.some(
      (q) => q.header === '获取指定基线' || q.options?.some((o) => o.label === '已有本地副本'),
    )
  ) {
    const { options } = field;
    const text = questionParts(prompt).join('\n');
    if (
      fields.length !== 1 ||
      field.header !== '获取指定基线' ||
      !baselineBody.test(field.question) ||
      options?.length !== baselineOptions.length ||
      options.some(
        (o, i) => o.label !== baselineOptions[i][0] || o.description !== baselineOptions[i][1],
      ) ||
      redact(text) !== text ||
      redact(field.question) !== field.question ||
      credential.test(text) ||
      privateLocation.test(text) ||
      operatorAction.test(text) ||
      privilegedGit.some((rule) => rule.test(text))
    )
      return;
    const question =
      'Report only independently verified fetch status for official main in this request’s isolated repository. Never infer completion. This answer authorizes no action. The worker must verify the required commit.';
    const projected = { ...prompt, questions: [{ ...field, question, isOther: false }] };
    if (!shareable(projected, 'standalone', redact)) return;
    const visible = questionView(projected);
    // Number before filtering. The collector resolves indices against the original request.
    visible.questions[0].options = visible.questions[0].options?.filter((o) => o.option !== 1);
    return visible;
  }

  const parts = questionParts(prompt);
  if (parts.some((p) => /\bgit (?:reset|clean|push)\b|--hard\b/i.test(p))) return;
  if (shareable(prompt, 'project', redact))
    return shareable(prompt, 'standalone', redact) ? questionView(prompt) : undefined;

  // Only extend the standalone constraint and nonsecret-result wording to
  // distinct structured choices. Keep its path exception standalone-only.
  const labels = field.options?.map((o) => o.label.trim().toLowerCase());
  if (
    fields.length !== 1 ||
    !labels?.length ||
    new Set(labels).size !== labels.length ||
    labels.some((l) => !l || /^(?:yes|no|ok|proceed|continue|allow|confirm)[.?!]*$/.test(l)) ||
    parts.some((p) => /[\\/`]/.test(p))
  )
    return;
  return standaloneQuestion({ ...prompt, questions: [{ ...field, isOther: false }] }, redact);
}

export class LiveQuestions {
  // Only count time the coordinator could spend on this queued question.
  private readonly lastBusy = new Map<string, number>();
  constructor(
    private db: DatabaseSync,
    private runs: Executions,
    private dot: DotInbox,
    private changed: () => void,
  ) {}

  // Recompute the link at each read and write. A review batch spanning two
  // requests is ambiguous. Only the local operator can answer in that case.
  private current(group: string): Live[] {
    const pending = this.runs.coordinatedQuestions(group);
    if (!pending.length) return [];
    const b = this.dot.automatic(group);
    if (
      !b ||
      !this.db.prepare('SELECT 1 FROM coord_groups WHERE id=? AND active=1 AND paused=0').get(group)
    )
      return [];
    const items: Live[] = [];
    for (const { record, prompt, pendingStop } of pending) {
      if (!record.turnStarted || record.status !== 'running' || !record.sessionId) continue;
      const visible = projectQuestion(prompt);
      if (!visible) continue;
      const rows = this.db
        .prepare(
          'SELECT seq,kind,task,revision,sender,recipient,state,accepted FROM coord_messages WHERE gid=? AND execution=? ORDER BY seq',
        )
        .all(group, record.id) as unknown as Source[];
      const head = rows[0];
      if (
        !head ||
        rows.length !== record.coordination!.sequences.length ||
        rows.some(
          (r) =>
            !record.coordination!.sequences.includes(r.seq) ||
            r.recipient !== record.sessionId ||
            !['starting', 'running'].includes(r.state),
        )
      )
        continue;
      const role = record.coordination!.role;
      const member = this.db
        .prepare(
          'SELECT profile FROM coord_members WHERE gid=? AND thread=? AND role=? AND hash IS NOT NULL',
        )
        .get(group, record.sessionId, role);
      if (!member) continue;
      const keys = rows.map((r) => this.requestKey(b, r));
      const key = keys[0];
      if (!key || keys.some((k) => k !== key)) continue;
      const request = this.dot.decisionRequest(b, key);
      if (!request) continue;
      const session = sessionReference(b, {
        thread: record.sessionId,
        role,
        profile: String(member.profile),
      });
      const decision =
        'q-' + digest(JSON.stringify([b.id, key, record.id, prompt.token])).slice(0, 32);
      items.push({
        request,
        stopping: pendingStop || record.stopRequested,
        session,
        decision,
        key,
        role,
        task: head.task,
        revision: head.revision,
        prompt: { executionId: prompt.executionId, token: prompt.token },
        visible,
      });
    }
    return items;
  }
  private requestKey(b: Grant, row: Source) {
    if (row.kind === 'dot' && row.recipient === b.coordinator) return row.task;
    if (row.kind === 'assignment') {
      if (
        row.accepted ||
        row.sender !== b.coordinator ||
        this.db
          .prepare(
            "SELECT 1 FROM coord_messages WHERE gid=? AND kind='assignment' AND task=? AND revision>?",
          )
          .get(b.group, row.task, row.revision)
      )
        return;
    } else if (row.recipient !== b.coordinator || !['report', 'outcome'].includes(row.kind)) return;
    const links = this.dot.links(b.group, row.task, row.revision);
    return links?.length === 1 ? links[0] : undefined;
  }
  private sent(group: string, q: Live) {
    return !!this.db
      .prepare("SELECT 1 FROM coord_messages WHERE gid=? AND kind='dot-live' AND key=?")
      .get(group, 'ask:' + q.decision);
  }

  // Notifications contain no question text. Fetching the request after a
  // delayed notification returns only questions still open at that instant.
  private notify(group: string, q: Live, operator = false) {
    const key = (operator ? 'operator:' : 'ask:') + q.decision;
    const text = operator
      ? 'A live question still needs review. Check Input requested in Codex Status.'
      : 'Live decision pending. Read liveQuestions with get_project_request now. Use the brief and prior decisions first. Ask the user only if needed. Reply with answer_project_question, never a new assignment. If supported, set respondent to dot for your choice or user for a direct reply. Ignore expired questions.';
    const result = this.db
      .prepare(
        `INSERT INTO coord_messages(gid,key,kind,task,revision,sender,recipient,returnTo,payload,state,enqueued)
      VALUES(?,?,'dot-live',?,1,'service','dot','service',?,'recorded',?) ON CONFLICT(gid,key) DO NOTHING`,
      )
      .run(group, key, q.key, JSON.stringify({ status: 'question', text }), Date.now());
    if (result.changes) this.changed();
  }

  tick(group: string, enqueue: (q: Live) => void) {
    const open = this.current(group);
    const now = Date.now();
    if (!open.length) this.lastBusy.delete(group);
    else if (
      this.db
        .prepare(
          // All coordinator turns hold the same session, including initial
          // delegation, routine reviews, compaction and dashboard resumes.
          `SELECT 1 FROM coord_groups g JOIN executions e
           ON json_extract(e.json,'$.sessionId')=g.coordinator
       WHERE g.id=?
         AND json_extract(e.json,'$.status') IN ('starting','running')
         AND coalesce(json_extract(e.json,'$.stopRequested'),0)=0 LIMIT 1`,
        )
        .get(group)
    )
      this.lastBusy.set(group, Infinity);
    else if (this.lastBusy.get(group) === Infinity) this.lastBusy.set(group, now);
    const alerts = this.db
      .prepare(
        "SELECT seq,key FROM coord_messages WHERE gid=? AND kind='dot-live' AND state='recorded'",
      )
      .all(group);
    for (const row of alerts) {
      const id = String(row.key).split(':')[1];
      if (
        !open.some((q) => q.decision === id) ||
        (row.key === 'operator:' + id && alerts.some((a) => a.key === 'ask:' + id))
      ) {
        this.db
          .prepare("UPDATE coord_messages SET state='closed' WHERE seq=? AND state='recorded'")
          .run(row.seq);
        this.changed();
      }
    }
    const reviews = this.db
      .prepare(
        "SELECT seq,key FROM coord_messages WHERE gid=? AND kind='outcome' AND key GLOB 'live:*' AND state='queued' AND execution IS NULL",
      )
      .all(group);
    for (const row of reviews) {
      if (!open.some((q) => !q.stopping && 'live:' + q.decision === row.key)) {
        this.db
          .prepare(
            "UPDATE coord_messages SET state='cancelled' WHERE seq=? AND state='queued' AND execution IS NULL",
          )
          .run(row.seq);
        this.changed();
      }
    }
    for (const q of open) {
      // Keep existing answers live, but don't launch a review to stop a worker.
      if (q.stopping || this.sent(group, q)) continue;
      if (q.role === 'coordinator') {
        this.notify(group, q);
        continue;
      }
      const review = this.db
        .prepare('SELECT state,enqueued FROM coord_messages WHERE gid=? AND key=?')
        .get(group, 'live:' + q.decision);
      if (!review) enqueue(q);
      // Do not bypass the lead if a single occupied slot prevents a review.
      else if (
        !['queued', 'starting', 'running'].includes(String(review.state)) ||
        (review.state === 'queued' &&
          now - Math.max(Number(review.enqueued), this.lastBusy.get(group) ?? 0) > 30000)
      ) {
        if (!alerts.some((a) => a.key === 'operator:' + q.decision)) this.notify(group, q, true);
      }
    }
  }

  route(group: string, token: string) {
    const q = this.current(group).find((v) => v.prompt.token === token);
    if (!q) return;
    if (this.sent(group, q)) return 'dot' as const;
    if (
      this.db
        .prepare(
          "SELECT 1 FROM coord_messages WHERE gid=? AND key=? AND state IN ('queued','starting','running')",
        )
        .get(group, 'live:' + q.decision)
    )
      return 'coordinator' as const;
  }
  review(group: string, decision: string) {
    const q = this.current(group).find((v) => v.decision === decision && v.role !== 'coordinator');
    return q && !q.stopping && !this.sent(group, q) ? view(q) : undefined;
  }
  escalated(group: string, key: string) {
    return this.current(group)
      .filter((q) => q.key === key && this.sent(group, q))
      .map(view);
  }
  resolve(group: string, cmd: Review) {
    const q = this.current(group).find(
      (v) => v.decision === cmd.decision && v.role !== 'coordinator',
    );
    if (!q || this.sent(group, q))
      throw new DotError('Worker question is closed or already escalated.');
    if (cmd.op === 'escalate-question') {
      this.notify(group, q);
      return { decision: q.decision, escalated: true };
    }
    return this.send(q, cmd.answers, 'coordinator');
  }
  answer(
    group: string,
    { key, decision, answers, respondent }: Extract<DotInput, { op: 'answer' }>,
  ) {
    const q = this.current(group).find((v) => v.key === key && v.decision === decision);
    if (!q || !this.sent(group, q))
      throw new DotError('Question unavailable. Read the original request again.');
    return this.send(q, answers, 'dot', respondent);
  }
  // Keep the dashboard usable for unrelated and sensitive prompts. Only a
  // currently shareable, unambiguous Dot decision may produce a shared receipt.
  dashboardAnswer(id: string, submission: QuestionAnswer) {
    const row = this.db.prepare('SELECT gid FROM coord_messages WHERE execution=? LIMIT 1').get(id);
    const q =
      row &&
      this.current(String(row.gid)).find(
        (candidate) =>
          candidate.prompt.executionId === id && candidate.prompt.token === submission.token,
      );
    return this.runs.answer(id, submission, q ? () => this.record(q, 'dashboard') : undefined);
  }
  private record(
    q: Live,
    via: DecisionReceipt['via'],
    reportedRespondent: DecisionReceipt['reportedRespondent'] = null,
  ) {
    const { request, key, decision, task, revision, role, session } = q;
    const answeredAt = Date.now();
    this.db
      .prepare(
        `INSERT INTO coord_dot_answers(request, decision, task, revision, role, session, via, reportedRespondent, answeredAt)
       VALUES(?,?,?,?,?,?,?,?,?)`,
      )
      .run(request, decision, task, revision, role, session, via, reportedRespondent, answeredAt);
    this.changed();
    return { key, decision, task, revision, role, session, via, reportedRespondent, answeredAt };
  }
  private async send(
    q: Live,
    answers: QuestionAnswer['answers'],
    via: 'dot' | 'coordinator',
    respondent?: DecisionReceipt['reportedRespondent'],
  ) {
    const { token, executionId } = q.prompt;
    const { questions } = q.visible;
    if (
      answers.length !== questions.length ||
      answers.some((a, i) =>
        'option' in a
          ? !questions[i].options?.some((o) => o.option === a.option)
          : !questions[i].allowText || privateSessionAnswer(a.text),
      )
    )
      throw new DotError('Choose a listed option or supply allowed non-sensitive text.', 400);
    let receipt: DecisionReceipt | undefined;
    try {
      await this.runs.answer(executionId, { token, answers }, () => {
        receipt = this.record(q, via, respondent);
      });
    } catch {
      throw new DotError('Answer not confirmed. Recheck the live question before taking action.');
    }
    return { key: q.key, decision: q.decision, answered: true, receipt };
  }
}
