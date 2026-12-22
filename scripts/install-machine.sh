#!/usr/bin/env bash
set -euo pipefail
umask 077
[[ "$(uname -s)" == Linux ]] || { echo 'One-click installation currently supports Linux. Use the manual Node.js setup or connect to a Linux machine.' >&2; exit 1; }
command -v node >/dev/null || { echo 'Install Node.js 24.15+ (24.x) first.' >&2; exit 1; }
node -e 'const [major,minor]=process.versions.node.split(".").map(Number);if(major!==24||minor<15)process.exit(1)' || { echo 'Node.js 24.15+ (24.x) is required.' >&2; exit 1; }
command -v codex >/dev/null || { echo 'Install Codex CLI and sign in with codex login before installing this service.' >&2; exit 1; }
if [[ "${CODEX_STATUS_NO_SERVICE:-0}" != 1 ]]; then
  command -v systemctl >/dev/null || { echo 'A systemd user session is required; see manual setup.' >&2; exit 1; }
fi
source_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
app_dir="$HOME/.local/lib/codex-status"
config_dir="$HOME/.config/codex-status"
unit_dir="$HOME/.config/systemd/user"
if [[ -n "${CODEX_STATUS_INSTALL_ROOT:-}" ]]; then
  app_dir="$CODEX_STATUS_INSTALL_ROOT/app"
  config_dir="$CODEX_STATUS_INSTALL_ROOT/config"
  unit_dir="$CODEX_STATUS_INSTALL_ROOT/units"
fi
node_bin="$(command -v node)"
mkdir -p "$app_dir" "$unit_dir" "$config_dir"
if [[ "$source_dir" != "$app_dir" ]]; then
  cp -R "$source_dir/dist" "$source_dir/web-dist" "$source_dir/native-dist" "$source_dir/node_modules" "$source_dir/scripts" "$app_dir/"
  cp "$source_dir/package.json" "$source_dir/package-lock.json" "$app_dir/"
fi
# An archive update without configuration arguments keeps both private files byte-for-byte.
if [[ $# -gt 0 || ! -f "$config_dir/service.env" || ! -f "$config_dir/collector.env" ]]; then
  "$node_bin" "$app_dir/scripts/configure-machine.mjs" "${1:-}" "${2:-}" "${3:-}"
fi
# Preserve the current executable search path so a user-service can find the existing Codex.
"$node_bin" --input-type=module - "$app_dir" "$config_dir" "$unit_dir" "$node_bin" <<'NODE'
import {writeFileSync} from 'node:fs';
const [app,config,units,node]=process.argv.slice(2);
const quote=s=>'"'+s.replaceAll('\\','\\\\').replaceAll('"','\\"').replaceAll('%','%%')+'"';
// These directives take a single literal path, not a quoted command-line word.
const unitPath=s=>s.replaceAll('%','%%');
for(const [name,entry,env,args] of [['codex-status','server/main.js','service.env',''],['codex-status-collector','collector/cli.js','collector.env',' daemon']]){
// A joint restart stops the old collector first and starts the new server first.
const after=name.endsWith('collector')?'network-online.target codex-status.service':'network-online.target';
const unit=`[Unit]\nDescription=Codex Status ${name.endsWith('collector')?'collector':'local service'}\nAfter=${after}\n\n[Service]\nType=simple\nWorkingDirectory=${unitPath(app)}\nEnvironmentFile=${unitPath(config+'/'+env)}\nEnvironmentFile=-${unitPath(config+'/network.env')}\nEnvironment=${quote('PATH='+process.env.PATH)}\nExecStart=${quote(node)} ${quote(app+'/dist/'+entry)}${args}\nRestart=on-failure\nRestartSec=5\nUMask=0077\n\n[Install]\nWantedBy=default.target\n`;
writeFileSync(units+'/'+name+'.service',unit,{mode:0o600});}
NODE
if [[ "${CODEX_STATUS_NO_SERVICE:-0}" == 1 ]]; then
  echo 'Runtime and private configuration prepared; services were not started.'
  exit 0
fi
systemctl --user daemon-reload
for service in codex-status codex-status-collector; do
  if [[ "$service" == codex-status ]]; then env_name=service.env; else env_name=collector.env; fi
  loaded_env="$(systemctl --user show "$service.service" --property=EnvironmentFiles --value)"
  [[ "$loaded_env" == *"$config_dir/$env_name"* ]] || { echo 'systemd did not load the generated service configuration; setup stopped.' >&2; exit 1; }
done
systemctl --user enable --now codex-status.service codex-status-collector.service
systemctl --user restart codex-status.service codex-status-collector.service
echo 'Service started. Return to the website; it will verify the authenticated connection.'
