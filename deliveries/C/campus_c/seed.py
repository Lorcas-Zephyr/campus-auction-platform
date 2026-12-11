from datetime import timedelta
from .rules import iso, parse_time


DEMO_TIME = "2026-11-27T11:50:00+08:00"


def seed(db, clock):
    """仅填充缺失项；重启不重置余额、订单、竞价或模拟时间。"""
    with db.transaction() as c:
        for user in ("student1", "student2", "student3", "admin"):
            inserted = c.execute("INSERT OR IGNORE INTO users(id,role,available) VALUES(?,?,?)", (user, "admin" if user == "admin" else "student", 0 if user == "admin" else 100000))
            if inserted.rowcount and user != "admin":
                for account, delta in ((f"user:{user}:available", 100000), ("system:initial", -100000)):
                    c.execute("INSERT INTO ledger(event_id,account,delta_cents,created_at) VALUES(?,?,?,?)", (f"opening:{user}", account, delta, iso(parse_time(DEMO_TIME))))
        c.execute("INSERT OR IGNORE INTO settings VALUES('clock',?)", (iso(parse_time(DEMO_TIME)),))
        for auction in ("auction1", "auction2"):
            c.execute("INSERT OR IGNORE INTO auctions(id,seller_id,current_cents,increment_cents,ends_at) VALUES(?,?,?,?,?)",
                      (auction, "student1", 10000, 1000, iso(parse_time("2026-11-27T12:00:00+08:00"))))
        # 固定交易由 A 提供；这里只种一笔已扣可用余额、已入平台暂存的待付款单。
        if not c.execute("SELECT 1 FROM orders WHERE id='fixed1'").fetchone():
            c.execute("INSERT INTO products VALUES('product-fixed1',1)")
            c.execute("INSERT INTO orders(id,kind,product_id,buyer_id,seller_id,amount_cents,created_at,status) VALUES('fixed1','FIXED','product-fixed1','student2','student1',5000,?,'PENDING_PAYMENT')",
                      (iso(parse_time(DEMO_TIME) - timedelta(minutes=31)),))
            c.execute("UPDATE users SET available=available-5000 WHERE id='student2'")
            c.execute("INSERT INTO escrow VALUES('fixed1',5000)")
            for account, delta in (("user:student2:available", -5000), ("escrow:fixed1", 5000)):
                c.execute("INSERT INTO ledger(event_id,account,delta_cents,created_at) VALUES('seed:fixed1',?,?,?)", (account, delta, iso(parse_time(DEMO_TIME))))
