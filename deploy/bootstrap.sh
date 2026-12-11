#!/usr/bin/env bash
# Run as root on the dedicated Ubuntu 24.04 Huawei server, after uploading release.tar.gz.
set -euo pipefail
if [[ "$(id -u)" != 0 ]]; then echo 'Run as root on the dedicated server' >&2; exit 1; fi
apt-get update
apt-get install -y ca-certificates curl gnupg openssl xz-utils postgresql postgresql-contrib caddy
systemctl enable --now postgresql
# Node.js from the official Node distribution. Verify published checksum before installation.
node_version=v24.11.1
node_arch=x64
case "$(uname -m)" in aarch64) node_arch=arm64;; x86_64) ;; *) exit 1;; esac
node_temp=$(mktemp -d)
curl --fail --location "https://nodejs.org/dist/${node_version}/node-${node_version}-linux-${node_arch}.tar.xz" -o "$node_temp/node.tar.xz"
curl --fail --location "https://nodejs.org/dist/${node_version}/SHASUMS256.txt" -o "$node_temp/SHASUMS256.txt"
node_expected=$(awk -v name="node-${node_version}-linux-${node_arch}.tar.xz" '$2==name {print $1}' "$node_temp/SHASUMS256.txt")
printf '%s  %s\n' "$node_expected" "$node_temp/node.tar.xz" | sha256sum --check --status
tar -xJf "$node_temp/node.tar.xz" --strip-components=1 -C /usr
rm -r "$node_temp"
id campus >/dev/null 2>&1 || useradd --system --create-home --shell /bin/bash campus
install -d -o campus -g campus /opt/campus-auction
# Create database without revealing its password; the same value is written to the private env file.
if [[ ! -e /etc/campus-auction.env ]]; then
  db_password=$(openssl rand -hex 24)
  task_secret=$(openssl rand -hex 32)
  runuser -u postgres -- psql -v ON_ERROR_STOP=1 -v pass="$db_password" <<'SQL'
CREATE USER campus WITH PASSWORD :'pass';
CREATE DATABASE campus OWNER campus;
SQL
  umask 077
  cat > /etc/campus-auction.env <<ENV
DATABASE_URL=postgres://campus:${db_password}@127.0.0.1:5432/campus
HOST=127.0.0.1
PORT=3000
NODE_ENV=production
FIXED_PAYMENT_MODE=ESCROW_CONFIRM
CORS_ORIGIN=http://121.36.100.86
PUBLIC_URL=http://121.36.100.86
INTERNAL_JOB_TOKEN=${task_secret}
BID_JUDGE_MODE=FUNCTIONGRAPH
FUNCTIONGRAPH_BID_URN=urn:fss:cn-north-4:01a1d61971fb77feb4d1bc321fba62dd:function:default:campus-auction-bid:latest
HUAWEICLOUD_REGION=cn-north-4
HUAWEICLOUD_PROJECT_ID=01a1d61971fb77feb4d1bc321fba62dd
HUAWEICLOUD_ACCESS_KEY=
HUAWEICLOUD_SECRET_KEY=
HUAWEICLOUD_SECURITY_TOKEN=
FUNCTIONGRAPH_BID_URL=
C_FUNCTION_SECRET=
ASSET_STORAGE=OBS
OBS_BUCKET=
OBS_ENDPOINT=https://obs.cn-north-4.myhuaweicloud.com
OBS_ACCESS_KEY=
OBS_SECRET_KEY=
ENABLE_DEMO_CLOCK=false
ALLOW_DEMO_SEED=false
OBS_SECURITY_TOKEN=
ENV
  chown root:campus /etc/campus-auction.env
  chmod 640 /etc/campus-auction.env
fi
printf '%s\n' 'Upload release to /opt/campus-auction, complete /etc/campus-auction.env, then run deploy/install.sh'
