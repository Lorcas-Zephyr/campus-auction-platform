-- Replace copy written by the original demo/acceptance setup. Exact IDs and
-- old text guard later seller edits; historical product snapshots stay intact.
UPDATE products AS p SET description=c.description
FROM (VALUES
 ('20000000-0000-4000-8000-000000000001'::uuid,'用于下单托管、超时退款与收货结算演示','适合书桌使用的台灯，给晚间阅读添一点光。成色与取货方式可与卖家确认。'),
 ('20000000-0000-4000-8000-000000000002'::uuid,'用于并发与余额不足测试','学习、做作业多一块屏幕，型号和配件可联系卖家确认。'),
 ('20000000-0000-4000-8000-000000000003'::uuid,'起拍100元，每次至少加10元；云判定通过后冻结资金','为书桌换一种手感。100元起拍，每次加价至少10元。')
) AS c(id,old_description,description)
WHERE p.id=c.id AND p.description=c.old_description;

UPDATE products AS p SET title=c.title,description=c.description
FROM (VALUES
 ('023a175e-8440-4383-990a-6bee97422389'::uuid,'浏览器OBS上传验收台灯','课程演示商品：图片从公网浏览器直接上传到私有OBS，确认后绑定并提交审核。','闲置阅读台灯','适合书桌阅读使用。商品图片见详情，取货方式可联系卖家确认。'),
 ('a7c6007c-5029-4f6d-b53d-7bf604184ecd'::uuid,'精确截止边界验收','模拟空拍，真实截止后调用FunctionGraph拒绝。','校园闲置小物','本场竞拍已经结束。'),
 ('f34734c6-4fdc-457f-95d5-18977f8003ea'::uuid,'维权验收 PAY_SELLER','模拟商品，用于双方陈述和管理员资金裁决。','闲置收纳袋','适合收纳日常小物。'),
 ('ecfce018-8a2d-4876-973b-34cc26eec070'::uuid,'维权验收 PARTIAL_REFUND','模拟商品，用于双方陈述和管理员资金裁决。','校园帆布包','日常出门装书和随身用品。'),
 ('1c85efe0-0081-4da5-ad50-21ce222bf01e'::uuid,'维权验收 REFUND_BUYER','模拟商品，用于双方陈述和管理员资金裁决。','桌面收纳盒','整理书桌上的零碎小物。'),
 ('e63e4f9a-3cbc-4eb3-81f5-156bec53b0a6'::uuid,'截止拒绝验收竞拍','模拟空拍，用于截止后拒绝及每日维护。','闲置文具组合','本场竞拍已经结束。'),
 ('5bce9360-f256-4aae-aef3-943d40d59283'::uuid,'云端验收台灯','模拟商品，用于OBS商品图和托管收货验收。','宿舍台灯','桌面阅读台灯，已完成转让。'),
 ('5cf184cb-a85b-4937-bbc0-c584621fb957'::uuid,'云端验收竞拍键盘','模拟商品，用于真实FunctionGraph、冻结和到期结算验收。','闲置机械键盘','机械键盘，竞拍已经结束。'),
 ('f8445d11-a5c1-43fa-a7d9-ea78a6187abe'::uuid,'云端验收竞拍键盘','模拟商品，用于真实FunctionGraph、冻结和到期结算验收。','桌面机械键盘','机械键盘，竞拍已经结束。')
) AS c(id,old_title,old_description,title,description)
WHERE p.id=c.id AND p.title=c.old_title AND p.description=c.old_description
AND p.seller_id='10000000-0000-4000-8000-000000000003'::uuid;
