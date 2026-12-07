#!/usr/bin/env node
// A private account home doubles as fixture storage. No network or real login.
const fs = require('node:fs');
const input = require('node:readline').createInterface({ input: process.stdin });
if (
  process.env.CODEX_HOME !== process.cwd() ||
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
      if (params.type !== 'chatgptDeviceCode') process.exit(1);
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
        account: fs.existsSync('signed-in')
          ? { type: 'chatgpt', email: 'private@example.test' }
          : null,
      });
    case 'account/rateLimits/read': {
      const used = fs.existsSync('redeemed');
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
      if (params.creditId !== 'soon' || !params.idempotencyKey) process.exit(1);
      fs.writeFileSync('redeemed', params.idempotencyKey, { flag: 'wx' });
      return reply({ outcome: 'reset' });
    default:
      process.exit(1);
  }
});
