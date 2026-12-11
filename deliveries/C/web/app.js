const $ = id => document.getElementById(id);
const money = cents => (cents / 100).toFixed(2) + ' 元';
let token = '';
let lastActor = null;
$('bid-key').value = crypto.randomUUID();
function show(value, error = false) {
  $('result').textContent = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  $('result-status').textContent = error ? '操作未完成，请查看原因' : value?.cloud ? (value.committed ? `${value.source === 'FUNCTIONGRAPH' ? '云端' : '本地规则'}判断通过，出价事务已成功` : '规则判断拒绝，余额未变化') : value?.can_submit === false ? '提交被拦截，请修改命中词' : '操作已完成';
  $('result-status').className = error || value?.can_submit === false || value?.cloud?.accepted === false ? 'error' : 'ok';
}
async function api(path, body, headers = {}) {
  const response = await fetch(path, {method: body === undefined ? 'GET' : 'POST', headers: {'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json', ...headers}, body: body === undefined ? undefined : JSON.stringify(body)});
  const data = await response.json();
  if (!response.ok) throw data;
  return data;
}
function entry(parent, text) {
  const div = document.createElement('div'); div.className = 'entry'; div.textContent = text; $(parent).append(div); return div;
}
async function refresh() {
  const s = await api('/api/state');
  $('session').textContent = `账号：${s.user.id} / ${s.user.role === 'admin' ? '管理员' : '学生'}　当前时间：${new Date(s.now).toLocaleString('zh-CN', {timeZone:'Asia/Shanghai'})}`;
  $('environment').textContent = s.judge === 'FUNCTIONGRAPH' ? '判定来源：华为 FunctionGraph' : '判定来源：本地测试函数。此模式不能作为真实云端验收结果。';
  $('environment').className = s.judge === 'FUNCTIONGRAPH' ? 'ok' : 'hint';
  // 切换账号后清除上一账号的管理员查询结果。
  if (lastActor !== s.user.id) $('record-list').replaceChildren();
  lastActor = s.user.id;
  ['auctions','wallets','orders','asset-list'].forEach(id => $(id).replaceChildren());
  for (const a of s.auctions) entry('auctions', `${a.id} · ${a.status}\n当前价 ${money(a.current_cents)} / 加价 ${money(a.increment_cents)}\n最高出价人 ${a.leader_id || '暂无'} / 版本 ${a.version}\n截止 ${new Date(a.ends_at).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'})}`);
  for (const w of s.wallets) entry('wallets', `${w.id}　可用 ${money(w.available)} / 冻结 ${money(w.frozen)} / 信用 ${w.credit}`);
  for (const o of s.orders) entry('orders', `${o.id} · ${o.status} · ${money(o.amount_cents)}`);
  $('obs-status').textContent = s.obs_configured ? 'OBS 已配置。链接按设置的有效期失效，学生证仅本人和管理员可查看。' : 'OBS 尚未配置，上传和下载会返回明确错误。';
  for (const a of s.assets) {
    const el = entry('asset-list', `${a.id} · ${a.purpose} · ${a.status}`);
    const button = document.createElement('button'); button.textContent = '获取 60 秒查看链接';
    button.onclick = () => run(async () => {
      const data = await api(`/api/assets/${a.id}/download-link`, {ttl:60});
      const link = document.createElement('a'); link.href = data.url; link.target = '_blank'; link.rel = 'noopener noreferrer'; link.textContent = '在新窗口打开图片'; el.append(link); show({asset_id:a.id,expires_in:60});
    }); el.append(button);
  }
}
async function run(action) {try {await action();} catch(e) {show(e.message ? e : {message:String(e)}, true);}}
function bind(id, action) {$(id).onclick = () => run(action);}
bind('connect', async () => {token = $('token').value.trim(); await refresh(); show('账号已连接');});
bind('new-key', async () => {$('bid-key').value=crypto.randomUUID();});
bind('bid', async () => {
  const value=$('amount').value;
  if (!/^\d+(\.\d{1,2})?$/.test(value)) throw {message:'金额最多保留两位小数'};
  const data=await api(`/api/auctions/${$('auction').value}/bids`,{amount_cents:Math.round(Number(value)*100)},{'Idempotency-Key':$('bid-key').value});
  show(data); await refresh();
});
bind('set-clock',async()=>{show(await api('/api/clock',{now:$('clock').value}));await refresh();});
bind('maintenance',async()=>{show(await api('/api/maintenance',{}));await refresh();});
bind('ledger',async()=>show(await api('/api/ledger')));
bind('submit-product',async()=>show(await api('/api/moderation/submit',{product_id:$('product').value,revision:$('revision').value,title:$('title').value,description:$('description').value})));
function filters(){return new URLSearchParams({user_id:$('filter-user').value,word:$('filter-word').value}).toString();}
bind('records',async()=>{const rows=await api('/api/moderation/records?'+filters());$('record-list').replaceChildren();for(const r of rows)entry('record-list',`#${r.id} · ${r.user_id} · ${r.created_at}\n${r.hit_words.join('；')}`);show({count:rows.length});});
bind('export',async()=>{
  const response=await fetch('/api/moderation/export?'+filters(),{headers:{Authorization:'Bearer '+token}});
  if(!response.ok)throw await response.json();
  const url=URL.createObjectURL(await response.blob()),a=document.createElement('a');a.href=url;a.download='拦截记录.csv';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);show('已按当前筛选条件导出');
});
bind('upload',async()=>{
  const file=$('file').files[0];if(!file)throw {message:'请选择图片'};
  if(file.size>10*1024*1024)throw {message:'图片不能超过 10 MB'};
  const data=await api('/api/assets/upload-link',{purpose:$('purpose').value,content_type:file.type,ttl:120});
  const response=await fetch(data.url,{method:'PUT',headers:data.headers,body:file});
  if(!response.ok)throw {message:'OBS 上传失败，请检查桶跨域规则与签名有效期'};
  show(await api(`/api/assets/${data.asset_id}/confirm`,{}));await refresh();
});
