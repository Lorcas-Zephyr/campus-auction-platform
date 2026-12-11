"""核对事件借贷、物化余额、冻结占用和平台暂存。"""
import argparse
import json
from .db import Database


def audit(db):
    errors = []
    with db.connect() as c:
        for row in c.execute("SELECT event_id,SUM(delta_cents) total FROM ledger GROUP BY event_id HAVING total<>0"):
            errors.append(f"事件不平衡：{row['event_id']}")
        balances = {r[0]: r[1] for r in c.execute("SELECT account,SUM(delta_cents) FROM ledger GROUP BY account")}
        for u in c.execute("SELECT * FROM users"):
            for field in ("available", "frozen"):
                if balances.get(f"user:{u['id']}:{field}", 0) != u[field]:
                    errors.append(f"用户余额与账本不一致：{u['id']}:{field}")
            held = c.execute("SELECT COALESCE(SUM(amount_cents),0) FROM holds WHERE user_id=?", (u['id'],)).fetchone()[0]
            if held != u['frozen']:
                errors.append(f"用户冻结与占用记录不一致：{u['id']}")
        for e in c.execute("SELECT * FROM escrow"):
            if balances.get(f"escrow:{e['order_id']}", 0) != e['amount_cents']:
                errors.append(f"平台暂存与账本不一致：{e['order_id']}")
        for a in c.execute("SELECT * FROM auctions"):
            h = c.execute("SELECT * FROM holds WHERE auction_id=?", (a['id'],)).fetchone()
            if a['status'] == 'ACTIVE' and a['leader_id']:
                if not h or h['user_id'] != a['leader_id'] or h['amount_cents'] != a['current_cents']:
                    errors.append(f"竞拍最高价与占用不一致：{a['id']}")
            elif h:
                errors.append(f"竞拍存在多余占用：{a['id']}")
    return {"ok": not errors, "errors": errors}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--db', default='data/campus.db')
    args = parser.parse_args()
    result = audit(Database(args.db))
    print(json.dumps(result, ensure_ascii=False, indent=2))
    raise SystemExit(0 if result['ok'] else 1)
