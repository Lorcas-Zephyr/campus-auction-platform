"""Build a captioned MP4 from the project's recorded public-browser screenshots."""
from pathlib import Path
import json
import subprocess
from PIL import Image, ImageDraw, ImageFont, ImageOps

root = Path(__file__).resolve().parent.parent
out = root / 'output' / 'demo'
frames = out / 'frames'
frames.mkdir(parents=True, exist_ok=True)
font_path = '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc'
font = lambda size: ImageFont.truetype(font_path, size)
scenes = [
    (None, '校园二手拍卖交易平台', 'A/B/C整合 · 华为云真实部署验收', 6),
    ('08-cloud-visitor-obs-image.jpg', '01  可信HTTPS与访客浏览', 'https://121.36.100.86 · 页面图片来自私有OBS的临时签名', 7),
    ('05-cloud-browser-upload.jpg', '02  浏览器直接上传商品图片', '卖家上传PNG → 后端校验二进制内容 → 条件复制到固定对象', 7),
    ('06-cloud-product-review-pending.jpg', '03  商品进入逐版审核', '草稿提交后变为待审核，未通过审核不能公开交易', 6),
    ('07-cloud-product-approved.jpg', '04  管理员审核与版本历史', '审核通过保留版本1和审核理由；访客已实测成功加载图片', 7),
    ('17-cloud-bid-rules.jpg', '05  真实FunctionGraph判价', '105元拒绝，110元接受；120/130元超价与顺延均有云端记录', 9),
    ('02-cloud-buyer-frozen.jpg', '06  出价冻结与重复保护', 'buyer2最终报价130元：可用170元、冻结130元；同键重放不重复扣款', 8),
    ('15-cloud-functiongraph-audit.jpg', '07  截止后真实云函数拒绝', '来源FUNCTIONGRAPH，返回AUCTION_ENDED；生产环境模拟时钟关闭', 7),
    ('09-cloud-winner-escrow.jpg', '08  到期结算为唯一竞拍订单', '130元从冻结转入托管：冻结0元，平台托管130元', 8),
    ('10-cloud-auction-shipped.jpg', '09  卖家发货', '竞拍订单金额130元，状态已发货，买家可确认收货或提交维权', 6),
    ('11-cloud-auction-completed.jpg', '10  浏览器确认收货', '订单已完成：托管清零，卖家增加130元；可继续评价', 7),
    ('14-cloud-disputes-resolved.jpg', '11  三类维权裁决', '已实测全退10元、部分退4元/卖家6元、全付卖家10元', 8),
    ('12-cloud-maintenance-success.jpg', '12  云维护函数执行成功', '同一handler连续执行两次，failed=0；订单数量和资金流水保持一致', 8),
    ('16-cloud-daily-cron.jpg', '13  每日维护定时器已启用', 'Asia/Shanghai 每日02:00；截图时尚未观察首次自然定时触发', 8),
    ('13-cloud-ledger-reconciled.jpg', '14  最终账本对账', '16个账户、22条流水；总额1,000,000分守恒，issues=[]', 9),
    (None, '部署、云服务与交易闭环已完成', '65项后端测试 + 10项Python函数测试通过', 7),
]

def draw_wrapped(draw, value, xy, size, color, max_width, line_height):
    line = ''
    x, y = xy
    for char in value:
        if draw.textlength(line + char, font=font(size)) > max_width:
            draw.text((x, y), line, font=font(size), fill=color)
            y += line_height
            line = ''
        line += char
    draw.text((x, y), line, font=font(size), fill=color)

timeline, seconds = [], 0
for index, (source, title, caption, duration) in enumerate(scenes):
    canvas = Image.new('RGB', (1920, 1080), '#eef2ee')
    draw = ImageDraw.Draw(canvas)
    draw.rectangle((0, 0, 1920, 102), fill='#224c3f')
    draw.text((54, 22), title, font=font(37), fill='white')
    draw.text((1480, 35), f'{index + 1:02d} / {len(scenes):02d}', font=font(25), fill='#d7e5d8')
    if source:
        shot = Image.open(root / 'output' / 'acceptance' / source).convert('RGB')
        shot = ImageOps.contain(shot, (1800, 810), Image.Resampling.LANCZOS)
        canvas.paste(shot, ((1920 - shot.width) // 2, 120 + (810 - shot.height) // 2))
    else:
        draw.text((100, 260), '拾光 · 校园集市', font=font(72), fill='#224c3f')
        draw.text((105, 390), 'https://121.36.100.86', font=font(43), fill='#224c3f')
        draw.text((105, 490), '真实公网操作截图剪辑 · 字幕演示', font=font(36), fill='#4f695e')
        draw.text((105, 560), '2026年11月28日 · 北京时间', font=font(32), fill='#4f695e')
        draw.text((105, 650), '交易、余额和提现均为课程模拟资金', font=font(32), fill='#4f695e')
        if index == len(scenes) - 1:
            draw.text((105, 730), '姓名学号、组员复核和课程提交信息需本人补齐', font=font(31), fill='#4f695e')
    draw.rectangle((0, 948, 1920, 1080), fill='#f8faf7')
    draw_wrapped(draw, caption, (55, 965), 30, '#20382f', 1800, 40)
    draw.text((55, 1037), '公网操作截图剪辑 · 非连续录屏 · 无配音', font=font(20), fill='#63766b')
    filename = frames / f'{index:02d}.png'
    canvas.save(filename)
    timeline.append({'startSeconds': seconds, 'durationSeconds': duration, 'title': title,
                     'caption': caption, 'source': source})
    seconds += duration

listing = out / 'frames.txt'
listing.write_text(''.join(f"file 'frames/{i:02d}.png'\nduration {scene[3]}\n" for i, scene in enumerate(scenes))
                   + f"file 'frames/{len(scenes)-1:02d}.png'\n")
(out / 'timeline.json').write_text(json.dumps(timeline, ensure_ascii=False, indent=2) + '\n')
video = out / 'campus-auction-cloud-demo.mp4'
subprocess.run(['ffmpeg', '-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0',
                '-i', str(listing), '-vf', 'fps=24', '-t', str(seconds), '-c:v', 'libx264',
                '-threads', '2', '-preset', 'fast', '-crf', '20', '-pix_fmt', 'yuv420p',
                '-movflags', '+faststart', str(video)], check=True)
print(f'Created {video}; {seconds} seconds, {len(scenes)} scenes; screenshot montage, no audio.')
