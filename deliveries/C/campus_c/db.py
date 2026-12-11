import sqlite3
from contextlib import contextmanager


SCHEMA = """
PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS users(
 id TEXT PRIMARY KEY, role TEXT NOT NULL CHECK(role IN ('student','admin')),
 available INTEGER NOT NULL CHECK(available>=0), frozen INTEGER NOT NULL DEFAULT 0 CHECK(frozen>=0),
 credit INTEGER NOT NULL DEFAULT 100
);
CREATE TABLE IF NOT EXISTS auctions(
 id TEXT PRIMARY KEY, seller_id TEXT NOT NULL REFERENCES users(id),
 current_cents INTEGER NOT NULL CHECK(current_cents>=0),
 increment_cents INTEGER NOT NULL CHECK(increment_cents>0), ends_at TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK(status IN ('ACTIVE','SOLD','UNSOLD')),
 leader_id TEXT REFERENCES users(id), version INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS bids(
 id INTEGER PRIMARY KEY, auction_id TEXT NOT NULL REFERENCES auctions(id),
 bidder_id TEXT NOT NULL REFERENCES users(id), amount_cents INTEGER NOT NULL,
 created_at TEXT NOT NULL, request_key TEXT NOT NULL, cloud_json TEXT NOT NULL,
 UNIQUE(bidder_id, request_key)
);
CREATE TABLE IF NOT EXISTS idempotency(
 actor_id TEXT NOT NULL, request_key TEXT NOT NULL, fingerprint TEXT NOT NULL,
 response_json TEXT NOT NULL, PRIMARY KEY(actor_id,request_key)
);
CREATE TABLE IF NOT EXISTS holds(
 auction_id TEXT PRIMARY KEY REFERENCES auctions(id),
 user_id TEXT NOT NULL REFERENCES users(id), amount_cents INTEGER NOT NULL CHECK(amount_cents>0)
);
CREATE TABLE IF NOT EXISTS products(id TEXT PRIMARY KEY, locked INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS orders(
 id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('FIXED','AUCTION')),
 product_id TEXT REFERENCES products(id), buyer_id TEXT NOT NULL REFERENCES users(id),
 seller_id TEXT NOT NULL REFERENCES users(id), amount_cents INTEGER NOT NULL CHECK(amount_cents>0),
 created_at TEXT NOT NULL, status TEXT NOT NULL, source_auction TEXT UNIQUE REFERENCES auctions(id)
);
CREATE TABLE IF NOT EXISTS escrow(
 order_id TEXT PRIMARY KEY REFERENCES orders(id), amount_cents INTEGER NOT NULL CHECK(amount_cents>=0)
);
CREATE TABLE IF NOT EXISTS ledger(
 id INTEGER PRIMARY KEY, event_id TEXT NOT NULL, account TEXT NOT NULL,
 delta_cents INTEGER NOT NULL, created_at TEXT NOT NULL, UNIQUE(event_id,account)
);
CREATE TABLE IF NOT EXISTS moderation_records(
 id INTEGER PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
 product_id TEXT NOT NULL, revision TEXT NOT NULL, created_at TEXT NOT NULL,
 words_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS assets(
 id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES users(id), purpose TEXT NOT NULL,
 object_key TEXT NOT NULL UNIQUE, content_type TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'PENDING'
);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
"""


class ClosingConnection(sqlite3.Connection):
    def __exit__(self, exc_type, exc_value, traceback):
        try:
            return super().__exit__(exc_type, exc_value, traceback)
        finally:
            self.close()


class Database:
    def __init__(self, path):
        self.path = str(path)
        with self.connect() as conn:
            conn.executescript(SCHEMA)
            conn.execute("PRAGMA journal_mode=WAL")

    def connect(self):
        conn = sqlite3.connect(self.path, timeout=10, factory=ClosingConnection)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys=ON")
        return conn

    @contextmanager
    def transaction(self):
        conn = self.connect()
        try:
            conn.execute("BEGIN IMMEDIATE")
            yield conn
            conn.commit()
        except BaseException:
            conn.rollback()
            raise
        finally:
            conn.close()
