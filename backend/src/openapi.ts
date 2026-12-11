import { z } from 'zod';
import { clockSchema, createOrderSchema, credentialsSchema, pageSchema, rechargeSchema, registerSchema } from './contracts.js';
import { productInput } from './catalog.js';

type Schema = Record<string,unknown>;
const cents={type:'integer',minimum:0,maximum:9000000000000};
const uuid={type:'string',format:'uuid'};
const text={type:'string'};
const nullableDate={type:['string','null'],format:'date-time'};
const object=(properties: Record<string,unknown>,required=Object.keys(properties)) => ({type:'object',properties,required,additionalProperties:false});
const ref=(name: string) => ({$ref:`#/components/schemas/${name}`});
const json=(schema: unknown) => ({'application/json':{schema}});
const idParameter={name:'id',in:'path',required:true,schema:uuid};
const keyParameter={name:'Idempotency-Key',in:'header',required:true,description:'1–128位可见ASCII字符；同一操作重试保持原值',schema:{type:'string',minLength:1,maxLength:128}};
const pages=Object.entries(z.toJSONSchema(pageSchema).properties!).map(([name,schema]) => ({name,in:'query',required:false,schema}));
const envelope=(data: unknown) => object({code:text,message:text,data,requestId:uuid});
const paginated=(item: unknown) => object({items:{type:'array',items:item},limit:{type:'integer'},offset:{type:'integer'}});
const errorResponse={description:'请求失败；按code处理，requestId可用于排查',content:json(ref('Error'))};
function operation(summary: string,data: unknown,options: {auth?:'user'|'job';key?:boolean;id?:boolean;page?:boolean;body?:unknown;status?:number;description?:string}={}) {
  const parameters=[...(options.id?[idParameter]:[]),...(options.key?[keyParameter]:[]),...(options.page?pages:[])];
  return {summary,...(options.description?{description:options.description}:{}),security:options.auth==='user'?[{BearerAuth:[]}]:options.auth==='job'?[{JobToken:[]}]:[],
    ...(parameters.length?{parameters}:{}),...(options.body?{requestBody:{required:true,content:json(options.body)}}:{}),
    responses:{[options.status ?? 200]:{description:'成功',headers:{'X-Request-Id':{schema:uuid}},content:json(envelope(data))},400:errorResponse,401:errorResponse,403:errorResponse,404:errorResponse,409:errorResponse,422:errorResponse,500:errorResponse}};
}
export const openapi={
  openapi:'3.1.0',
  info:{title:'校园二手拍卖交易平台',version:'1.0.0',description:'A/B/C统一后端。金额使用整数分，时间使用带时区ISO 8601。商品公开接口使用camelCase，/api/state提供页面聚合状态，数据库记录使用snake_case。默认下单即托管、30分钟内确认付款。'},
  servers:[{url:'/'}],
  components:{securitySchemes:{BearerAuth:{type:'http',scheme:'bearer'},JobToken:{type:'apiKey',in:'header',name:'X-Internal-Token'}},schemas:{
    Error:object({code:text,message:text,data:{type:'null'},requestId:uuid}),
    User:object({id:uuid,login:text,displayName:text,role:{enum:['BUYER','SELLER','ADMIN']},creditScore:{type:'integer'}}),
    Wallet:object({availableCents:cents,frozenCents:cents,escrowCents:cents}),
    Recharge:object({id:uuid,ledgerId:uuid,amountCents:cents,status:{const:'COMPLETED'},simulation:{const:true},createdAt:{type:'string',format:'date-time'},wallet:ref('Wallet')}),
    Order:object({id:uuid,productId:uuid,buyerId:uuid,sellerId:uuid,kind:{enum:['FIXED','AUCTION']},status:{enum:['WAITING_PAYMENT','PAID_ESCROW','SHIPPED','COMPLETED','EXPIRED_REFUNDED','CANCELLED_REFUNDED','DISPUTED','RESOLVED']},paymentMode:{enum:['ESCROW_CONFIRM','IMMEDIATE_PAYMENT']},amountCents:cents,version:{type:'integer'},createdAt:nullableDate,expiresAt:nullableDate,paidAt:nullableDate,shippedAt:nullableDate,completedAt:nullableDate}),
    OrderResult:object({order:ref('Order'),ledgerId:uuid,expired:{type:'boolean'}},['order']),
    Product:object({id:uuid,sellerId:uuid,sellerName:text,title:text,description:text,category:text,saleMode:{enum:['FIXED','AUCTION']},priceCents:cents,status:{enum:['DRAFT','PENDING_REVIEW','ON_SALE','ENDED','REJECTED']},version:{type:'integer'},reserved:{type:'boolean'},assetIds:{type:'array',items:uuid}}),
    LedgerEntry:object({id:uuid,eventId:text,amountCents:cents,businessType:text,businessId:text,createdAt:{type:'string',format:'date-time'}}),
    Reconciliation:object({ok:{type:'boolean'},accountCount:{type:'integer'},ledgerEntryCount:{type:'integer'},totalBalanceCents:{type:'string',pattern:'^[0-9]+$'},totalOpeningCents:{type:'string',pattern:'^[0-9]+$'},issues:{type:'array',items:object({type:text,id:text,expectedCents:text,actualCents:text},['type','id'])}}),
  }},
  paths:{
    '/health':{get:operation('数据库健康检查',object({status:{const:'ready'}}))},
    '/api/contract':{get:operation('共享枚举与当前付款模式',{type:'object'})},
    '/api/openapi.json':{get:{summary:'获取OpenAPI原始JSON',responses:{200:{description:'OpenAPI文档',content:json({type:'object'})}}}},
    '/api/auth/register':{post:operation('注册学生账号',object({user:ref('User')}),{body:z.toJSONSchema(registerSchema),key:true,status:201})},
    '/api/auth/login':{post:operation('登录并签发12小时会话',object({token:text,expiresAt:{type:'string',format:'date-time'},user:ref('User')}),{body:z.toJSONSchema(credentialsSchema)})},
    '/api/auth/logout':{post:operation('撤销当前会话',object({}),{auth:'user'})},
    '/api/auth/me':{get:operation('当前用户及最新信用分',object({user:ref('User')}),{auth:'user'})},
    '/api/products':{get:operation('查询公开商品及已审核图片ID',paginated(ref('Product')),{page:true}),post:operation('卖家新建或编辑草稿；编辑携带id及version',{type:'object'},{auth:'user',key:true,status:201,body:z.toJSONSchema(productInput)})},
    '/api/products/{id}':{get:operation('查询公开商品详情',ref('Product'),{id:true})},
    '/api/wallet':{get:operation('本人钱包与买家订单托管额',ref('Wallet'),{auth:'user'})},
    '/api/wallet/entries':{get:operation('本人账户流水',paginated(ref('LedgerEntry')),{auth:'user',page:true})},
    '/api/wallet/recharges':{post:operation('为本人钱包模拟充值；每笔1至10000元，即时到账',ref('Recharge'),{auth:'user',key:true,status:201,body:z.toJSONSchema(rechargeSchema),description:'买家与卖家可用。不调用支付平台。充值发行账户、入账流水与请求结果在同一事务中提交，同一幂等键重试只到账一次。'})},
    '/api/fixed-orders':{
      post:operation('一口价下单并托管',ref('OrderResult'),{auth:'user',key:true,status:201,body:z.toJSONSchema(createOrderSchema)}),
      get:operation('本人订单；管理员可查全部固定订单',paginated(ref('Order')),{auth:'user',page:true,description:'查询时会对当前页到期未付款订单执行幂等退款补偿。'})},
    '/api/fixed-orders/{id}':{get:operation('订单详情与到期补偿',ref('Order'),{auth:'user',id:true})},
    ...Object.fromEntries(['pay','ship','receive','cancel'].map(action => [`/api/fixed-orders/{id}/${action}`,{post:operation({pay:'买家确认付款；不二次扣款',ship:'订单卖家发货',receive:'订单买家确认收货并结算',cancel:'订单卖家取消已付款且未发货订单'}[action]!,ref('OrderResult'),{auth:'user',id:true,key:true})}])),
    '/api/clock':{get:operation('当前业务时间',object({now:{type:'string',format:'date-time'},demoClockEnabled:{type:'boolean'}}))},
    '/api/admin/clock':{post:operation('管理员调整演示时间',object({now:{type:'string',format:'date-time'}}),{auth:'user',key:true,body:z.toJSONSchema(clockSchema)})},
    '/api/admin/escrow':{get:operation('管理员查看订单暂存资金',object({totalCents:cents,items:{type:'array',items:object({orderId:uuid,buyerId:uuid,sellerId:uuid,status:text,escrowCents:cents})},limit:{type:'integer'},offset:{type:'integer'}}),{auth:'user',page:true})},
    '/api/admin/reconciliation':{get:operation('管理员账本与业务对账',ref('Reconciliation'),{auth:'user'})},
    '/internal/jobs/expire-fixed-orders':{post:operation('C的每日云任务/手动任务清理入口',object({runId:uuid,scanned:{type:'integer'},processed:{type:'integer'},skipped:{type:'integer'},failed:{type:'integer'},errors:{type:'array',items:object({orderId:uuid,code:text})},hasMore:{type:'boolean'}}),{auth:'job',body:object({triggerId:{type:'string',minLength:1,maxLength:128},limit:{type:'integer',minimum:1,maximum:1000,default:100}},['triggerId'])})},
    '/api/state':{get:operation('按当前角色聚合商品、订单、钱包、云判定及审核数据',{type:'object'},{auth:'user',description:'仅返回本人/当事人可见记录；管理员有审核与账务视图。读取时执行订单到期补偿。decisions含云函数输入与输出，bids表示最终已提交出价。'})},
    '/api/products/{id}/submit':{post:operation('卖家提交指定版本；违禁词命中返回allowed=false并逐次留痕',{type:'object'},{auth:'user',key:true,id:true,body:object({version:{type:'integer',minimum:1}})})},
    '/api/products/{id}/review':{post:operation('管理员审核指定版本；驳回必须有理由',{type:'object'},{auth:'user',key:true,id:true,body:object({version:{type:'integer',minimum:1},decision:{enum:['APPROVED','REJECTED']},reason:{type:'string',maxLength:2000}},['version','decision'])})},
    '/api/products/{id}/history':{get:operation('卖家本人或管理员查看草稿版本与审核历史',{type:'object'},{auth:'user',id:true})},
    '/api/verifications':{post:operation('卖家提交已上传的本人学生证',{type:'object'},{auth:'user',key:true,body:object({assetId:uuid})})},
    '/api/verifications/{id}/review':{post:operation('管理员审核学生证',{type:'object'},{auth:'user',key:true,id:true,body:object({decision:{enum:['APPROVED','REJECTED']},reason:{type:'string',maxLength:2000}},['decision'])})},
    '/api/withdrawals':{post:operation('模拟提现；最低50元，手续费2%，不调用银行',{type:'object'},{auth:'user',key:true,body:object({grossCents:{type:'integer',minimum:5000,maximum:1e12}})})},
    '/api/orders':{get:operation('本人固定价及竞拍订单；管理员查询全部',paginated(ref('Order')),{auth:'user'})},
    ...Object.fromEntries(['pay','ship','receive','cancel'].map(action=>[`/api/orders/{id}/${action}`,{post:operation('订单操作：'+action,ref('OrderResult'),{auth:'user',key:true,id:true,body:object({})})}])),
    '/api/orders/{id}/rating':{post:operation('买家对已完成订单评价，好评只增加一次信用',{type:'object'},{auth:'user',key:true,id:true,body:object({positive:{type:'boolean'},note:{type:'string',maxLength:1000}},['positive'])})},
    '/api/orders/{id}/dispute':{post:operation('交易当事人提交或补充维权陈述',{type:'object'},{auth:'user',key:true,id:true,body:object({note:{type:'string',minLength:1,maxLength:4000}})})},
    '/api/disputes/{id}/resolve':{post:operation('管理员在双方提交陈述后裁决并结清托管',{type:'object'},{auth:'user',key:true,id:true,body:object({decision:{enum:['REFUND_BUYER','PARTIAL_REFUND','PAY_SELLER']},refundCents:cents,reason:{type:'string',minLength:1,maxLength:4000}},['decision','reason'])})},
    '/api/auctions':{get:operation('公开竞拍列表',{type:'object'})},
    '/api/auctions/{id}/bids':{post:operation('华为云判定后在事务中冻结出价；规则拒绝时committed=false',{type:'object'},{auth:'user',key:true,id:true,body:object({amountCents:{type:'integer',minimum:1,maximum:1e12}})})},
    '/api/admin/maintenance':{post:operation('管理员执行订单到期退款与竞拍结算',{type:'object'},{auth:'user',body:object({})})},
    '/internal/jobs/maintenance':{post:operation('每日云函数和手动测试共用清理/结算入口',{type:'object'},{auth:'job',body:object({triggerId:{type:'string',minLength:1,maxLength:128},limit:{type:'integer',minimum:1,maximum:1000,default:100}},['triggerId'])})},
    '/api/assets':{post:operation('申请120秒上传签名；文件尚不可下载',{type:'object'},{auth:'user',key:true,body:object({purpose:{enum:['PRODUCT','STUDENT_ID','DISPUTE']},mimeType:{enum:['image/png','image/jpeg','image/webp']},sizeBytes:{type:'integer',minimum:1,maximum:10485760}})})},
    '/api/assets/{id}/confirm':{post:operation('核验对象内容、大小、类型后固定副本，确认后不可覆盖',{type:'object'},{auth:'user',id:true,key:true,body:object({})})},
    '/api/assets/{id}/download':{get:operation('授权后取得60秒下载签名；公开商品图片允许访客访问',{type:'object'},{id:true,description:'学生证仅本人或管理员可访问，需携带Bearer令牌。未就绪文件无法下载。'})},
    '/api/local-assets/{id}':{get:{summary:'本地演示签名下载；生产环境禁用',parameters:[idParameter,{name:'expires',in:'query',required:true,schema:{type:'integer'}},{name:'signature',in:'query',required:true,schema:text}],responses:{200:{description:'图片原始字节',content:{'image/png':{schema:{type:'string',format:'binary'}},'image/jpeg':{schema:{type:'string',format:'binary'}},'image/webp':{schema:{type:'string',format:'binary'}}}},403:errorResponse}},put:{summary:'本地演示签名上传；使用上传响应中的完整URL和Content-Type',parameters:[idParameter,{name:'expires',in:'query',required:true,schema:{type:'integer'}},{name:'signature',in:'query',required:true,schema:text}],requestBody:{required:true,content:{'image/png':{schema:{type:'string',format:'binary'}},'image/jpeg':{schema:{type:'string',format:'binary'}},'image/webp':{schema:{type:'string',format:'binary'}}}},responses:{204:{description:'上传成功'},403:errorResponse,422:errorResponse}}},
    '/api/admin/terms':{post:operation('管理员新增或停用违禁词',{type:'object'},{auth:'user',key:true,body:object({term:{type:'string',minLength:1,maxLength:100},enabled:{type:'boolean'}})})},
    '/api/admin/interceptions':{get:{...operation('管理员查询逐次拦截记录',{type:'object'},{auth:'user'}),parameters:['userId','word','start','end','offset'].map(name=>({name,in:'query',required:false,schema:name==='offset'?{type:'integer',minimum:0}:text}))}},
    '/api/admin/interceptions.csv':{get:{...operation('按相同筛选导出CSV，不对重复命中去重',{type:'string'},{auth:'user'}),parameters:['userId','word','start','end','offset'].map(name=>({name,in:'query',required:false,schema:name==='offset'?{type:'integer',minimum:0}:text})),responses:{200:{description:'含BOM的UTF-8 CSV，最多5000行',content:{'text/csv':{schema:{type:'string'}}}},403:errorResponse,422:errorResponse}}},
  },
} satisfies Schema;
