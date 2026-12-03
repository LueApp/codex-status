import { request } from 'node:http';
import { readFileSync } from 'node:fs';

const help = `Codex Status coordination
Use the absolute participant helper shown by the dashboard, from any directory.
  coordinate inspect
  coordinate reports [before-sequence]
  coordinate submit THREAD TASK REVISION < instruction.txt
  coordinate steer THREAD EXECUTION TURN REQUEST_UUID < correction.txt
  coordinate report TASK REVISION < report.json
  coordinate cancel TASK REVISION
  coordinate accept TASK REVISION
Start each logical task at revision 1. Increment by one for a follow-up.
Inspect lists the current execution and turn for explicit steering. Keep the same request UUID on retry.
Reports are JSON with required keys: status (ready, result, blocked or question), behavior, branch,
worktree, commit (full SHA or null), tests, evidence, dependencies and blockers. Use "none" where applicable.
Keep each text field under 801 characters. Readiness is the worker's claim. Only A accepts work.
Use reports with the oldest returned sequence to read the previous page.`;
async function run() {
  const [op, ...args] = process.argv.slice(2);
  if (op === 'help' || op === '--help') {
    console.log(help);
    return;
  }
  const counts = {
    probe: [0],
    inspect: [0],
    reports: [0, 1],
    submit: [3],
    steer: [4],
    report: [2],
    cancel: [2],
    accept: [2],
  };
  if ((op === 'submit' || op === 'steer') && !args[0])
    throw Error('Provide the recipient’s native Codex thread ID.');
  if (!Object.hasOwn(counts, op) || !counts[op].includes(args.length))
    throw Error('Invalid command. Use help.');
  const body = { op: op === 'probe' ? 'inspect' : op };
  if (op === 'reports' && args.length) body.before = Number(args[0]);
  if (op === 'submit')
    Object.assign(body, { to: args[0], task: args[1], revision: Number(args[2]) });
  if (op === 'steer')
    Object.assign(body, { to: args[0], execution: args[1], turn: args[2], key: args[3] });
  if (['report', 'cancel', 'accept'].includes(op))
    Object.assign(body, { task: args[0], revision: Number(args[1]) });
  if (['submit', 'steer', 'report'].includes(op)) {
    const chunks = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > 64000) throw Error('Input exceeds 64 KB.');
      chunks.push(chunk);
    }
    const text = Buffer.concat(chunks).toString('utf8').trim();
    if (op === 'report') {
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
  console.log(op === 'probe' ? 'Coordination access verified.' : JSON.stringify(value, null, 2));
}
run().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
