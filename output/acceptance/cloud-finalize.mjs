import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';

const origin = 'https://121.36.100.86';
const tokens = {};
const path = new URL('./cloud-finalize.json', import.meta.url);
const evidence = { origin, startedAt: new Date().toISOString(), checks: [] };
async function api(method, path, as, body, key = randomUUID()) {
  const response = await fetch(origin + path, {
    method,
    headers: { 'content-type': 'application/json', 'idempotency-key': key,
      ...(as ? { authorization: 'Bearer ' + tokens[as] } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15000)
  });
  const result = await response.json();
  assert.equal(response.status, 200, `${path}: ${result.code}`);
  return result.data;
}
function check(name, data) { evidence.checks.push({ name, ...data }); console.log(JSON.stringify({ name, ...data })); }
try {
  for (const login of ['admin', 'buyer2', 'seller1']) {
    tokens[login] = (await api('POST', '/api/auth/login', null, { login, password: 'CampusDemo!2026' })).token;
  }
  const state = await api('GET', '/api/state', 'admin');
  const auction = state.auctions.find(a => a.id === '01c8fbe8-e40e-49fb-824c-39db228a6d87');
  assert.equal(auction.status, 'SETTLED');
  const orders = state.orders.filter(o => o.product_id === auction.product_id);
  assert.equal(orders.length, 1);
  const order = orders[0];
  assert.equal(order.kind, 'AUCTION');
  assert.equal(Number(order.amount_cents), 13000);
  const buyerBefore = await api('GET', '/api/wallet', 'buyer2');
  const sellerBefore = await api('GET', '/api/wallet', 'seller1');
  const reconciliationBefore = await api('GET', '/api/admin/reconciliation', 'admin');
  if (order.status === 'PAID_ESCROW') {
    assert.equal(buyerBefore.frozenCents, 0);
    assert.equal(buyerBefore.escrowCents, 13000);
  }
  check('unique-auction-order-and-escrow', { auctionId: auction.id, orderId: order.id,
    statusBefore: order.status, amountCents: 13000, buyerBefore, sellerBefore, reconciliationBefore });
  if (order.status === 'PAID_ESCROW') {
    const key = `finalize-ship-${order.id}`;
    const shipped = await api('POST', `/api/orders/${order.id}/ship`, 'seller1', {}, key);
    assert.deepEqual(await api('POST', `/api/orders/${order.id}/ship`, 'seller1', {}, key), shipped);
    assert.equal(shipped.order.status, 'SHIPPED');
    check('auction-shipped-and-replayed', { orderId: order.id, status: shipped.order.status });
  }
  // Receipt is completed on the real public browser to capture the visible workflow.
  const product = state.products.find(p => p.title === '浏览器OBS上传验收台灯');
  assert.equal(product.status, 'ON_SALE');
  assert.equal(product.asset_ids.length, 1);
  const publicProduct = await api('GET', `/api/products/${product.id}`);
  const asset = await api('GET', `/api/assets/${product.asset_ids[0]}/download`);
  const image = await fetch(asset.url);
  assert.equal(image.status, 200);
  assert.ok((await image.arrayBuffer()).byteLength > 0);
  check('browser-upload-approved-public-image', { productId: publicProduct.id, assetId: product.asset_ids[0],
    reviewReason: product.review_reason, anonymousImageStatus: image.status });
  evidence.completedAt = new Date().toISOString();
} catch (error) {
  evidence.error = { message: error.message }; console.error(error.message); process.exitCode = 1;
}
await writeFile(path, JSON.stringify(evidence, null, 2) + '\n');
