import uuid
from .errors import BusinessError, require


class ObsStore:
    """使用华为 OBS SDK 生成签名，不自行拼接或伪造 OBS 签名。"""
    def __init__(self, bucket, endpoint, access_key, secret_key, security_token=None):
        try:
            from obs import ObsClient
        except ImportError:
            raise BusinessError("OBS_CONFIG", "请安装 requirements-cloud.txt 中的 OBS SDK", 503) from None
        require(endpoint.startswith("https://") and bucket and access_key and secret_key, "OBS_CONFIG", "OBS 配置不完整", 503)
        self.bucket = bucket
        self.client = ObsClient(access_key_id=access_key, secret_access_key=secret_key,
                                security_token=security_token, server=endpoint)

    def sign(self, method, key, ttl, content_type=None):
        headers = {"Content-Type": content_type} if content_type else None
        try:
            result = self.client.createSignedUrl(method=method, bucketName=self.bucket,
                                                 objectKey=key, expires=ttl, headers=headers)
            require(result and result.signedUrl, "OBS_ERROR", "无法生成 OBS 签名链接", 503)
            return result.signedUrl
        except BusinessError:
            raise
        except Exception:
            raise BusinessError("OBS_ERROR", "OBS 签名失败，请检查配置", 503) from None

    def exists(self, key, content_type):
        try:
            result = self.client.getObjectMetadata(self.bucket, key)
            return (result.status == 200 and result.body.contentType == content_type
                    and 0 < result.body.contentLength <= 10 * 1024 * 1024)
        except Exception:
            raise BusinessError("OBS_ERROR", "OBS 元数据读取失败", 503) from None


class AssetService:
    def __init__(self, db, users, store=None):
        self.db, self.users, self.store = db, users, store

    def upload_link(self, actor, purpose, content_type, ttl=120):
        user = self.users.user(actor)
        require(user["role"] == "student", "FORBIDDEN", "只有学生可以上传图片", 403)
        require(purpose in {"STUDENT_CARD", "PRODUCT_IMAGE"}, "INVALID_PURPOSE", "文件用途无效")
        require(content_type in {"image/png", "image/jpeg", "image/webp"}, "INVALID_TYPE", "只支持 PNG、JPEG、WebP")
        require(type(ttl) is int and 1 <= ttl <= 300, "INVALID_TTL", "链接有效期须为 1 至 300 秒")
        require(self.store is not None, "OBS_NOT_CONFIGURED", "尚未配置真实 OBS，未生成链接", 503)
        asset = uuid.uuid4().hex
        key = f"{purpose.lower()}/{actor}/{asset}"
        url = self.store.sign("PUT", key, ttl, content_type)
        with self.db.transaction() as c:
            c.execute("INSERT INTO assets(id,owner_id,purpose,object_key,content_type) VALUES(?,?,?,?,?)", (asset, actor, purpose, key, content_type))
        return {"asset_id": asset, "method": "PUT", "url": url, "expires_in": ttl,
                "headers": {"Content-Type": content_type}, "max_bytes": 10 * 1024 * 1024}

    def _asset(self, actor, asset):
        user = self.users.user(actor)
        with self.db.connect() as c:
            row = c.execute("SELECT * FROM assets WHERE id=?", (asset,)).fetchone()
        require(row is not None, "NOT_FOUND", "附件不存在", 404)
        # C 独立模块采取保守权限；公开商品图片由 B 审核通过后调用独立授权适配器。
        require(user["role"] == "admin" or row["owner_id"] == actor, "FORBIDDEN", "无权访问该附件", 403)
        return dict(row)

    def confirm(self, actor, asset):
        row = self._asset(actor, asset)
        require(self.store is not None, "OBS_NOT_CONFIGURED", "尚未配置真实 OBS", 503)
        require(self.store.exists(row["object_key"], row["content_type"]), "UPLOAD_INCOMPLETE", "文件不存在、类型不符或大小超过 10 MB", 409)
        with self.db.transaction() as c:
            c.execute("UPDATE assets SET status='READY' WHERE id=?", (asset,))
        return {"asset_id": asset, "status": "READY"}

    def download_link(self, actor, asset, ttl=60):
        row = self._asset(actor, asset)
        require(type(ttl) is int and 1 <= ttl <= 300, "INVALID_TTL", "链接有效期须为 1 至 300 秒")
        require(row["status"] == "READY", "UPLOAD_INCOMPLETE", "附件尚未确认上传", 409)
        require(self.store is not None, "OBS_NOT_CONFIGURED", "尚未配置真实 OBS", 503)
        return {"asset_id": asset, "url": self.store.sign("GET", row["object_key"], ttl), "expires_in": ttl}
