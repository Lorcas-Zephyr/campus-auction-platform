# 成员 A 后端交付与联调

版本 0.1.0，2026-11-27。对应分工：身份与授权 MOD-01、钱包与账本 MOD-06、一口价核心 MOD-04。成员真实姓名与学号仍待本人填写，本文不代替其他成员的独立复核。

## 已交付文件

| 文件 | 用途 |
|---|---|
| `backend/src/app.ts`、`server.ts` | REST 路由、认证、输入校验、统一响应及启动 |
| `backend/src/auth.ts` | scrypt 密码、服务端会话、文件资源授权、发布资格守卫 |
| `backend/src/db.ts` | 同连接事务与顺序 SQL 迁移 |
| `backend/migrations/001_baseline.sql` | 共享表、状态枚举约束、索引与账本保护触发器 |
| `backend/src/wallet.ts` | 转账、冻结、释放、赢家托管、钱包查询与对账 |
| `backend/src/orders.ts` | 下单/付款/发货/收货/取消、超时及批次清理 |
| `backend/src/contracts.ts`、`openapi.ts`、`backend/openapi.json` | 共享类型、输入模型及接口契约 |
| `backend/src/seed.ts`、`backend/scripts/` | 种子、迁移、对账、演示及临时数据库测试入口 |
| `backend/tests/backend.test.ts` | 真实 PostgreSQL 权限、事务、幂等和并发测试 |

## 状态和账务

默认演示口径为 `ESCROW_CONFIRM`，对应 OPEN-01，未声明为组内已确认规则。

```mermaid
stateDiagram-v2
    [*] --> WAITING_PAYMENT: 下单，买家可用转订单托管
    WAITING_PAYMENT --> PAID_ESCROW: 30分钟内确认付款，不重复扣款
    WAITING_PAYMENT --> EXPIRED_REFUNDED: 到期退款，买家信用减20
    PAID_ESCROW --> SHIPPED: 卖家发货
    SHIPPED --> COMPLETED: 买家收货，托管转卖家可用
    PAID_ESCROW --> CANCELLED_REFUNDED: 卖家取消，退款并扣卖家20分
```

立即付款模式从 `PAID_ESCROW` 开始，不执行未付款超时退款。已有订单以自身 `payment_mode` 和状态为准，不受切换环境变量影响。取消状态范围是 OPEN-07 的演示提案。

商品在未成交时保持 `ON_SALE`，占用由活动订单及唯一索引表达；收货后商品变为 `ENDED`。不得新增一个与原商品枚举冲突的 `LOCKED` 状态。退款后订单不再占用商品，历史订单和账本不删除。

账户类别为用户 `AVAILABLE / FROZEN`、每订单独立 `PLATFORM_ESCROW`，以及系统 `SYSTEM_ISSUANCE / WITHDRAWAL_NET / PLATFORM_FEE`。后两类已预留，提现服务由 B 实现。普通账户初始为零，演示发行账户的开户余额为 1000000 分，向每位学生发放的资金均有流水。

一笔 `ledger_entries` 表示借方资金减少、贷方等额增加。`INSERT` 触发器按账户 ID 排序加锁、检查余额并同时更新两边；流水失败或后续业务失败，余额随整个事务回滚。禁止对流水执行 UPSERT：重复插入会执行触发器，应该使用 `transfer()` 的事件锁和已有记录检查。

`reconcile()` 在一致性快照中校验每账户的“开户余额 + 转入 - 转出”、全局发行守恒、每用户活动冻结合计和每订单应托管金额。账本与业务记录两者都必须通过，不以总额相等替代逐单检查。

## B 的接入

1. 复用 `contracts.ts` 的枚举和 `ApiResponse<T>`；`OrderView` 可供前端类型引用。前端金额显示除以 100，提交保留整数分，不在页面计算可信余额。
2. 商品提交在事务内先锁商品，再调用 `requirePublicationEligibility(tx,actor)`，验证当前数据库中的卖家角色、账号状态、证件与信用。60 分允许，40 分拒绝；类别禁发、审核版本、驳回重提和违禁词联动仍由 B/C 实现。
3. `requireRole()` 和 `requireOwner()` 是通用守卫。审核服务还需比较审核人 ID 与商品卖家/申请人 ID；不能仅判断角色或只隐藏按钮。
4. 文件签名前由 C 调用 `authorizeFile(tx,actor,fileId)`。本人和管理员可以访问学生证，其他用户只能访问在售/已结束商品附件；该函数不生成签名链接。
5. 钱包与订单页面对接本文链接的 API；`receive` 完成后重新查询钱包，重试返回原操作快照时重新 GET 订单。
6. 提现、评价和维权表已建好；B 的业务状态、手续费计算和裁决需在同一 `transaction()` 中调用 `transfer()`，不能直接 UPDATE 余额。提现至少分出净额和手续费两条流水，两条总额等于总扣款；三类裁决的退款加卖家所得必须等于订单托管额。

提现和争议尚未提供公共 API，也未预填 50→49 或三种裁决的业务验收结果。账务代码合并前需由 A 与 C/另一成员共同核对。

## C 的竞拍资金接入

`freeze(tx,{holdId,auctionId,userId,amountCents,now})` 冻结新报价；`release(tx,holdId,now)` 释放该条冻结；`escrowHold(tx,holdId,orderId,now)` 将赢家冻结转入对应竞拍订单。`holdId` 建议使用该次 bid UUID，不能复用于另一笔报价。金额与持有人被持久绑定，冻结/释放/托管各有唯一账务事件。

以上均是**同数据库事务内的内部函数**，不开放可任意冻结他人余额的 HTTP 接口。C 的竞拍服务在云函数无副作用判定成功后完成以下流程：

```ts
await transaction(pool, async tx => {
  // 1. SELECT auction FOR UPDATE，校验云判定的 auctionId/version/decisionId、截止时间和角色。
  // 2. 获取新旧用户 AVAILABLE/FROZEN 账户，使用 lockAccounts(tx, 全部账户ID) 统一加锁。
  // 3. freeze(tx, 新报价)；若存在旧领先者，release(tx, 旧holdId)。
  // 4. 插入 bid、更新旧bid状态、当前领先者/金额/截止时间/版本。
  // 5. 保存幂等结果后共同提交；任何失败抛错，整笔事务回滚。
});
```

云调用应在持有数据库锁之前完成。服务的请求幂等层应先查已有成功结果，避免订单/拍卖结束后因新的状态检查影响旧请求重放。

同一事务中先冻结完整新报价，再释放旧领先者金额，遵循原设计；不是默认按两笔报价的差额补冻结。拍卖行锁必须由 C 保持到提交；释放和赢家结算前也需锁同一拍卖，防止与新报价并发。

`freeze()` 额外拒绝自买、非买家、停用出价人、到期或非 ACTIVE 拍卖，但不代替 FunctionGraph 的最低价与延时判断。A 的本地资金测试没有证明 105/110 云端判价与 11:56/11:50 延时已经完成。

赢家结算时，C 在同一事务创建 `kind=AUCTION,status=PAID_ESCROW` 的订单，再调用 `escrowHold()`，并更新拍卖/竞价状态。当前默认提案为赢家先托管、收货再付卖家，OPEN-03 仍待确认。固定订单路由明确只接受 `kind=FIXED`；竞拍订单履约路由需由 B/C 接入共享结算逻辑，不可直接复用固定路由忽略类型校验。

## C 的定时与文件接入

每日 FunctionGraph 触发器和手动入口都调用 `POST /internal/jobs/expire-fixed-orders`。配置共享服务凭证，传 `triggerId`，读取 `failed` 与 `hasMore`；存在更多候选时分批继续。任务逐单事务处理，重复清理不重复退款或扣信用。运行记录允许增加，资金副作用必须唯一。

文件资产通过 `file_assets` 的业务类型、业务 ID 与所有者关联；真实对象键、文件大小、MIME 和签名期限由 C 验证。A 没有填入虚假 OBS 链接或云凭据。

## 复核交接清单

| 复核内容 | 主责 / 复核 | 当前情况 |
|---|---|---|
| A 的字段、分页、错误码与前端显示 | A / B | 契约已交付，B 页面联调待执行 |
| 余额、流水、超时与重复事件 | A / C | 自动化测试完成，C 独立人工复核待执行 |
| 云决策版本和资金事务边界 | C / A | A 内部函数已交付，云服务集成待执行 |
| 学生证签名权限与过期 | C / A、B | 授权辅助测试完成，真实存储验收待执行 |
| 提现及三类裁决账务 | B / A、C | 共享表与转账能力已交付，业务验收待执行 |

后续迁移新增 `002_*.sql` 等文件，不改写已在他人数据库执行过的基线 SQL。所有变更同步更新契约、说明与相关测试。
