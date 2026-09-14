import { existsSync, writeFileSync, readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
const secret = () => randomBytes(32).toString('hex');
if (existsSync('.env') || existsSync('.collector.env')) {
  console.error(
    'Local configuration already exists. Files were left unchanged. Use .env.example and .collector.env.example to configure missing files.',
  );
  process.exit(1);
}
const token = secret();
writeFileSync(
  '.env',
  `HOST=127.0.0.1\nPORT=4310\nAUTH_MODE=local\nVIEWER_PASSWORD=${secret()}\nSESSION_SECRET=${secret()}\nCOLLECTOR_TOKENS='${JSON.stringify({ local: token })}'\nDB_PATH=./data/dashboard.sqlite\nENABLE_DEMO=1\nCOOKIE_SECURE=0\nEXECUTION_ENABLED=1\nLOCAL_COLLECTOR_ID=local\nMACHINE_NAME=local-machine\nSPOOL_PATH=./data/collector.sqlite\nPAIRING_PATH=./data/pairing.json\nALLOWED_ORIGINS='["https://codex-status.lue-app.com","http://127.0.0.1:4320"]'\n`,
  { mode: 0o600 },
);
writeFileSync(
  '.collector.env',
  `DASHBOARD_URL=http://127.0.0.1:4310\nCOLLECTOR_ID=local\nCOLLECTOR_TOKEN=${token}\nMACHINE_NAME=local-machine\nSPOOL_PATH=./data/collector.sqlite\nCAPTURE_OUTPUT=0\nMAX_OUTPUT_CHARS=4000\n`,
  { mode: 0o600 },
);
console.log(
  'Created private .env and .collector.env files. Open .env to get VIEWER_PASSWORD. Demo data is enabled for local preview.',
);
