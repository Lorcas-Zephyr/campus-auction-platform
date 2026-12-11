"""Import a user-created IAM CSV into the server's private environment file.

Never prints credentials or changes the IAM identity/permissions.
"""
import argparse
import csv
import os
from pathlib import Path
import shlex
import shutil
import tempfile


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('credentials', type=Path)
    args = parser.parse_args()
    if os.geteuid() != 0:
        parser.error('Run as root on the dedicated server')
    target = Path('/etc/campus-auction.env')
    if not target.is_file() or args.credentials.is_symlink():
        parser.error('Private environment or regular credentials file missing')
    args.credentials.chmod(0o600)
    with args.credentials.open(encoding='utf-8-sig', newline='') as stream:
        rows = list(csv.DictReader(stream))
    if len(rows) != 1:
        parser.error('Expected exactly one IAM user in the CSV')
    row = {key.strip().lower(): (value or '').strip() for key, value in rows[0].items()}
    if row.get('user name') != 'campus-auction-app':
        parser.error('Expected the project-specific campus-auction-app identity')
    ak, sk = row.get('access key id', ''), row.get('secret access key', '')
    if not 16 <= len(ak) <= 64 or not 24 <= len(sk) <= 128 or any(c.isspace() for c in ak + sk):
        parser.error('Missing or invalid access key fields')
    updates = {
        'BID_JUDGE_MODE': 'FUNCTIONGRAPH',
        'FUNCTIONGRAPH_BID_URN': 'urn:fss:cn-north-4:01a1d61971fb77feb4d1bc321fba62dd:function:default:campus-auction-bid:latest',
        'HUAWEICLOUD_REGION': 'cn-north-4',
        'HUAWEICLOUD_PROJECT_ID': '01a1d61971fb77feb4d1bc321fba62dd',
        'HUAWEICLOUD_ACCESS_KEY': ak,
        'HUAWEICLOUD_SECRET_KEY': sk,
        'HUAWEICLOUD_SECURITY_TOKEN': '',
        'ASSET_STORAGE': 'OBS',
        'OBS_BUCKET': 'campus-auction-20261127-w5f9',
        'OBS_ENDPOINT': 'https://obs.cn-north-4.myhuaweicloud.com',
        'OBS_ACCESS_KEY': ak,
        'OBS_SECRET_KEY': sk,
        'OBS_SECURITY_TOKEN': '',
    }
    lines = []
    for line in target.read_text().splitlines():
        key = line.split('=', 1)[0].strip()
        if key not in updates:
            lines.append(line)
    lines.extend(f'{key}={shlex.quote(value)}' for key, value in updates.items())
    fd, name = tempfile.mkstemp(prefix='.campus-env-', dir=target.parent)
    try:
        with os.fdopen(fd, 'w') as stream:
            stream.write('\n'.join(lines) + '\n')
            stream.flush()
            os.fsync(stream.fileno())
        shutil.chown(name, user='root', group='campus')
        os.chmod(name, 0o640)
        os.replace(name, target)
    finally:
        if os.path.exists(name):
            os.unlink(name)
    print('Configured FunctionGraph IAM and private OBS; credentials omitted.')


if __name__ == '__main__':
    main()
