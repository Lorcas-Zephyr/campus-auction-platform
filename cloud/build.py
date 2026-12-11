from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED
root = Path(__file__).resolve().parent
out = root.parent / 'output' / 'cloud'
out.mkdir(parents=True, exist_ok=True)
for name, files in [('bid-function', ['bid_handler.py', 'rules.py']), ('bid-sdk-function', ['sdk_handler.py', 'rules.py']), ('maintenance-function', ['maintenance_handler.py'])]:
    with ZipFile(out / (name + '.zip'), 'w', ZIP_DEFLATED) as z:
        for file in files:
            z.write(root / file, file)
    print(out / (name + '.zip'))
