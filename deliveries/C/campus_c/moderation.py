import csv
import io
import json
import unicodedata
from .errors import require
from .rules import iso, parse_time


def normalize(text):
    return unicodedata.normalize("NFKC", text).casefold()


class ModerationService:
    def __init__(self, db, clock, users, words):
        self.db, self.clock, self.users = db, clock, users
        self.words = tuple(dict.fromkeys(w for w in words if isinstance(w, str) and w.strip()))
        require(bool(self.words), "WORDS_CONFIG", "违禁词表不得为空")

    def submit(self, actor, product, revision, title, description):
        require(self.users.user(actor)["role"] == "student", "FORBIDDEN", "只有学生可以提交商品", 403)
        require(all(isinstance(v, str) for v in (product, revision, title, description)), "INVALID_TEXT", "商品字段须为文本")
        require(0 < len(product) <= 128 and 0 < len(revision) <= 128 and 0 < len(title) <= 200 and len(description) <= 10000,
                "INVALID_TEXT", "商品编号、版本或文本长度不符合要求")
        text = normalize(title + "\n" + description)
        hits = [word for word in self.words if normalize(word) in text]
        record = None
        if hits:
            with self.db.transaction() as c:
                record = c.execute("INSERT INTO moderation_records(user_id,product_id,revision,created_at,words_json) VALUES(?,?,?,?,?)",
                                   (actor, product, revision, iso(self.clock.now()), json.dumps(hits, ensure_ascii=False))).lastrowid
        # B 的商品服务在相同提交入口调用此方法；can_submit 不代表商品已审核或已上架。
        return {"can_submit": not hits, "hit_words": hits, "record_id": record}

    def records(self, actor, user_id=None, word=None, start=None, end=None):
        self.users.admin(actor)
        clauses, args = [], []
        if user_id:
            clauses.append("user_id=?")
            args.append(user_id)
        if start:
            clauses.append("created_at>=?")
            args.append(iso(parse_time(start)))
        if end:
            clauses.append("created_at<?")
            args.append(iso(parse_time(end)))
        with self.db.connect() as c:
            rows = c.execute("SELECT * FROM moderation_records" + (" WHERE " + " AND ".join(clauses) if clauses else "") + " ORDER BY id", args).fetchall()
        records = []
        for row in rows:
            data = dict(row)
            data["hit_words"] = json.loads(data.pop("words_json"))
            if not word or any(normalize(word) in normalize(w) for w in data["hit_words"]):
                records.append(data)
        return records

    def export_csv(self, actor, **filters):
        records = self.records(actor, **filters)
        output = io.StringIO(newline="")
        writer = csv.writer(output)
        writer.writerow(["记录编号", "时间", "用户", "商品", "提交版本", "命中词"])
        def safe(value):
            text = str(value)
            return "'" + text if text.lstrip().startswith(("=", "+", "-", "@")) or text.startswith(("\t", "\r")) else text
        for row in records:
            writer.writerow([safe(row[k]) for k in ("id", "created_at", "user_id", "product_id", "revision")] + [safe("；".join(row["hit_words"]))])
        return output.getvalue().encode("utf-8-sig")
