"""Package the explicit release allowlist; never include .env, credentials or demo data."""
from pathlib import Path
import gzip
import hashlib
import io
import shutil
import tarfile

root = Path(__file__).resolve().parent.parent
out = root / 'output' / 'releases'
out.mkdir(parents=True, exist_ok=True)
paths = [root / name for name in ('package.json', 'package-lock.json', '.env.example', 'README.md', 'compose.yaml')]
for folder, suffixes in [('backend', {'.ts', '.sql', '.json'}), ('frontend', {'.html', '.js', '.css', '.svg'}),
                         ('cloud', {'.py'}), ('deploy', {'.py', '.sh', '.service'}),
                         ('docs', {'.md', '.csv', '.docx'})]:
    paths += [p for p in (root / folder).rglob('*') if p.is_file() and not p.is_symlink()
              and p.suffix in suffixes and not any(part.startswith('.') or part in {'node_modules', '__pycache__', 'dist'}
                                                   for part in p.relative_to(root / folder).parts)]
paths.append(root / 'deploy' / 'Caddyfile')
paths = sorted(set(paths), key=lambda p: p.relative_to(root).as_posix())
manifest = ''.join(f'{hashlib.sha256(p.read_bytes()).hexdigest()}  {p.relative_to(root).as_posix()}\n' for p in paths).encode()
archive = out / 'campus-auction-release.tar.gz'
with archive.open('wb') as raw, gzip.GzipFile(filename='', fileobj=raw, mode='wb', mtime=0) as compressed:
    with tarfile.open(fileobj=compressed, mode='w') as tar:
        for path in paths:
            info = tar.gettarinfo(str(path), arcname=path.relative_to(root).as_posix())
            info.uid = info.gid = info.mtime = 0
            info.uname = info.gname = ''
            with path.open('rb') as data:
                tar.addfile(info, data)
        info = tarfile.TarInfo('RELEASE-MANIFEST.sha256')
        info.size = len(manifest)
        info.mode = 0o644
        tar.addfile(info, io.BytesIO(manifest))
checksum = out / (archive.name + '.sha256')
digest = hashlib.sha256(archive.read_bytes()).hexdigest()
checksum.write_text(f'{digest}  {archive.name}\n')
unique = out / f'campus-auction-release-{digest[:12]}.tar.gz'
shutil.copyfile(archive, unique)
unique.with_name(unique.name + '.sha256').write_text(f'{digest}  {unique.name}\n')
print(archive)
print(unique)
print(f'{len(paths)} source files; checksum: {checksum}')
