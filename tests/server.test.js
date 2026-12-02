const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../server');

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

test('full authenticated marketplace flow, AWS endpoints, security, and permission boundaries', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harvestlink-test-'));
  const app = createApp({ dataDir: dir });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  t.after(async () => {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function api(endpoint, body, cookie, extraHeaders = {}) {
    const response = await fetch(base + '/api/' + endpoint, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-HarvestLink': '1',
        ...(cookie ? { Cookie: cookie } : {}),
        ...extraHeaders
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    return {
      status: response.status,
      data: await response.json(),
      cookie: response.headers.get('set-cookie')?.split(';')[0]
    };
  }
  const action = (cookie, actionName, payload) => api('action', { action: actionName, payload }, cookie);

  async function account(email, role) {
    const result = await api('signup', { email, password: 'TestPassword123!' });
    assert.equal(result.status, 200);
    const reg = await action(result.cookie, 'register', { name: role, location: 'Mysuru', role });
    assert.equal(reg.status, 200);
    return result;
  }

  // Health check works without authentication
  const health = await api('health');
  assert.equal(health.status, 200);
  assert.equal(health.data.status, 'ok');
  assert.equal(health.data.db, 'sqlite-wal');

  const farmer = await account('farmer@example.test', 'farmer');
  const buyer = await account('buyer@example.test', 'buyer');
  const admin = await account('admin@example.test', 'buyer');
  const stranger = await account('stranger@example.test', 'buyer');
  app.promote('admin@example.test');

  // Admin cloud-status telemetry check
  assert.equal((await api('cloud-status', undefined, buyer.cookie)).status, 400);
  const cloudStatus = await api('cloud-status', undefined, admin.cookie);
  assert.equal(cloudStatus.status, 200);
  assert.equal(cloudStatus.data.realtime.protocol, 'Server-Sent Events (SSE)');

  // Password change rotates session and updates credentials
  const changed = await api(
    'change-password',
    { currentPassword: 'TestPassword123!', newPassword: 'NewStrongPassword456!' },
    buyer.cookie
  );
  assert.equal(changed.status, 200);
  assert.ok(changed.cookie);
  buyer.cookie = changed.cookie;

  const listing = {
    catalogueId: 'tomato',
    name: 'Tomatoes',
    description: 'Fresh harvest',
    category: 'Vegetables',
    location: 'Mysuru',
    price: 25,
    stock: 10,
    available: true
  };
  assert.equal((await action(farmer.cookie, 'saveProduct', listing)).status, 400);
  assert.equal((await action(buyer.cookie, 'manageUser', { id: farmer.data.user.uid, approved: true, disabled: false })).status, 400);
  assert.equal((await action(admin.cookie, 'manageUser', { id: farmer.data.user.uid, approved: true, disabled: false })).status, 200);

  // Upload image and verify replacing it deletes the old orphaned file
  const up1 = await api('upload', { base64: PNG_1X1.toString('base64') }, farmer.cookie);
  assert.equal(up1.status, 200);
  const saved = await action(farmer.cookie, 'saveProduct', { ...listing, imagePath: up1.data.path });
  const productId = saved.data.id;
  assert.equal(saved.status, 200);
  assert.equal(fs.existsSync(path.join(dir, 'uploads', up1.data.path)), true);

  const up2 = await api('upload', { base64: PNG_1X1.toString('base64') }, farmer.cookie);
  assert.equal(up2.status, 200);
  assert.equal((await action(farmer.cookie, 'saveProduct', { ...listing, id: productId, imagePath: up2.data.path })).status, 200);
  assert.equal(fs.existsSync(path.join(dir, 'uploads', up1.data.path)), false);
  assert.equal(fs.existsSync(path.join(dir, 'uploads', up2.data.path)), true);

  assert.equal((await action(buyer.cookie, 'saveProduct', { ...listing, id: productId })).status, 400);

  // Order with pickupSlot
  const order = {
    items: [{ id: productId, quantity: 3 }],
    pickupDate: new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10),
    pickupSlot: 'Evening (4–7 PM)',
    requestId: 'checkout-test-12345'
  };
  const placed = await action(buyer.cookie, 'order', order);
  assert.equal(placed.status, 200);
  const orderId = placed.data.orderIds[0];
  assert.equal(app.get('orders', orderId).pickupSlot, 'Evening (4–7 PM)');
  assert.equal(app.get('products', productId).stock, 7);

  // Duplicate checkout idempotency
  await action(buyer.cookie, 'order', order);
  assert.equal(app.get('products', productId).stock, 7);
  assert.equal(app.list('orders').length, 1);

  const privateOrders = await api('records?collection=orders', undefined, stranger.cookie);
  assert.equal(privateOrders.data.records.length, 0);
  assert.equal((await action(stranger.cookie, 'orderStatus', { id: orderId, status: 'Cancelled' })).status, 400);
  assert.equal((await action(buyer.cookie, 'review', { orderId, rating: 5, comment: 'Good' })).status, 400);

  for (const status of ['Accepted', 'Ready for pickup', 'Completed']) {
    assert.equal((await action(farmer.cookie, 'orderStatus', { id: orderId, status })).status, 200);
  }
  assert.equal((await action(buyer.cookie, 'review', { orderId, rating: 5, comment: 'Good produce' })).status, 200);
  assert.equal((await action(buyer.cookie, 'review', { orderId, rating: 5, comment: 'Again' })).status, 400);

  // Farmer rejection with reason restores stock once
  const second = await action(buyer.cookie, 'order', { ...order, requestId: 'checkout-test-second' });
  assert.equal(app.get('products', productId).stock, 4);
  const rejected = await action(farmer.cookie, 'orderStatus', {
    id: second.data.orderIds[0],
    status: 'Rejected',
    reason: 'Harvest delayed due to weather'
  });
  assert.equal(rejected.status, 200);
  assert.equal(app.get('orders', second.data.orderIds[0]).rejectionReason, 'Harvest delayed due to weather');
  assert.equal(app.get('products', productId).stock, 7);
  assert.equal((await action(farmer.cookie, 'orderStatus', { id: second.data.orderIds[0], status: 'Rejected' })).status, 400);
  assert.equal(app.get('products', productId).stock, 7);

  // Concurrent purchase protection
  const raced = await Promise.all(
    ['race-transaction-1', 'race-transaction-2'].map(requestId =>
      action(buyer.cookie, 'order', { ...order, items: [{ id: productId, quantity: 5 }], requestId })
    )
  );
  assert.deepEqual(raced.map(r => r.status).sort(), [200, 400]);
  assert.equal(app.get('products', productId).stock, 2);

  assert.equal((await api('upload', { base64: Buffer.from('not an image').toString('base64') }, farmer.cookie)).status, 400);
  await action(admin.cookie, 'moderate', { id: productId, hidden: true });
  assert.equal((await api('records?collection=products')).data.records.length, 0);
  await action(admin.cookie, 'manageUser', { id: buyer.data.user.uid, approved: true, disabled: true });
  assert.equal((await action(buyer.cookie, 'report', { productId, reason: 'test' })).status, 400);

  const root = await fetch(base);
  assert.equal(root.status, 200);
  assert.match(await root.text(), /HarvestLink/);

  const evil = await fetch(base + '/api/logout', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-HarvestLink': '1', Origin: 'https://evil.test' },
    body: '{}'
  });
  assert.equal(evil.status, 400);
});
