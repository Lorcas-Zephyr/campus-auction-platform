#!/usr/bin/env bash
set -euo pipefail
if [[ "$(id -u)" != 0 ]]; then echo 'Run as root on the dedicated server' >&2; exit 1; fi
umask 022
cd /opt/campus-auction
sha256sum --check --status RELEASE-MANIFEST.sha256
set -a
source /etc/campus-auction.env
set +a
node --input-type=module <<'JS'
const required=['DATABASE_URL','PUBLIC_URL','INTERNAL_JOB_TOKEN','OBS_BUCKET','OBS_ENDPOINT','OBS_ACCESS_KEY','OBS_SECRET_KEY'];
for(const key of required)if(!process.env[key])throw new Error('Missing setting: '+key);
if(process.env.BID_JUDGE_MODE!=='FUNCTIONGRAPH'||process.env.ASSET_STORAGE!=='OBS')throw new Error('Cloud release requires FUNCTIONGRAPH and OBS');
if(process.env.INTERNAL_JOB_TOKEN.length<24)throw new Error('Task secret must be at least 24 characters');
if(process.env.FUNCTIONGRAPH_BID_URN){
 for(const key of ['HUAWEICLOUD_PROJECT_ID','HUAWEICLOUD_ACCESS_KEY','HUAWEICLOUD_SECRET_KEY'])if(!process.env[key])throw new Error('Missing setting: '+key);
}else if(!/^https:\/\//.test(process.env.FUNCTIONGRAPH_BID_URL??'')||(process.env.C_FUNCTION_SECRET??'').length<24)throw new Error('Configure IAM function URN or authenticated HTTPS gateway');
if(!/^https:\/\//.test(process.env.OBS_ENDPOINT))throw new Error('OBS endpoint must use HTTPS');
if(!/^https?:\/\/[A-Za-z0-9.-]+(?::[0-9]+)?$/.test(process.env.PUBLIC_URL))throw new Error('PUBLIC_URL must be an HTTP(S) origin');
JS
npm ci --include=dev
npm run build
# npm can preserve private package modes; the service user must own the built
# release before running migrations, not only after pruning dependencies.
chown -R campus:campus /opt/campus-auction
# Keep database credentials out of command-line arguments and logs.
runuser -u campus --preserve-environment -- node dist/scripts/migrate.js
if [[ "${DEPLOY_SEED_DEMO:-false}" == true ]]; then
  runuser -u campus --preserve-environment -- env NODE_ENV=development ALLOW_DEMO_SEED=true node dist/scripts/seed.js
fi
npm prune --omit=dev
chown -R campus:campus /opt/campus-auction
install -m 644 deploy/campus.service /etc/systemd/system/campus.service
python3 deploy/caddy-config.py > /etc/caddy/Caddyfile
caddy validate --config /etc/caddy/Caddyfile
systemctl daemon-reload
systemctl enable campus caddy
systemctl restart campus
for attempt in {1..20}; do
  if curl --silent --fail http://127.0.0.1:3000/health; then break; fi
  sleep 1
done
curl --silent --show-error --fail http://127.0.0.1:3000/health
systemctl reload-or-restart caddy
printf '\nService ready: %s\n' "$PUBLIC_URL"
