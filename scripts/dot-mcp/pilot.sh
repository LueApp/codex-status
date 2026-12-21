#!/usr/bin/env bash
# Synthetic data only. "check" runs entirely on loopback. Hosted transport requires
# the explicit "connect" command and an interactive terminal.
set -euo pipefail
set +x
umask 077
cd "$(dirname "$0")/../.."
mode=${1:-check}
if [[ $# -gt 1 || ( $mode != check && $mode != connect ) ]]; then
  echo "Usage: bash scripts/dot-mcp/pilot.sh [check|connect]" >&2
  exit 2
fi
client=${TUNNEL_CLIENT:-"$HOME/.local/share/codex-status/dot-pilot/v0.0.23/tunnel-client"}
if [[ ! -x $client ]]; then client=$(command -v tunnel-client || true); fi
[[ -x $client ]] || { echo "See docs/dot-mcp.md to locate tunnel-client." >&2; exit 1; }
if [[ $mode == connect && ! -t 0 ]]; then echo "Use an interactive terminal for connect." >&2; exit 2; fi
work=$(mktemp -d /tmp/status-dot.XXXXXXXX)
export XDG_STATE_HOME="$work"
cleanup() {
  if [[ -n ${proxy:-} ]]; then kill "$proxy" 2>/dev/null || :; wait "$proxy" 2>/dev/null || :; fi
  if [[ -n ${adapter:-} ]]; then kill "$adapter" 2>/dev/null || :; wait "$adapter" 2>/dev/null || :; fi
  rm -rf -- "$work"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
wait_ready() {
  for ((i=0; i<160; i++)); do
    kill -0 "$1" 2>/dev/null || return 1
    if [[ -s $2 ]]; then return 0; fi
    sleep 0.1
  done
  echo "Startup timed out." >&2
  return 1
}
node --import tsx scripts/dot-mcp.ts demo >"$work/status" &
adapter=$!
key="$work/codex-status/dot-mcp/demo/client.key"
wait_ready "$adapter" "$key"
for ((i=0; i<50; i++)); do
  if grep -q '^http://127.0.0.1:43127/mcp' "$work/status"; then break; fi
  sleep 0.1
done
grep -q '^http://127.0.0.1:43127/mcp' "$work/status" && kill -0 "$adapter" || exit 1
cat > "$work/client.yaml" <<EOF
config_version: 1
mcp:
  server_urls:
    - channel: main
      url: http://127.0.0.1:43127/mcp
  oauth_discovery: disabled
  extra_headers:
    X-Internal-Auth: file:$key
  discovery_extra_headers:
    X-Internal-Auth: file:$key
EOF

if [[ $mode == check ]]; then
  env -i HOME="$work" PATH=/usr/bin:/bin "$client" dev proxy \
    --profile-file "$work/client.yaml" --duration 45s --url-file "$work/proxy.json" >"$work/proxy.log" 2>&1 &
  proxy=$!
  wait_ready "$proxy" "$work/proxy.json"
  node --import tsx scripts/dot-mcp.ts block
  node --input-type=module - "$work/proxy.json" <<'JS'
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const url = new URL(JSON.parse(readFileSync(process.argv[2], 'utf8')).mcp_url);
assert.equal(url.hostname,'127.0.0.1');
let id = 0;
async function call(method, params = {}) {
  const response = await fetch(url, {method:'POST', redirect:'error', signal:AbortSignal.timeout(5000),
    headers:{'content-type':'application/json',accept:'application/json, text/event-stream'},
    body:JSON.stringify({jsonrpc:'2.0',id:++id,method,params})});
  assert.equal(response.status,200);
  const data = await response.json();
  assert.equal(data.id,id);
  assert(!data.error);
  return data.result;
}
const result=await call('initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'pilot',version:'1'}});
assert(result.capabilities.events);
assert.deepEqual((await call('tools/list')).tools.map(t=>t.name),['get_project_status']);
assert.deepEqual((await call('events/list')).events.map(e=>e.name),['status.attention_required']);
const status = JSON.parse((await call('tools/call',{name:'get_project_status',arguments:{project:'demo'}})).content[0].text);
assert.deepEqual(status.tasks,[{task:'EXHIBIT',revision:2,state:'ended',accepted:false,report:'blocked'}]);
console.log('PASS - local tunnel, MCP tool and event discovery, synthetic status',status);
JS
  exit
fi

# Keep the runtime key out of argv, history, files and the adapter process.
echo 'After startup, connect the private demo plugin and ask Dot to watch demo.'
env -i PATH=/usr/bin:/bin HOME="$work" bash --noprofile --norc -c '
  set -euo pipefail
  read -r -p "Pilot tunnel ID: " CONTROL_PLANE_TUNNEL_ID
  [[ $CONTROL_PLANE_TUNNEL_ID == tunnel_?* ]] || exit 2
  read -rs -p "Restricted runtime key (hidden): " CONTROL_PLANE_API_KEY
  echo
  [[ -n $CONTROL_PLANE_API_KEY ]] || exit 2
  export CONTROL_PLANE_TUNNEL_ID CONTROL_PLANE_API_KEY
  "$1" doctor --config "$HOME/client.yaml" --health.listen-addr 127.0.0.1:0
  exec timeout --kill-after=10 600 "$1" run --config "$HOME/client.yaml" --health.listen-addr 127.0.0.1:0
' pilot "$client" </dev/tty &
proxy=$!
check_running() {
  if ! kill -0 "$proxy" 2>/dev/null || ! kill -0 "$adapter" 2>/dev/null; then
    echo 'Pilot stopped before delivery.' >&2
    exit 1
  fi
}
until grep -q '^Subscription verified for demo' "$work/status"; do
  check_running
  sleep 1
done
echo 'Subscription verified. Sending one synthetic blocker.'
node --import tsx scripts/dot-mcp.ts block
for ((i=0; i<80; i++)); do
  check_running
  if grep -q '^evt_.* acknowledged' "$work/status"; then
    grep '^evt_' "$work/status"
    echo 'Check Dot for EXHIBIT r2. Stop monitoring in Dot, then press Ctrl+C here.'
    wait "$proxy"
    exit
  fi
  sleep 1
done
grep '^evt_' "$work/status" || true
echo 'No webhook acknowledgment. Inspect the plugin and stop monitoring in Dot.' >&2
exit 1
