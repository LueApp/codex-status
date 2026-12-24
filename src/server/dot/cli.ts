import { creationProfile, profileRef, sessionPermission } from '../../shared/coordination.js';
import { approvedProfiles, physicalDirectory } from '../coordination-workspace.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  readdirSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { parseArgs, parseEnv } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { activeGrant, digest, grant, privatePath, resolveTarget, target } from './binding.js';
import { files, localCall, runTunnel } from './connection.js';
import { artifactFile, enableArtifacts } from './artifact-policy.js';
import { eligibleForAutomatic, policyFile, policyScope } from './assignments.js';
import {
  available,
  configuredTargets,
  prepareSession,
  sessionFile,
  sessionTargets,
  sessionPage,
} from './sessions.js';
import {
  folderFile,
  folderPolicy,
  prepareFolders,
  storedFolders,
  selectFolder,
} from './folders.js';

import { configuredRedactor } from '../../collector/redact.js';
import { descriptionFile, descriptionScope } from './discovery-policy.js';

process.umask(0o077);
const home = homedir();
const root = join(home, '.config/codex-status'),
  dir = join(root, 'dot');
const configFile = join(dir, 'project.json'),
  secretFile = join(dir, 'tunnel.key'),
  tunnelFile = join(dir, 'tunnel.id'),
  serviceFile = join(dir, 'service.key');
const unit = 'codex-status-dot.service',
  unitFile = join(home, '.config/systemd/user', unit);
const marker = '# Managed by Codex Status Dot';
const installed = join(home, '.local/lib/codex-status');
const cli = join(installed, 'dist/server/dot/cli.js');
const config = files.extend({ target });
const help = `Codex Status Dot · one coordinator and multiple standalone projects
  prepare --project NAME --cwd ABSOLUTE_DIRECTORY [--client ABSOLUTE_TUNNEL_BINARY] [--replace-draft]
  status
  assignments --project NAME --policy automatic|review
  artifacts --project NAME --policy enable|disable
  sessions --target NAME --cwd ABSOLUTE_GIT_ROOT [--max-permission read-only|workspace-write|full-access]
  sessions --browse [--cwd ABSOLUTE_ROOT] [--max-permission read-only|workspace-write|full-access]
  sessions --disable [--target NAME|--browse]
  discovery --cwd ABSOLUTE_DIRECTORY --preview|--share|--disable
  profiles [--effort LEVEL --tier fast|default] [--auto-base FULL_COMMIT_ID]
  connect [--trust-private-tunnel]
  stop
  start
  disconnect
Connect prompts on your terminal. Never paste credentials into chat. By default the dashboard operator approves each brief.
Automatic queues briefs from every caller on this private connection while all sessions are sandboxed. Permission changes still need review.
Repeat sessions for each checkout. All private callers can start and resume independent sessions up to each local maximum (default read-only).
Sessions --browse allows all private callers to list visible subfolders and run sessions there, including outside Git. Defaults to Home and read-only.
Use sessions --disable --target NAME to remove one checkout, --disable --browse for browsing, or --disable alone for both.
Discovery --share exposes short derived titles and summaries from indexed previews, task titles and milestones
to every caller on this private connection for this exact folder. It does not grant session access.
Full access disables the sandbox. Even read-only can read beyond the checkout. Each turn defaults to read-only.
Private callers with the target and key can read the redacted final reply and usage, and answer eligible live questions.
Use the dashboard for sensitive questions, the full log and Stop.
The optional trust mode gives every caller of this private tunnel direct access to the saved coordinator's permissions.
Stop suspends connectivity. Disconnect also withdraws the grant and deletes the local tunnel credentials.
Neither action stops already running work. Use the dashboard to pause dispatch or stop a running task.`;
const tunnelId = z
  .string()
  .trim()
  .regex(/^tunnel_[A-Za-z0-9_-]{2,180}$/);
function store(path: string, value: string) {
  const tmp = path + '.' + randomUUID();
  writeFileSync(tmp, value, { mode: 0o600, flag: 'wx' });
  renameSync(tmp, path);
}
// Serialize local read-modify-write operations. Hold an inherited lock on the
// private directory because store() atomically replaces the registry inode.
function withSessionLock(state: string, change: () => void) {
  privatePath(state, true);
  const fd = openSync(state, 'r');
  try {
    execFileSync('/usr/bin/flock', ['-w', '5', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] });
    change();
  } finally {
    closeSync(fd);
  }
}
function descriptionFiles(state: string) {
  return readdirSync(state)
    .filter((n) => /^descriptions-[a-f0-9]{64}$/.test(n))
    .map((n) => join(state, n));
}
function saveTargets(spool: string, targets: ReturnType<typeof configuredTargets>) {
  const file = sessionFile(spool);
  if (!targets.length) rmSync(file, { force: true });
  else store(file, JSON.stringify(targets.length === 1 ? targets[0] : { version: 2, targets }));
}
function read(path: string) {
  privatePath(path);
  return readFileSync(path, 'utf8').trim();
}
function ensure(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  privatePath(path, true);
}
function onTarget(paths: z.infer<typeof files>, project: string, cwd: string) {
  const db = new DatabaseSync(paths.dashboard, { readOnly: true, timeout: 2000 });
  try {
    return resolveTarget(db, project, cwd);
  } finally {
    db.close();
  }
}
function control(...args: string[]) {
  execFileSync('/usr/bin/systemctl', ['--user', ...args], { stdio: 'ignore' });
}
function active() {
  return spawnSync('/usr/bin/systemctl', ['--user', 'is-active', '--quiet', unit]).status === 0;
}
function checkUnit() {
  if (existsSync(unitFile) && !readFileSync(unitFile, 'utf8').startsWith(marker + '\n'))
    throw Error('Another user service occupies the Dot unit name.');
}
function installUnit() {
  checkUnit();
  mkdirSync(dirname(unitFile), { recursive: true, mode: 0o700 });
  const quote = (s: string) =>
    '"' +
    s.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%').replaceAll('$', '$$') +
    '"';
  store(
    unitFile,
    [
      marker,
      '[Unit]',
      'Description=Codex Status private Dot connection',
      'Wants=codex-status.service',
      'After=codex-status.service',
      'PartOf=codex-status.service',
      'StartLimitIntervalSec=300',
      'StartLimitBurst=8',
      '[Service]',
      'Type=exec',
      'UMask=0077',
      'NoNewPrivileges=yes',
      'EnvironmentFile=-%h/.config/codex-status/network.env',
      'ExecStart=' + quote(process.execPath) + ' ' + quote(cli) + ' run',
      'Restart=on-failure',
      'RestartSec=15',
      '[Install]',
      'WantedBy=default.target',
      '',
    ].join('\n'),
  );
  control('daemon-reload');
}
function ask(label: string, secret = false) {
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw Error('Use your local interactive terminal.');
  process.stdout.write(label);
  const v = execFileSync(
    '/bin/bash',
    [
      '--noprofile',
      '--norc',
      '-c',
      secret
        ? 'IFS= read -rs value </dev/tty && printf %s "$value"'
        : 'IFS= read -r value </dev/tty && printf %s "$value"',
    ],
    { encoding: 'utf8', stdio: ['inherit', 'pipe', 'ignore'], env: { PATH: '/usr/bin:/bin' } },
  );
  if (secret) console.log();
  return v.trim();
}
async function checkHealth(state: string) {
  if (!active()) return false;
  const pid = execFileSync(
    '/usr/bin/systemctl',
    ['--user', 'show', '--property=MainPID', '--value', unit],
    { encoding: 'utf8' },
  ).trim();
  const folders = readdirSync(state).filter((n) => n.startsWith('runtime-' + pid + '-'));
  for (const folder of folders) {
    try {
      const url = new URL(read(join(state, folder, 'health')));
      if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port) continue;
      const r = await fetch(url.origin + '/health', {
        redirect: 'error',
        signal: AbortSignal.timeout(1000),
      });
      if (r.ok) return true;
    } catch {
      /* No health response yet. */
    }
  }
  return false;
}
async function main() {
  const {
    values: v,
    positionals: [cmd, extra],
  } = parseArgs({
    allowPositionals: true,
    options: {
      'replace-draft': { type: 'boolean' },
      effort: { type: 'string' },
      tier: { type: 'string' },
      'auto-base': { type: 'string' },
      project: { type: 'string' },
      policy: { type: 'string' },
      target: { type: 'string' },
      browse: { type: 'boolean' },
      'max-permission': { type: 'string' },
      disable: { type: 'boolean' },
      share: { type: 'boolean' },
      preview: { type: 'boolean' },
      cwd: { type: 'string' },
      client: { type: 'string' },
      'trust-private-tunnel': { type: 'boolean' },
      help: { type: 'boolean' },
    },
  });
  if (v.help || !cmd) {
    console.log(help);
    return;
  }
  if (
    extra ||
    (cmd !== 'profiles' && (v.effort || v.tier || v['auto-base'])) ||
    (cmd !== 'connect' && v['trust-private-tunnel']) ||
    (cmd !== 'assignments' && cmd !== 'artifacts' && v.policy !== undefined) ||
    (cmd !== 'assignments' &&
      cmd !== 'artifacts' &&
      cmd !== 'prepare' &&
      v.project !== undefined) ||
    (v.browse && v.target !== undefined) ||
    (cmd !== 'sessions' &&
      (v.target !== undefined || v['max-permission'] !== undefined || v.browse)) ||
    (v.disable && cmd !== 'sessions' && cmd !== 'discovery') ||
    ((v.preview || v.share) && cmd !== 'discovery') ||
    (cmd === 'discovery' &&
      (!v.cwd?.startsWith('/') || [v.share, v.disable, v.preview].filter(Boolean).length !== 1)) ||
    (cmd !== 'sessions' && cmd !== 'discovery' && cmd !== 'prepare' && v.cwd !== undefined) ||
    (cmd !== 'prepare' && (v.client || v['replace-draft']))
  )
    throw Error(help);
  if (cmd === 'prepare') {
    const service = parseEnv(readFileSync(join(root, 'service.env'), 'utf8'));
    if (
      !service.DB_PATH ||
      !service.SPOOL_PATH ||
      service.EXECUTION_ENABLED !== '1' ||
      (service.AUTH_MODE ?? 'local') !== 'local'
    )
      throw Error('Use the installed local execution service.');
    const paths = files.parse({
      dashboard: resolve(installed, service.DB_PATH),
      spool: resolve(installed, service.SPOOL_PATH),
      port: Number(service.PORT ?? 4310),
      client: v.client ?? join(home, '.local/share/codex-status/dot-pilot/v0.0.23/tunnel-client'),
    });
    accessSync(paths.client, constants.X_OK);
    const { binding, profile } = onTarget(paths, v.project ?? '', v.cwd ?? '');
    ensure(dir);
    const normalized = JSON.stringify({ ...paths, target: binding });
    if (existsSync(configFile) && read(configFile) !== normalized) {
      if (!v['replace-draft'])
        throw Error(
          'A different binding is already prepared. Review it before using --replace-draft.',
        );
      const old = config.parse(JSON.parse(read(configFile)));
      checkUnit();
      if (
        active() ||
        [
          secretFile,
          tunnelFile,
          serviceFile,
          ...[old.spool, paths.spool].map((p) => join(p + '.dot', 'grant.json')),
        ].some(existsSync)
      )
        throw Error('Disconnect the current project before replacing its draft.');
      const backup = join(dir, 'draft-' + randomUUID() + '.json');
      writeFileSync(backup, readFileSync(configFile), { mode: 0o600, flag: 'wx' });
      store(configFile, normalized);
      console.log('Previous inactive draft backed up at', backup);
    } else if (!existsSync(configFile)) store(configFile, normalized);
    console.log(
      'Prepared',
      binding.project,
      'in',
      binding.cwd,
      profile.bypass ? '(coordinator has full bypass)' : '(workspace write)',
    );
    console.log('No service, model, tunnel or subscription started.');
    return;
  }
  privatePath(dir, true);
  const paths = config.parse(JSON.parse(read(configFile))),
    b = paths.target;
  const state = paths.spool + '.dot',
    grantFile = join(state, 'grant.json');
  checkUnit();
  if (cmd === 'stop' || cmd === 'disconnect') {
    if (existsSync(unitFile)) control('disable', '--now', unit);
    if (cmd === 'disconnect') {
      if (existsSync(state)) {
        withSessionLock(state, () => {
          for (const file of [
            grantFile,
            ...descriptionFiles(state),
            policyFile(paths.spool),
            artifactFile(paths.spool),
            sessionFile(paths.spool),
            folderFile(paths.spool),
            join(state, 'results.sqlite'),
            join(state, 'session-updates.sqlite'),
            join(state, 'attention.sqlite'),
          ])
            rmSync(file, { force: true });
        });
      }
      for (const path of [secretFile, tunnelFile, serviceFile]) rmSync(path, { force: true });
    }
    console.log(
      cmd === 'stop'
        ? 'Tunnel stopped. Approved work can continue.'
        : 'Grant withdrawn. Local tunnel credentials and subscriptions removed.',
    );
    return;
  }
  if (cmd === 'artifacts') {
    if (v.project !== b.project || (v.policy !== 'enable' && v.policy !== 'disable'))
      throw Error('Specify the exact connected project and --policy enable or disable.');
    withSessionLock(state, () => {
      const file = artifactFile(paths.spool);
      // Allow withdrawal even if the grant was revoked or enrollment changed.
      if (v.policy === 'disable') return rmSync(file, { force: true });
      const live = activeGrant(paths.spool);
      if (
        !live ||
        live.mode !== 'review' ||
        policyScope(live) !== policyScope({ ...live, ...b }) ||
        JSON.stringify(onTarget(paths, b.project, b.cwd).binding) !== JSON.stringify(b)
      )
        throw Error('Check the active reviewed connection and original enrolled coordinator.');
      const db = new DatabaseSync(paths.dashboard, { readOnly: true, timeout: 2000 });
      try {
        store(file, enableArtifacts(db, paths.spool, live));
      } finally {
        db.close();
      }
    });
    console.log(
      'Artifact handoff policy',
      v.policy,
      'for',
      b.project,
      '· verify with status and refresh the Dot bridge. Each file still needs local review.',
    );
    return;
  }
  const current = activeGrant(paths.spool);
  if (cmd === 'discovery') {
    const cwd = resolve(v.cwd!);
    const selection = () => {
      if (
        !current ||
        activeGrant(paths.spool)?.id !== current.id ||
        policyScope(current) !== policyScope({ ...current, ...b }) ||
        physicalDirectory(cwd) !== cwd
      )
        throw Error('Check the active connection and physical directory.');
      const named = sessionTargets(paths.spool, current).find((t) => t.cwd === cwd);
      const browse = folderPolicy(paths.spool, current);
      const selected =
        named ??
        (browse &&
          sessionTargets(paths.spool, current, selectFolder(browse, current, cwd).name)[0]);
      if (!selected || selected.cwd !== cwd) throw Error('Select an authorized session folder.');
      return selected;
    };
    if (v.preview) {
      const selected = selection();
      const env = parseEnv(readFileSync(join(root, 'service.env'), 'utf8'));
      if (env.REDACTION_FILE) env.REDACTION_FILE = resolve(installed, env.REDACTION_FILE);
      const db = new DatabaseSync(paths.dashboard, { readOnly: true, timeout: 2000 });
      try {
        db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF');
        const preview = await sessionPage(
          db,
          env.LOCAL_COLLECTOR_ID ?? 'local',
          env.MACHINE_NAME ?? 'local-machine',
          selected,
          true,
          undefined,
          0,
          configuredRedactor({ ...process.env, ...env }),
        );
        console.log(JSON.stringify(preview, null, 2));
      } finally {
        db.close();
      }
      return;
    }
    withSessionLock(state, () => {
      const file = descriptionFile(paths.spool, cwd);
      if (v.disable) return rmSync(file, { force: true });
      store(file, descriptionScope(selection()));
    });
    console.log(
      v.disable
        ? 'Stopped sharing derived session descriptions in'
        : 'Sharing derived session titles and summaries with every caller on this private connection in',
      cwd,
    );
    return;
  }
  if (cmd === 'sessions' && v.disable) {
    if (v.cwd !== undefined || v['max-permission'] !== undefined) throw Error(help);
    const name = profileRef.optional().parse(v.target);
    if (existsSync(state)) {
      withSessionLock(state, () => {
        if (!name) {
          rmSync(folderFile(paths.spool), { force: true });
          if (!v.browse) {
            for (const file of descriptionFiles(state)) rmSync(file, { force: true });
            saveTargets(paths.spool, []);
          }
          return;
        }
        const saved = configuredTargets(paths.spool);
        const keep = saved.filter((t) => t.name !== name);
        if (keep.length === saved.length)
          throw Error('No such standalone target. Check status for the exact name.');
        rmSync(descriptionFile(paths.spool, saved.find((t) => t.name === name)!.cwd), {
          force: true,
        });
        // A revoked named checkout cannot silently become a browsable target.
        const file = folderFile(paths.spool);
        if (existsSync(file)) {
          const p = storedFolders(paths.spool);
          const cwd = saved.find((t) => t.name === name)!.cwd;
          if (!p.excluded.includes(cwd))
            store(file, JSON.stringify({ ...p, excluded: [...p.excluded, cwd] }));
        }
        saveTargets(paths.spool, keep);
      });
    }
    console.log(
      `Disabled standalone Dot access for ${name ?? (v.browse ? 'folder browsing' : 'all targets')}. Existing tasks are unchanged.`,
    );
    return;
  }
  if (cmd === 'status') {
    console.log('Project', b.project, '·', b.cwd);
    const actual = onTarget(paths, b.project, b.cwd);
    if (JSON.stringify(actual.binding) !== JSON.stringify(b))
      throw Error('Coordinator or enrolled settings changed. Check the project before connecting.');
    console.log(
      'Grant',
      current?.mode ?? 'not connected',
      '· user service',
      active() ? 'active' : 'inactive',
    );
    console.log(
      'Creation profiles',
      Object.keys(approvedProfiles(paths.spool, b.group)).join(', ') || 'none',
    );
    if (current) {
      const browsing = folderPolicy(paths.spool, current);
      console.log(
        'Folder browsing',
        browsing ? browsing.cwd + ' · maximum ' + browsing.maximum : 'disabled or unavailable',
      );
      const targets = configuredTargets(paths.spool);
      if (!targets.length) console.log('Standalone session target disabled');
      for (const saved of targets)
        console.log(
          'Standalone session target',
          saved.name,
          '· maximum',
          saved.maximum,
          available(saved, current) ? '· available' : '· unavailable',
        );
      const info = await localCall(
        paths.port,
        read(serviceFile),
      )({ op: 'check', project: b.project });
      console.log('Assignment policy', info.assignmentPolicy ?? info.mode);
      console.log(
        'Artifact handoff',
        info.artifacts === true ? 'enabled with local review' : 'disabled',
      );
      console.log(
        'Local access verified. Tunnel client health',
        (await checkHealth(state)) ? 'OK' : 'unconfirmed',
      );
    }
    return;
  }
  if (!['connect', 'start', 'run', 'profiles', 'assignments', 'sessions'].includes(cmd))
    throw Error(help);
  const { binding, profile } = onTarget(paths, b.project, b.cwd);
  if (JSON.stringify(binding) !== JSON.stringify(b))
    throw Error('Project profile or coordinator changed. Check enrollment before reconnecting.');
  if (cmd === 'sessions') {
    if (v.browse) {
      if (!current || policyScope(current) !== policyScope({ ...current, ...b }))
        throw Error('Check the current Dot connection.');
      const p = prepareFolders(current, v.cwd ?? home, v['max-permission'] ?? 'read-only');
      const file = folderFile(paths.spool);
      withSessionLock(state, () => {
        if (activeGrant(paths.spool)?.id !== current.id)
          throw Error('Dot connection changed. Check status.');
        if (existsSync(file)) {
          const prior = folderPolicy(paths.spool, current);
          if (!prior || prior.cwd !== p.cwd || prior.identity !== p.identity)
            throw Error(
              'Disable browsing with sessions --disable --browse before changing its root.',
            );
          // Updating a ceiling must preserve revoked paths and all valid folder handles.
          if (v['max-permission'] === undefined) p.maximum = prior.maximum;
          if (prior.maximum !== p.maximum)
            store(file, JSON.stringify({ ...prior, maximum: p.maximum }));
          return;
        }
        store(file, JSON.stringify(p));
      });
      console.log(
        'Enabled folder browsing and standalone sessions for all callers on this connection under',
        p.cwd,
        '· maximum',
        p.maximum,
      );
      return;
    }
    if (
      !v.target ||
      !v.cwd ||
      !current ||
      policyScope(current) !== policyScope({ ...current, ...b })
    )
      throw Error(
        'Use sessions --target NAME --cwd ABSOLUTE_GIT_ROOT [--max-permission read-only|workspace-write|full-access] on the current connection.',
      );
    const maximum = sessionPermission.parse(v['max-permission'] ?? 'read-only');
    const target = prepareSession(current, v.target, v.cwd, maximum);
    withSessionLock(state, () => {
      if (activeGrant(paths.spool)?.id !== current.id)
        throw Error('Dot connection changed. Check status.');
      const saved = configuredTargets(paths.spool);
      const prior = saved.find((t) => t.name === target.name);
      if (prior) {
        if (JSON.stringify(prior) === JSON.stringify(target)) return;
        throw Error(
          'This name is in use. Disable only that target before changing the checkout or permission.',
        );
      }
      if (saved.some((t) => t.cwd === target.cwd || t.identity === target.identity))
        throw Error('This checkout is already registered. Use its existing target name.');
      saveTargets(paths.spool, [...saved, target]);
      const file = folderFile(paths.spool);
      if (existsSync(file)) {
        const p = storedFolders(paths.spool);
        if (p.excluded.includes(target.cwd))
          store(
            file,
            JSON.stringify({ ...p, excluded: p.excluded.filter((x) => x !== target.cwd) }),
          );
      }
    });
    console.log(
      'Enabled standalone starts and resumes for all callers on this connection',
      v.target,
      '· maximum',
      maximum,
    );
    return;
  }
  if (cmd === 'assignments') {
    if (v.policy !== 'automatic' && v.policy !== 'review') throw Error(help);
    if (
      v.project !== b.project ||
      !current ||
      current.mode !== 'review' ||
      policyScope(current) !== policyScope({ ...current, ...b })
    )
      throw Error('Specify the exact project on the current reviewed connection.');
    const file = policyFile(paths.spool);
    if (v.policy === 'automatic') {
      const db = new DatabaseSync(paths.dashboard, { readOnly: true, timeout: 2000 });
      try {
        if (!eligibleForAutomatic(db, current))
          throw Error(
            'Use a workspace-write lead with scoped tools, sandboxed sessions and no pending permissions.',
          );
      } finally {
        db.close();
      }
      store(file, policyScope(current));
    } else rmSync(file, { force: true });
    console.log(
      'Saved assignment policy',
      v.policy,
      'for',
      b.project,
      '· run status to verify the live policy.',
    );
    return;
  }
  if (cmd === 'profiles') {
    const file = paths.spool + '.creation-profiles.json';
    if (existsSync(file)) {
      console.log(
        'Existing profiles preserved. Review this group in Manage enrollment.',
        Object.keys(approvedProfiles(paths.spool, b.group)),
      );
      return;
    }
    const folder = join(b.cwd, 'worktrees');
    if (physicalDirectory(folder) !== folder)
      throw Error('Use a prepared physical worktrees directory under the project.');
    const settings = {
      root: folder,
      autoBase: v['auto-base'],
      model: profile.model,
      reasoningEffort: v.effort ?? profile.reasoningEffort,
      serviceTier: v.tier ?? profile.serviceTier,
      sandbox: 'workspace-write',
      bypass: false,
      skipGitRepoCheck: false,
      reportTransport: 'stdio',
    };
    const profiles = Object.fromEntries(
      ['worker', 'integration'].map((role) => [
        'project-' + role,
        creationProfile.parse({ ...settings, role }),
      ]),
    );
    console.log(
      'Allow the enrolled coordinator to create worker and integration sessions in prepared Git worktrees under',
      folder,
    );
    console.log(
      'Model',
      settings.model,
      '· effort',
      settings.reasoningEffort ?? 'model default',
      '· tier',
      settings.serviceTier ?? 'model default',
      '· workspace write, no bypass, scoped report tool',
    );
    if (settings.autoBase)
      console.log(
        'Permit automatic isolated worktree creation from pinned commit',
        settings.autoBase,
        'in',
        b.cwd,
      );
    const confirm = 'APPROVE ' + b.project;
    if (ask('Type ' + confirm + ' to write new profiles, or press enter to skip: ') !== confirm)
      return;
    writeFileSync(file, JSON.stringify({ [b.group]: profiles }, null, 2) + '\n', {
      flag: 'wx',
      mode: 0o600,
    });
    console.log('Approved project-worker and project-integration. No sessions started.');
    return;
  }
  accessSync(paths.client, constants.X_OK);
  if (cmd === 'run') {
    if (
      !current ||
      current.group !== b.group ||
      current.coordinator !== b.coordinator ||
      current.project !== b.project ||
      current.profileHash !== b.profileHash
    )
      throw Error('Dot access changed.');
    await runTunnel(
      paths,
      current,
      read(serviceFile),
      tunnelId.parse(read(tunnelFile)),
      secretFile,
    );
    return;
  }
  if (fileURLToPath(import.meta.url) !== cli)
    throw Error('Run connect or start from the installed service.');
  if (cmd === 'connect') {
    if (current || [serviceFile, secretFile, tunnelFile, grantFile].some(existsSync))
      throw Error(
        'Credentials already configured. Use start, or disconnect before replacing them.',
      );
    const mode = v['trust-private-tunnel'] ? 'direct' : 'review';
    console.log(
      'Private project',
      b.project,
      '·',
      b.cwd,
      profile.bypass
        ? '· FULL BYPASS, access outside the project is possible.'
        : '· workspace write',
    );
    console.log(
      'Every caller on this tunnel can read project task identifiers, statuses and shared answers.',
    );
    if (!profile.bypass)
      console.log(
        'Queued group tasks use scoped Codex tools for delegation and reports. Sandbox permissions stay unchanged.',
      );
    if (mode === 'direct')
      console.log(
        'All callers can immediately run arbitrary instructions with the coordinator permissions. Use only a dedicated private tunnel you alone control.',
      );
    else console.log('Review each new brief in Overview → Review requests before it can run.');
    const confirmation = mode === 'direct' ? 'TRUST ' + b.project : 'CONNECT ' + b.project;
    if (ask('Type ' + confirmation + ' to continue: ') !== confirmation) return;
    const tunnel = tunnelId.parse(ask('Tunnel ID (hidden): ', true));
    const secret = z
      .string()
      .regex(/^[!-~]{16,512}$/)
      .parse(ask('Restricted tunnel runtime key (hidden): ', true));
    ensure(state);
    const key = randomBytes(32).toString('base64url');
    store(secretFile, secret);
    store(tunnelFile, tunnel);
    store(serviceFile, key);
    store(
      grantFile,
      JSON.stringify(
        grant.parse({
          ...binding,
          stdio: !profile.bypass,
          mode,
          id: randomUUID(),
          tokenHash: digest(key),
        }),
      ),
    );
  }
  if (!activeGrant(paths.spool)) throw Error('Run connect first.');
  await localCall(paths.port, read(serviceFile))({ op: 'check', project: b.project });
  installUnit();
  control('enable', '--now', unit);
  for (let i = 0; i < 30; i++) {
    if (await checkHealth(state)) {
      console.log(
        'Local connection ready. Rescan the private plugin, check the project name and look up status in Dot.',
      );
      return;
    }
    await delay(1000);
  }
  throw Error(
    'Tunnel health unconfirmed. Use status. Check the private tunnel and restricted key before retrying.',
  );
}
main().catch((e) => {
  // Never forward child error objects, input validation values or credentials.
  console.error(
    e instanceof Error && e.constructor === Error && !('code' in e) && !('status' in e)
      ? e.message
      : 'Dot setup failed. Check the installed version, local service, private files and arguments.',
  );
  process.exitCode = 1;
});
