"""Collect the verified source release and an explicit allowlist of public evidence."""
from pathlib import Path
from datetime import datetime
from zoneinfo import ZoneInfo
import hashlib
import tarfile
import zipfile

root = Path(__file__).resolve().parent.parent
out = root / 'output' / 'delivery'
out.mkdir(parents=True, exist_ok=True)
source = root / 'output/releases/campus-auction-release.tar.gz'
digest = hashlib.sha256(source.read_bytes()).hexdigest()
unique = source.with_name(f'campus-auction-release-{digest[:12]}.tar.gz')
assert unique.read_bytes() == source.read_bytes()
with tarfile.open(source) as archive:
    for line in archive.extractfile('RELEASE-MANIFEST.sha256').read().decode().splitlines():
        expected, name = line.split('  ', 1)
        assert hashlib.sha256(archive.extractfile(name).read()).hexdigest() == expected, name

names = [
    'README.md', f'output/releases/{unique.name}', f'output/releases/{unique.name}.sha256',
    'output/cloud/bid-function.zip', 'output/cloud/bid-sdk-function.zip',
    'output/cloud/maintenance-function.zip',
    'output/demo/campus-auction-cloud-demo.mp4', 'output/demo/timeline.json',
    'output/acceptance/cloud-e2e.json', 'output/acceptance/cloud-finalize.json',
    'output/acceptance/cloud-iam-negative.json', 'output/acceptance/cloud-maintenance-results.txt',
    'output/acceptance/cloud-e2e.mjs', 'output/acceptance/cloud-finish.mjs',
    'output/acceptance/cloud-finalize.mjs', 'output/acceptance/browser-upload.png'
]
names += [p.relative_to(root).as_posix() for p in sorted((root / 'docs').iterdir())
          if p.is_file() and p.suffix in {'.md', '.csv', '.docx'}]
for i in range(1, 18):
    matches = list((root / 'output/acceptance').glob(f'{i:02d}-*.jpg'))
    assert len(matches) == 1, f'Missing or ambiguous screenshot {i:02d}'
    names.append(matches[0].relative_to(root).as_posix())
assert all((root / name).is_file() and 'private' not in name.lower() for name in names)

created = datetime.now(ZoneInfo('Asia/Shanghai')).isoformat(timespec='seconds')
guide = f'''# 校园二手拍卖交易平台：课程交付清单

生成时间：{created}。公网演示：https://121.36.100.86

1. 阅读 README.md、docs/整合验收记录.md 与 docs/整合与部署说明.md。
2. 播放 output/demo/campus-auction-cloud-demo.mp4：118秒真实公网操作截图剪辑，字幕演示，无配音，非连续录屏。
3. 源码发布包：output/releases/{unique.name}；同目录有完整SHA256文件。
   源码哈希：{digest}
   将该tar.gz解压到本目录即可获得backend/frontend/cloud/deploy等源码，然后按README运行。
4. FunctionGraph部署ZIP：output/cloud/。真实操作截图与结构化证据：output/acceptance/。
5. 原需求书、计划、设计、分工、API和AI使用记录在docs/。

65项后端测试、10项Python函数测试、类型检查和构建通过；真实出价/顺延、OBS权限与过期、
130元唯一竞拍订单收货、100元一口价好评、三类维权和50→49模拟提现已验收。
最终16账户、22条资金流水，总额1000000分守恒，issues=[]，平台托管0。
每日北京时间02:00计划已启用，同一handler两次真实维护无重复资金变动；尚未观察首次自然触发。

服务器到期2026-12-27，自动续费关闭。服务器订单32.94元由代金券抵扣，现金0元；
其它云服务最终费用以账户账单为准。所有交易资金均为课程模拟资金。
组员姓名学号、独立人工复核、签字、未决需求最终决定及课程提交信息需本人补齐。

本包不含IAM密钥、维护令牌、服务器环境文件、私有证件、数据库备份、日志或依赖目录。
所有文件SHA256在DELIVERY-MANIFEST.sha256；请勿在公网重新初始化现有演示资金。
'''
guide_path = out / '交付清单.md'
guide_path.write_text(guide)
files = {name: (root / name).read_bytes() for name in sorted(set(names))}
files['交付清单.md'] = guide.encode()
manifest = ''.join(f'{hashlib.sha256(data).hexdigest()}  {name}\n' for name, data in sorted(files.items()))
files['DELIVERY-MANIFEST.sha256'] = manifest.encode()
bundle = out / 'campus-auction-delivery-20261128.zip'
with zipfile.ZipFile(bundle, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=6) as archive:
    for name, data in sorted(files.items()):
        info = zipfile.ZipInfo(name, date_time=(2026, 11, 28, 0, 0, 0))
        info.compress_type = zipfile.ZIP_DEFLATED
        info.external_attr = 0o100644 << 16
        archive.writestr(info, data)
with zipfile.ZipFile(bundle) as archive:
    assert archive.testzip() is None
    for line in manifest.splitlines():
        expected, name = line.split('  ', 1)
        assert hashlib.sha256(archive.read(name)).hexdigest() == expected, name
checksum = hashlib.sha256(bundle.read_bytes()).hexdigest()
bundle.with_name(bundle.name + '.sha256').write_text(f'{checksum}  {bundle.name}\n')
print(f'Verified {bundle}: {len(files)} files, {bundle.stat().st_size} bytes')
print(f'Source SHA256: {digest}')
print(f'Delivery SHA256: {checksum}')
