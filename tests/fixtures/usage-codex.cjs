#!/usr/bin/env node
// Test homes double as fixture storage. No network or real login.
const fs = require('node:fs');
const path = require('node:path');
const input = require('node:readline').createInterface({ input: process.stdin });
const managed = process.argv.includes('cli_auth_credentials_store="file"');
const home = process.env.CODEX_HOME || path.join(process.env.HOME, '.codex');
if (
  (managed ? home !== process.cwd() : process.argv.includes('-c')) ||
  process.env.VIEWER_PASSWORD ||
  process.env.OPENAI_API_KEY
)
  process.exit(1);
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');
input.on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  const reply = (result) => send({ id, result });
  switch (method) {
    case 'initialize':
      return reply({});
    case 'initialized':
      return;
    case 'account/login/start':
      if (!managed || params.type !== 'chatgptDeviceCode') process.exit(1);
      reply({
        loginId: 'fixture',
        verificationUrl: 'https://auth.openai.com/codex/device',
        userCode: 'FIXTURE-CODE',
      });
      const timer = setInterval(() => {
        if (!fs.existsSync('approve-login')) return;
        clearInterval(timer);
        fs.writeFileSync('signed-in', 'fixture');
        send({ method: 'account/login/completed', params: { loginId: 'fixture', success: true } });
      }, 50);
      return;
    case 'account/read':
      return reply({
        account: fs.existsSync(path.join(home, 'signed-in'))
          ? {
              type:
                fs.readFileSync(path.join(home, 'signed-in'), 'utf8') === 'api'
                  ? 'apiKey'
                  : 'chatgpt',
              email: 'private@example.test',
            }
          : null,
      });
    case 'account/rateLimits/read': {
      const used = fs.existsSync(path.join(home, 'redeemed'));
      return reply({
        rateLimitsByLimitId: {
          codex: {
            limitName: 'Codex',
            planType: 'plus',
            primary: { usedPercent: used ? 0 : 72, windowDurationMins: 90 },
            secondary: {},
          },
          spark: { limitName: 'Spark', custom: { usedPercent: 103, windowDurationMins: 40 } },
        },
        rateLimitResetCredits: {
          availableCount: used ? 0 : 1,
          credits: used
            ? []
            : [
                {
                  id: 'soon',
                  resetType: 'codexRateLimits',
                  status: 'available',
                  expiresAt: Math.floor(Date.now() / 1000) + 240,
                },
              ],
        },
      });
    }
    case 'account/rateLimitResetCredit/consume':
      if (!managed || params.creditId !== 'soon' || !params.idempotencyKey) process.exit(1);
      fs.writeFileSync('redeemed', params.idempotencyKey, { flag: 'wx' });
      return reply({ outcome: 'reset' });
    default:
      process.exit(1);
  }
});
