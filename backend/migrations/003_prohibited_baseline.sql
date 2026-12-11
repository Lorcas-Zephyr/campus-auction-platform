-- 明确禁止交易学生证、身份证和药品；已有管理员配置不覆盖。
INSERT INTO prohibited_terms(id,term,enabled)
VALUES (gen_random_uuid(),'学生证',true),
       (gen_random_uuid(),'身份证',true),
       (gen_random_uuid(),'药品',true)
ON CONFLICT(term) DO NOTHING;
