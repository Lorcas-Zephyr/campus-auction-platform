#!/usr/bin/env bash
# Public IP certificates use the CA's shortlived profile and automatic renewal.
set -euo pipefail
[[ "$(id -u)" == 0 ]] || { echo 'Run as root' >&2; exit 1; }
cd /opt/campus-auction
tls_temp=$(mktemp -d)
trap 'rm -rf "$tls_temp"' EXIT
caddy_version=2.11.9
package="caddy_${caddy_version}_linux_amd64.deb"
[[ "$(uname -m)" == x86_64 ]] || { echo 'This pinned package requires amd64' >&2; exit 1; }
base="https://github.com/caddyserver/caddy/releases/download/v${caddy_version}"
# Official v2.11.9 checksums.txt uses SHA-512, verified when pinning this release.
expected=3379dbb17ecce723b6cb07a3341a9b921bd38548b370df65f6cdae0eb8b6424d1fd1db37cb4ee02649d253d06cba0580e9d649d3f54e895ae10066e88ae127f9
installed_version=$(caddy version 2>/dev/null | cut -d ' ' -f 1 || true)
if [[ "$installed_version" != "v$caddy_version" ]]; then
  package_path=${1:-$tls_temp/$package}
  if [[ $# == 0 ]]; then
    curl --fail --location --retry 2 --max-time 600 "$base/$package" -o "$package_path"
  fi
  printf '%s  %s\n' "$expected" "$package_path" | sha512sum --check --status
  apt-get install -y "$package_path"
fi
cp -a /etc/caddy/Caddyfile "$tls_temp/Caddyfile.previous"
PUBLIC_URL=https://121.36.100.86 python3 deploy/caddy-config.py > "$tls_temp/Caddyfile"
caddy validate --config "$tls_temp/Caddyfile" --adapter caddyfile
install -m 644 "$tls_temp/Caddyfile" /etc/caddy/Caddyfile
systemctl reload-or-restart caddy
tls_ok=false
for attempt in {1..20}; do
  # A 502 is expected before the app starts; this probe verifies trusted TLS only.
  if curl --silent --show-error --max-time 5 --output /dev/null https://121.36.100.86/health; then tls_ok=true; break; fi
  sleep 2
done
if [[ "$tls_ok" != true ]]; then
  install -m 644 "$tls_temp/Caddyfile.previous" /etc/caddy/Caddyfile
  systemctl reload-or-restart caddy
  echo 'Trusted TLS was not verified; restored previous Caddy configuration' >&2
  exit 1
fi
python3 - <<'PY'
from pathlib import Path
p=Path('/etc/campus-auction.env')
lines=[line for line in p.read_text().splitlines() if line.split('=',1)[0] not in {'PUBLIC_URL','CORS_ORIGIN'}]
p.write_text('\n'.join(lines+['PUBLIC_URL=https://121.36.100.86','CORS_ORIGIN=https://121.36.100.86'])+'\n')
PY
echo 'Trusted public IP HTTPS verified; PUBLIC_URL and CORS_ORIGIN updated. Update OBS CORS before browser uploads.'
