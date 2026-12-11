# 独立验收脚本

源码解压后，将本目录文件复制至项目根下`output/verification-20261211/`。从项目根执行`node --import tsx output/verification-20261211/start-preview.ts`，启动隔离临时数据库55441、网页3012、辅助面板3013。退出服务会清理临时数据。

在真实浏览器打开3012，使用Playwright执行run-01.js→run-02.js→run-04.js→run-03.js→run-05.js→run-06.js。每个文件是`async page => { ... }`函数，可在Playwright CLI的run-code中调用。03会前进业务时钟，不能放04前；06包含真实60秒签名等待。脚本依赖本目录模拟图片；不是单元测试替代品。

已有20项公网证据见evidence/public-results.json。public-check.mjs会创建新账户、商品、充值、提现和交易并等待拍卖自然截止；不要将它当作只读检查重复运行。public-followup.mjs只针对本轮新增录屏商品，当前已完成收尾。
