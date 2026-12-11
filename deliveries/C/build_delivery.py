"""按明确清单打包交付文件，排除虚拟环境、演示数据和凭证。"""
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED

root = Path(__file__).resolve().parent
output = root.parent / '成员C交付包.zip'
files = [root / name for name in (
    'README.md', '.gitignore', 'requirements-cloud.txt', 'build_cloud.py',
    'build_delivery.py', '启动演示.ps1', '运行测试.ps1',
)]
for folder in ('campus_c','cloud','tests','web','docs'):
    files.extend(p for p in (root / folder).rglob('*')
                 if p.is_file() and '__pycache__' not in p.parts
                 and p.suffix in {'.py','.md','.json','.js','.html','.css'})
files.extend(root / 'dist' / name for name in ('bid-function.zip','maintenance-function.zip'))
with ZipFile(output,'w',ZIP_DEFLATED) as z:
    for path in sorted(files):
        z.write(path, '成员C/' + path.relative_to(root).as_posix())
with ZipFile(output) as z:
    assert z.testzip() is None
    assert not any('/data/' in name or '/.venv/' in name or name.endswith('.env') for name in z.namelist())
print(f'已生成 {output.name}，共 {len(files)} 个文件，未包含数据库、令牌和虚拟环境。')
