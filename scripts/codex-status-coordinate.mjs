import { request } from 'node:http';
import { readFileSync } from 'node:fs';

const help = `Codex Status coordination
Use the absolute participant helper shown by the dashboard, from any directory.
  coordinate inspect [participant-offset]
  coordinate history [before-sequence]
  coordinate detail SEQUENCE
  coordinate profiles
  coordinate compact THREAD KEY
  coordinate create KEY ROLE NAME ABSOLUTE_DIRECTORY|@new PROFILE TASK REVISION [routine|substantial [REQUIRES_JSON]] < instruction.txt
  coordinate creation KEY
  coordinate repair KEY
  coordinate attempts KEY [before-attempt]
  coordinate reports [before-sequence | after SEQUENCE]
  coordinate submit THREAD TASK REVISION [routine|substantial [REQUIRES_JSON [REQUEST_KEY]]] < instruction.txt
For Dot, include REQUEST_KEY to link and notify in the same call. Use '' for REQUIRES_JSON without dependencies.
  coordinate steer THREAD EXECUTION TURN REQUEST_UUID < correction.txt
  coordinate report TASK REVISION < report.json
  coordinate dot-context [KEY | before SEQUENCE]
  coordinate resolve-question DECISION < answers.json
  coordinate escalate-question DECISION
  coordinate dot-note KEY < decisions.txt
  coordinate dot-result KEY delegated TASK REVISION < note.txt
  coordinate dot-result KEY completed|blocked|question|failed < note.txt
Only the coordinator can send a Dot result. Send a shareable note of at most 800 characters. No credentials or logs.
  coordinate cancel TASK REVISION
  coordinate accept TASK REVISION
Create requires an approved profile and a prepared absolute directory. Only profiles with autoBase allow @new. Append a JSON array of accepted task and revision pairs after reporting to gate dependent submit or create.
Keep the same creation key on retry. A queued receipt has thread=null; creation KEY gives its current identity.
Repair checks known pre-turn setup. Inspect uncertain allocation or work on the original machine.
Compact waits for the recipient to become idle. Read its receipt sequence with detail.
Start each logical task at revision 1. Increment by one for a follow-up.
Inspect lists the current execution and turn for explicit steering. Keep the same request UUID on retry.
Reports are JSON with required keys: status (ready, result, blocked or question), behavior, branch,
worktree, commit (full SHA or null), tests, evidence, dependencies and blockers. Use "none" where applicable.
Keep each text field under 801 characters. Readiness is the worker's claim. Only A accepts work.
Contract v2. Keep report values short and reference detailed logs. Use reports with the oldest returned sequence to read the previous page.`;
async function run() {
  const [op, ...args] = process.argv.slice(2);
  if (op === 'help' || op === '--help') {
    console.log(help);
    return;
  }
  const counts = {
    probe: [0],
    inspect: [0, 1],
    history: [0, 1],
    detail: [1],
    create: [7, 8, 9],
    creation: [1],
    repair: [1],
    attempts: [1, 2],
    profiles: [0],
    compact: [2],
    reports: [0, 1, 2],
    submit: [3, 4, 5, 6],
    steer: [4],
    report: [2],
    'resolve-question': [1],
    'escalate-question': [1],
    'dot-result': [2, 4],
    'dot-note': [1],
    'dot-context': [0, 1, 2],
    cancel: [2],
    accept: [2],
  };
  if ((op === 'submit' || op === 'steer') && !args[0])
    throw Error('Provide the recipient’s native Codex thread ID.');
  if (!Object.hasOwn(counts, op) || !counts[op].includes(args.length))
    throw Error('Invalid command. Use help.');
  const body = { op };
  if ((op === 'reports' || op === 'history') && args.length === 1) body.before = Number(args[0]);
  if (op === 'reports' && args.length === 2) {
    if (args[0] !== 'after') throw Error('Use reports after SEQUENCE.');
    body.after = Number(args[1]);
  }
  if (op === 'compact') Object.assign(body, { to: args[0], key: args[1] });
  if (op === 'detail') body.seq = Number(args[0]);
  if (op === 'inspect' && args.length) body.offset = Number(args[0]);
  if (op === 'attempts' && args.length === 2) body.before = Number(args[1]);
  if (op === 'creation' || op === 'repair' || op === 'attempts') body.key = args[0];
  if (op === 'create')
    Object.assign(body, {
      key: args[0],
      role: args[1],
      name: args[2],
      cwd: args[3],
      profile: args[4],
      task: args[5],
      revision: Number(args[6]),
      reporting: args[7],
      requires: args[8] ? JSON.parse(args[8]) : undefined,
    });
  if (op === 'submit')
    Object.assign(body, {
      to: args[0],
      task: args[1],
      revision: Number(args[2]),
      reporting: args[3],
      requires: args[4] ? JSON.parse(args[4]) : undefined,
      requestKey: args[5],
    });
  if (op === 'steer')
    Object.assign(body, { to: args[0], execution: args[1], turn: args[2], key: args[3] });
  if (['report', 'cancel', 'accept'].includes(op))
    Object.assign(body, { task: args[0], revision: Number(args[1]) });
  if (op === 'dot-context' || op === 'dot-note') {
    if (args.length === 2) {
      if (args[0] !== 'before') throw Error('Use before SEQUENCE.');
      body.before = Number(args[1]);
    } else if (args.length) body.key = args[0];
  }
  if (op === 'resolve-question' || op === 'escalate-question') body.decision = args[0];
  if (op === 'dot-result')
    Object.assign(body, {
      key: args[0],
      status: args[1],
      task: args[2],
      revision: args[3] === undefined ? undefined : Number(args[3]),
    });
  if (
    ['submit', 'steer', 'report', 'create', 'dot-result', 'dot-note', 'resolve-question'].includes(
      op,
    )
  ) {
    const chunks = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > 64000) throw Error('Input exceeds 64 KB.');
      chunks.push(chunk);
    }
    const text = Buffer.concat(chunks).toString('utf8').trim();
    if (op === 'resolve-question') body.answers = JSON.parse(text);
    else if (op === 'report') {
      try {
        body.report = JSON.parse(text);
      } catch {
        throw Error('Expected a JSON report on stdin.');
      }
    } else body.text = text;
  }
  let config;
  try {
    config = JSON.parse(readFileSync(process.env.CODEX_STATUS_COORD_CONFIG, 'utf8'));
  } catch {
    throw Error(
      'Coordination needs setup. Use the enrolled participant helper and check its configuration permissions.',
    );
  }
  const url = new URL(config.service);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1')
    throw Error('Expected a local service.');
  // Connect directly to loopback, even on machines with an authenticated HTTP proxy.
  const response = await new Promise((resolve, reject) => {
    const req = request(
      {
        hostname: '127.0.0.1',
        port: url.port || 80,
        path: '/api/coordination/agent',
        agent: false,
        method: 'POST',
        headers: { authorization: 'Bearer ' + config.token, 'content-type': 'application/json' },
        signal: AbortSignal.timeout(18000),
      },
      resolve,
    );
    req.on('error', () =>
      reject(Error('Cannot reach the local coordination service under these permissions.')),
    );
    req.end(JSON.stringify(body));
  });
  const chunks = [];
  for await (const chunk of response) chunks.push(chunk);
  let value;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw Error('The local service returned an invalid response.');
  }
  if (response.statusCode !== 200) throw Error(value.error ?? 'Coordination request failed.');
  console.log(op === 'probe' ? 'Coordination access verified.' : JSON.stringify(value));
}
run().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
