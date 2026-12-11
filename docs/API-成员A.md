# 成员 A API 基线 v0.1.0

实现日期：2026-11-27。可导入的机器契约为 `backend/openapi.json`，运行时可通过 `GET /api/openapi.json` 获取。此文只列已实现接口，原设计中的 B/C 接口仍由对应成员实现。

## 通用格式

认证请求携带 `Authorization: Bearer <token>`。登录会话有效期 12 小时，以真实时间判断；退出或停用账号后失效。角色暂按单角色 `BUYER / SELLER / ADMIN` 实现，尚待 OPEN-10 确认是否需要兼任。

JSON 请求使用 `Content-Type: application/json`。成功和错误统一返回：

```json
{
  "code": "OK",
  "message": "成功",
  "data": {},
  "requestId": "服务端生成的 UUID"
}
```

错误时 `data=null`。响应头 `X-Request-Id` 与响应体相同；请求 ID 始终由服务端生成。OpenAPI 原始 JSON 是该包装的唯一例外。

金额为整数分，允许范围 0–9000000000000，业务支付额必须为正；例如 100 元为 `10000`。时间以含时区的 ISO 8601 字符串传入，返回 UTC。数据库 BIGINT 不直接传给前端，普通金额转为安全整数；对账的全局合计使用十进制字符串，避免累计溢出。

下单、付款、发货、收货、取消、注册及调时必须传 `Idempotency-Key`。键为 1–128 位可见 ASCII 字符。同一用户、同一操作、同一键和相同输入返回首次成功结果；键相同但输入不同返回 `IDEMPOTENCY_CONFLICT`。下单的同一个键不能用于另一件商品。登录/退出不要求幂等键，内部清理由订单状态和账务事件保证幂等。

列表参数为 `limit`（默认 20，1–100）和 `offset`（默认 0，0–100000），响应为 `{items,limit,offset}`。注册、登录、下单、订单动作、调时和内部任务的 JSON 对象拒绝未声明字段；不得提交买家 ID、可信金额或订单状态。

## 接口清单

| 方法与路径 | 权限 | 输入 / data |
|---|---|---|
| `GET /health` | 公开 | 数据库可用时 `{status:"ready"}` |
| `GET /api/contract` | 公开 | 角色、商品/订单状态、付款模式、金额单位及未决项编号 |
| `GET /api/openapi.json` | 公开 | OpenAPI 3.1 原始 JSON |
| `POST /api/auth/register` | 公开 | `{login,password,displayName,role}` → `{user}`；201 |
| `POST /api/auth/login` | 公开 | `{login,password}` → `{token,expiresAt,user}` |
| `POST /api/auth/logout` | 已登录 | 无输入 → `{}`，撤销当前会话 |
| `GET /api/auth/me` | 已登录 | `{user}`，包含最新信用分 |
| `GET /api/products` | 公开 | 分页，返回在售/已结束商品及 `reserved` |
| `GET /api/products/{id}` | 公开 | 公开商品详情，未审核商品返回 404 |
| `GET /api/wallet` | 买家、卖家 | `{availableCents,frozenCents,escrowCents}` |
| `GET /api/wallet/entries` | 买家、卖家 | 本人账户流水分页 |
| `POST /api/fixed-orders` | 买家 | `{productId}` → `{order,ledgerId}`；201 |
| `GET /api/fixed-orders` | 已登录 | 本人相关订单分页；管理员可查全部固定订单 |
| `GET /api/fixed-orders/{id}` | 订单双方、管理员 | `order` |
| `POST /api/fixed-orders/{id}/pay` | 订单买家 | 空对象或无请求体 → `{order,expired:false}` |
| `POST /api/fixed-orders/{id}/ship` | 订单卖家 | 空对象或无请求体 → `{order,expired:false}` |
| `POST /api/fixed-orders/{id}/receive` | 订单买家 | 空对象或无请求体 → `{order,ledgerId,expired:false}` |
| `POST /api/fixed-orders/{id}/cancel` | 订单卖家 | 空对象或无请求体 → `{order,ledgerId,expired:false}` |
| `GET /api/clock` | 公开 | `{now,demoClockEnabled}` |
| `POST /api/admin/clock` | 管理员且启用演示时钟 | `{now:"2026-11-27T04:31:00Z"}` → `{now}` |
| `GET /api/admin/escrow` | 管理员 | `{totalCents,items:[{orderId,buyerId,sellerId,status,escrowCents}],limit,offset}` |
| `GET /api/admin/reconciliation` | 管理员 | 对账报告，`ok` 表示是否一致 |
| `POST /internal/jobs/expire-fixed-orders` | 服务凭证 | `{triggerId,limit?}` → 批次统计 |

学生注册 `role` 只允许 `BUYER / SELLER`；用户名 3–80 字符，密码 8–128 字符，显示名 1–80 字符。密码使用 scrypt 加盐存储，返回用户不含密码哈希。管理员通过受控种子创建，没有网页提权接口。

钱包 `escrowCents` 为本人作为买家的未结订单托管额；卖家待结收入在订单中展示，不能当作可用余额。流水只返回本人账户涉及的记录；平台暂存接口仅返回未结订单余额，不返回演示发行账户。

## 下单与付款示例

请求：

```http
POST /api/fixed-orders
Authorization: Bearer <买家令牌>
Idempotency-Key: fixed-order-demo-001
Content-Type: application/json

{"productId":"20000000-0000-4000-8000-000000000001"}
```

`data.order` 字段：

```json
{
  "id": "运行时生成的订单 UUID",
  "productId": "20000000-0000-4000-8000-000000000001",
  "buyerId": "10000000-0000-4000-8000-000000000001",
  "sellerId": "10000000-0000-4000-8000-000000000003",
  "kind": "FIXED",
  "status": "WAITING_PAYMENT",
  "paymentMode": "ESCROW_CONFIRM",
  "amountCents": 10000,
  "version": 1,
  "createdAt": "2026-11-27T04:00:00.000Z",
  "expiresAt": "2026-11-27T04:30:00.000Z",
  "paidAt": null,
  "shippedAt": null,
  "completedAt": null
}
```

以上时间是格式示例，不是某笔真实订单结果。调用 `/pay` 只确认已经托管的付款，不再扣一次钱。订单已到期时 `/pay` 返回 409 `ORDER_EXPIRED`，同时已提交退款和商品解锁。随后 GET 订单查看 `EXPIRED_REFUNDED`。

GET 订单和当前页订单列表包含到期补偿副作用。未授权用户不能触发他人订单补偿；每日服务任务可独立清理。商品的 `reserved` 根据有效订单及当前业务时间计算，不能仅凭 `status=ON_SALE` 判断可立即买到；下单最终结果以事务为准。

同键重试返回首次成功操作的快照。例如重复 `/ship` 可能返回 `SHIPPED`，即使此后订单已经完成；页面收到重试成功后应 GET 最新订单。

## 内部任务

```http
POST /internal/jobs/expire-fixed-orders
X-Internal-Token: <与环境变量 INTERNAL_JOB_TOKEN 相同的服务凭证>
Content-Type: application/json

{"triggerId":"functiongraph-daily-20261127","limit":100}
```

`INTERNAL_JOB_TOKEN` 需至少 24 字符；为空时端点拒绝所有请求。该值不放入前端、不写入仓库。管理员登录令牌不能代替服务凭证。

```json
{
  "runId": "本次运行 UUID",
  "scanned": 2,
  "processed": 2,
  "skipped": 0,
  "failed": 0,
  "errors": [],
  "hasMore": false
}
```

`limit` 默认为 100，上限 1000；`hasMore=true` 时继续调用直到清理完成。如果某笔失败，处理其他订单并返回该订单 ID 和错误码，C 应记录并重试；不得仅凭 HTTP 200 认定整批成功。每次调用保留一条 `job_runs` 运行记录，重复触发允许新增运行记录，但不新增重复退款或信用扣分。

## 主要错误码

| HTTP | code | 处理方式 |
|---|---|---|
| 400 | `IDEMPOTENCY_KEY_REQUIRED` / `INVALID_REQUEST` | 补充幂等键或修正请求格式 |
| 401 | `UNAUTHENTICATED` / `INVALID_CREDENTIALS` | 重新登录或检查凭证 |
| 401 | `INVALID_SERVICE_TOKEN` | C 检查内部任务配置 |
| 403 | `FORBIDDEN` / `SELF_PURCHASE` | 权限不允许，不能靠修改客户端字段绕过 |
| 403 | `DEMO_CLOCK_DISABLED` | 当前环境不开放调时 |
| 404 | `NOT_FOUND` | 对象不存在、未公开或路由未实现 |
| 409 | `IDEMPOTENCY_CONFLICT` | 新的逻辑操作使用新键；原操作重试保留原输入 |
| 409 | `PRODUCT_RESERVED` / `PRODUCT_UNAVAILABLE` | 刷新商品或选择其他商品 |
| 409 | `INVALID_STATE_TRANSITION` / `ORDER_EXPIRED` | 刷新订单状态；到期退款已持久化 |
| 409 | `CONCURRENT_UPDATE` | 刷新状态后，使用原幂等键重试 |
| 409 | `RESOURCE_CONFLICT` / `REFERENCE_CONFLICT` | 唯一约束或关联数据冲突 |
| 422 | `INSUFFICIENT_FUNDS` / `VALIDATION_ERROR` | 修正金额、参数或补足可用余额 |
| 500 | `INTERNAL_ERROR` | 保留 requestId，检查服务日志；不向页面暴露栈和 SQL |

内部授权辅助函数还可能返回 `CREDIT_TOO_LOW`、`VERIFICATION_REQUIRED`；B 接入商品服务后按原样展示业务原因。
