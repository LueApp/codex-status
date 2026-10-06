# Agent instructions

## Service releases and update discovery

- When a change affects installed backend or collector behavior, bump the service version in `package.json` and keep `package-lock.json` synchronized. Use a patch, minor, or major increment according to the change.
- `/api/health` reports the installed version from `package.json`. The website compares it with `site-dist/downloads/manifest.json`; `npm run site:build` packages both the published version and the matching runtime archive. Without a version bump, installed services will not discover the update.
- Before release, run `npm run site:build` and confirm the manifest version and runtime archive were generated. Push the release branch so the configured website build can publish the installer and manifest. Do not claim publication until the hosted manifest confirms it.
- Update the local service through the supported update panel or installer after active runs finish. Installation restarts the service and collector; do not restart either while executions are active. Preserve the existing private configuration and databases.
