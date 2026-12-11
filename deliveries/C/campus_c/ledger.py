"""供 C 模块独立验收的账本适配器；接入 A 的账本时保留同一数据库事务。"""
from .errors import require


class Ledger:
    def post(self, conn, event, entries, now):
        require(sum(entries.values()) == 0, "UNBALANCED_LEDGER", "账本借贷不平衡", 500)
        for account, delta in entries.items():
            if delta:
                conn.execute("INSERT INTO ledger(event_id,account,delta_cents,created_at) VALUES(?,?,?,?)", (event, account, delta, now))

    def reserve(self, conn, user, amount, event, now):
        result = conn.execute("UPDATE users SET available=available-?,frozen=frozen+? WHERE id=? AND available>=?", (amount, amount, user, amount))
        require(result.rowcount == 1, "INSUFFICIENT_FUNDS", "可用余额不足", 409)
        self.post(conn, event, {f"user:{user}:available": -amount, f"user:{user}:frozen": amount}, now)

    def release(self, conn, user, amount, event, now):
        result = conn.execute("UPDATE users SET available=available+?,frozen=frozen-? WHERE id=? AND frozen>=?", (amount, amount, user, amount))
        require(result.rowcount == 1, "HOLD_MISMATCH", "冻结余额与占用记录不一致", 500)
        self.post(conn, event, {f"user:{user}:frozen": -amount, f"user:{user}:available": amount}, now)

    def settle(self, conn, user, amount, order, event, now):
        result = conn.execute("UPDATE users SET frozen=frozen-? WHERE id=? AND frozen>=?", (amount, user, amount))
        require(result.rowcount == 1, "HOLD_MISMATCH", "冻结余额与占用记录不一致", 500)
        conn.execute("INSERT INTO escrow VALUES(?,?)", (order, amount))
        self.post(conn, event, {f"user:{user}:frozen": -amount, f"escrow:{order}": amount}, now)

    def refund(self, conn, order, now):
        balance = conn.execute("SELECT amount_cents FROM escrow WHERE order_id=?", (order["id"],)).fetchone()
        require(balance and balance[0] == order["amount_cents"], "ESCROW_MISMATCH", "订单暂存金额不一致", 500)
        amount, buyer = order["amount_cents"], order["buyer_id"]
        conn.execute("UPDATE escrow SET amount_cents=0 WHERE order_id=?", (order["id"],))
        conn.execute("UPDATE users SET available=available+?,credit=credit-20 WHERE id=?", (amount, buyer))
        self.post(conn, f"expire:{order['id']}", {f"escrow:{order['id']}": -amount, f"user:{buyer}:available": amount}, now)
