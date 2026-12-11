"""生成两个 FunctionGraph 部署包，显式白名单排除数据与凭证。"""
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED

root = Path(__file__).resolve().parent
out = root / 'dist'
out.mkdir(exist_ok=True)
with ZipFile(out / 'bid-function.zip','w',ZIP_DEFLATED) as z:
    for path, target in [('cloud/bid_handler.py','bid_handler.py'),
                         ('campus_c/__init__.py','campus_c/__init__.py'),
                         ('campus_c/rules.py','campus_c/rules.py')]:
        z.write(root/path,target)
with ZipFile(out / 'maintenance-function.zip','w',ZIP_DEFLATED) as z:
    z.write(root/'cloud/maintenance_handler.py','maintenance_handler.py')
print('部署包已生成：dist/bid-function.zip、dist/maintenance-function.zip')
