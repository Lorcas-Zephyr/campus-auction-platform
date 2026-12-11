from datetime import datetime, timezone
from .errors import require
from .rules import iso, parse_time


class Clock:
    def __init__(self, db, simulation=False):
        self.db, self.simulation = db, simulation

    def now(self):
        if self.simulation:
            with self.db.connect() as c:
                row = c.execute("SELECT value FROM settings WHERE key='clock'").fetchone()
            if row:
                return parse_time(row[0])
        return datetime.now(timezone.utc)

    def set(self, value):
        require(self.simulation, "CLOCK_DISABLED", "当前环境未开启模拟时钟", 403)
        moment = parse_time(value)
        with self.db.transaction() as c:
            c.execute("INSERT INTO settings VALUES('clock',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", (iso(moment),))
        return iso(moment)
