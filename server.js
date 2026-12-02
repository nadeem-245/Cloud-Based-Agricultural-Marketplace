'use strict';
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const { DatabaseSync } = require('node:sqlite');
const D = require('./functions/domain');
const Catalogue = require('./catalogue');
const { createS3Client } = require('./s3');

const scrypt = promisify(crypto.scrypt);
const id = () => crypto.randomUUID();
const stamp = () => ({ seconds: Math.floor(Date.now() / 1000) });

async function passwordHash(password, salt = crypto.randomBytes(16).toString('hex')) {
  D.assert(typeof password === 'string' && password.length >= 8 && password.length <= 128, 'Use a password of 8–128 characters');
  return `${salt}:${(await scrypt(password, salt, 64)).toString('hex')}`;
}

function verifyPasswordHash(computed, stored) {
  const a = Buffer.from(computed);
  const b = Buffer.from(stored);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function clientIp(req) {
  const trustProxy = process.env.TRUST_PROXY === '1' || process.env.NODE_ENV === 'production';
  if (trustProxy) {
    const realIp = req.headers['x-real-ip'];
    if (typeof realIp === 'string' && realIp.trim()) return realIp.trim();
    const forwarded = req.headers['x-forwarded-for'];
    if (typeof forwarded === 'string' && forwarded.trim()) return forwarded.split(',')[0].trim();
  }
  return req.socket.remoteAddress || 'unknown';
}

function createApp(options = {}) {
  const dir = options.dataDir || process.env.DATA_DIR || path.join(__dirname, 'data');
  const dbPath = path.join(dir, 'marketplace.sqlite');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(dir, 'uploads'), { recursive: true });

  const s3 = options.s3 || createS3Client(process.env);
  const db = new DatabaseSync(dbPath);
  db.exec(
    'PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; ' +
      'CREATE TABLE IF NOT EXISTS accounts (id TEXT PRIMARY KEY,email TEXT UNIQUE NOT NULL,password TEXT NOT NULL); ' +
      'CREATE TABLE IF NOT EXISTS records (collection TEXT NOT NULL,id TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(collection,id)); ' +
      'CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY,userId TEXT NOT NULL,expires INTEGER NOT NULL);'
  );

  // Server-Sent Events (SSE) clients for lightweight live updates instead of aggressive polling
  const sseClients = new Set();
  const broadcast = collections => {
    const payload = `event: update\ndata: ${JSON.stringify({ collections, at: Date.now() })}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(payload);
      } catch {
        sseClients.delete(res);
      }
    }
  };

  const get = (c, key) => {
    const r = db.prepare('SELECT data FROM records WHERE collection=? AND id=?').get(c, key);
    return r ? { ...JSON.parse(r.data), id: key } : null;
  };
  const list = c =>
    db
      .prepare('SELECT id,data FROM records WHERE collection=?')
      .all(c)
      .map(r => ({ ...JSON.parse(r.data), id: r.id }));
  const put = (c, key, value) =>
    db
      .prepare('INSERT INTO records(collection,id,data) VALUES(?,?,?) ON CONFLICT(collection,id) DO UPDATE SET data=excluded.data')
      .run(c, key, JSON.stringify(value));
  const patch = (c, key, value) => {
    const prev = get(c, key);
    D.assert(prev, 'Record not found');
    const next = { ...prev, ...value };
    put(c, key, next);
    if (c === 'products') stockAlert(prev, next);
  };

  function stockAlert(before, after) {
    const state = Catalogue.stockState(after);
    if (state === 'healthy' || (before && Catalogue.stockState(before) === state)) return;
    put('notifications', id(), {
      userId: after.farmerId,
      productId: after.id || null,
      message:
        state === 'sold-out'
          ? `${after.name} is sold out. Restock to receive new orders.`
          : `Low stock: ${after.name} has ${after.stock} kg left (alert at ${after.lowStockThreshold ?? 10} kg).`,
      read: false,
      createdAt: stamp()
    });
  }

  const transaction = fn => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      db.exec('COMMIT');
      return value;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  };

  const normalize = value => String(value || '').toLowerCase().trim().replace(/[^a-z0-9]+/g, ' ');
  const rulesFor = p =>
    list('priceRules').filter(
      r =>
        r.active &&
        ((r.catalogueId && r.catalogueId === p.catalogueId) ||
          r.id === p.priceRuleId ||
          [r.name, ...r.aliases].some(n => (' ' + normalize(p.name) + ' ').includes(' ' + normalize(n) + ' ')))
    );
  const checkPrice = p => {
    for (const r of rulesFor(p)) {
      D.assert(p.price <= r.maxPrice, `Price exceeds the admin limit for ${r.name}: maximum ₹${r.maxPrice}/kg. Please lower your price.`);
    }
  };
  const notify = (uid, orderId, message) =>
    put('notifications', id(), { userId: uid, orderId, message, read: false, createdAt: stamp() });

  function deleteOldImage(imagePath) {
    if (!imagePath) return;
    if (s3.enabled) {
      s3.deleteObject(imagePath);
      return;
    }
    const root = path.join(dir, 'uploads');
    const target = path.resolve(root, imagePath);
    if (target.startsWith(root + path.sep) && fs.existsSync(target)) {
      try {
        fs.unlinkSync(target);
      } catch {
        // Ignore cleanup errors
      }
    }
  }

  function dispatch(uid, action, p = {}) {
    let staleImage = '';
    const touched = new Set();
    const result = transaction(() => {
      const profile = get('users', uid);
      if (action === 'register') {
        D.assert(!profile, 'Profile already exists');
        D.assert(['farmer', 'buyer'].includes(p.role), 'Invalid account role');
        put('users', uid, {
          name: D.text(p.name),
          location: D.text(p.location),
          role: p.role,
          approved: p.role === 'buyer',
          disabled: false,
          createdAt: stamp()
        });
        touched.add('users');
        return { ok: true };
      }
      D.assert(profile && !profile.disabled, 'Account unavailable');
      const farmer = profile.role === 'farmer' && profile.approved;
      const admin = profile.role === 'admin';

      if (action === 'profile') {
        patch('users', uid, { name: D.text(p.name), location: D.text(p.location) });
        touched.add('users');
        return { ok: true };
      }
      if (action === 'saveProduct') {
        D.assert(farmer, 'An approved farmer account is required');
        const value = D.listing(p);
        const key = p.id || id();
        const old = get('products', key);
        D.assert(!old || old.farmerId === uid, 'You do not own this listing');
        const item = Catalogue.items.find(i => i.id === p.catalogueId);
        D.assert(item, 'Choose a standard catalogue item');
        D.assert(
          !old?.catalogueId || old.catalogueId === item.id,
          'The catalogue item cannot be changed on an existing listing. Create a new listing instead.'
        );
        value.catalogueId = item.id;
        value.catalogueName = item.name;
        value.category = item.category;
        value.lowStockThreshold = D.integer(p.lowStockThreshold ?? 10, 1, 1000000);
        const ruleId = old?.priceRuleId || p.priceRuleId || '';
        if (ruleId) D.assert(get('priceRules', ruleId), 'Select a valid price guideline');
        value.priceRuleId = ruleId;
        checkPrice(value);

        if (p.imagePath) {
          D.assert(
            typeof p.imagePath === 'string' &&
              p.imagePath.startsWith(`${uid}/`) &&
              /^[a-zA-Z0-9_/-]+\.(png|jpg|webp)$/.test(p.imagePath) &&
              !p.imagePath.includes('..'),
            'Invalid image'
          );
          if (!s3.enabled) {
            D.assert(fs.existsSync(path.join(dir, 'uploads', p.imagePath)), 'Image not uploaded');
          }
        }
        const nextImage = p.imagePath || old?.imagePath || '';
        if (old?.imagePath && p.imagePath && old.imagePath !== p.imagePath) {
          staleImage = old.imagePath;
        }
        put('products', key, {
          ...value,
          farmerId: uid,
          farmerName: profile.name,
          imagePath: nextImage,
          hidden: old?.hidden || false,
          updatedAt: stamp()
        });
        stockAlert(old, { ...value, id: key, farmerId: uid });
        touched.add('products');
        touched.add('notifications');
        return { id: key };
      }
      if (action === 'order') {
        D.assert(profile.role === 'buyer', 'Buyer account required');
        const items = D.cart(p.items);
        D.assert(typeof p.pickupDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(p.pickupDate), 'Choose a pickup date');
        const date = new Date(`${p.pickupDate}T00:00:00Z`);
        D.assert(
          Number.isFinite(+date) &&
            date.toISOString().slice(0, 10) === p.pickupDate &&
            +date > Date.now() &&
            +date < Date.now() + 90 * 86400000,
          'Choose a pickup date within the next 90 days'
        );
        const slot = D.pickupSlot(p.pickupSlot);
        D.assert(typeof p.requestId === 'string' && /^[A-Za-z0-9_-]{10,80}$/.test(p.requestId), 'Invalid checkout reference');
        const receiptKey = `${uid}_${p.requestId}`;
        const existing = get('checkouts', receiptKey);
        if (existing) return existing;

        const groups = new Map();
        for (const i of items) {
          const product = get('products', i.id);
          const seller = product && get('users', product.farmerId);
          D.assert(product && product.available && !product.hidden && product.stock >= i.quantity, 'Product unavailable or insufficient stock');
          D.assert(seller && seller.approved && !seller.disabled, 'Farmer unavailable');
          checkPrice(product);
          const lines = groups.get(product.farmerId) || [];
          lines.push({ productId: product.id, name: product.name, price: product.price, quantity: i.quantity });
          groups.set(product.farmerId, lines);
          patch('products', product.id, { stock: product.stock - i.quantity });
        }
        const orderIds = [];
        for (const [farmerId, lines] of groups) {
          const key = id();
          orderIds.push(key);
          put('orders', key, {
            buyerId: uid,
            buyerName: profile.name,
            farmerId,
            items: lines,
            total: lines.reduce((s, i) => s + i.price * i.quantity, 0),
            status: 'Pending',
            pickupDate: p.pickupDate,
            pickupSlot: slot,
            payment: 'Pay at pickup',
            createdAt: stamp()
          });
          notify(farmerId, key, `New order from ${profile.name} (${p.pickupDate} · ${slot})`);
        }
        put('checkouts', receiptKey, { orderIds });
        touched.add('products');
        touched.add('orders');
        touched.add('notifications');
        return { orderIds };
      }
      if (action === 'orderStatus') {
        const o = get('orders', p.id);
        D.assert(o, 'Order not found');
        const restore = D.transition(o, p.status, uid);
        const cancellationReason = p.status === 'Cancelled' ? D.text(p.reason, 500) : null;
        const rejectionReason =
          p.status === 'Rejected' && typeof p.reason === 'string' && p.reason.trim() ? D.text(p.reason, 500) : null;
        if (restore) {
          o.items.forEach(i => {
            const product = get('products', i.productId);
            D.assert(product, 'Product not found');
            patch('products', i.productId, { stock: product.stock + i.quantity });
          });
        }
        patch('orders', o.id, {
          status: p.status,
          ...(cancellationReason ? { cancellationReason } : {}),
          ...(rejectionReason ? { rejectionReason } : {}),
          updatedAt: stamp()
        });
        const detail = rejectionReason ? ` (${rejectionReason})` : '';
        notify(uid === o.buyerId ? o.farmerId : o.buyerId, o.id, `Order ${p.status.toLowerCase()}${detail}`);
        touched.add('orders');
        touched.add('products');
        touched.add('notifications');
        return { ok: true };
      }
      if (action === 'review') {
        const o = get('orders', p.orderId);
        D.assert(o && o.buyerId === uid && o.status === 'Completed', 'Only your completed orders can be reviewed');
        D.assert(!get('reviews', o.id), 'This order has already been reviewed');
        put('reviews', o.id, {
          buyerId: uid,
          buyerName: profile.name,
          farmerId: o.farmerId,
          rating: D.integer(p.rating, 1, 5),
          comment: D.text(p.comment, 1000),
          createdAt: stamp()
        });
        touched.add('reviews');
        return { ok: true };
      }
      if (action === 'report') {
        D.assert(get('products', p.productId), 'Product not found');
        put('reports', id(), {
          productId: p.productId,
          reporterId: uid,
          reason: D.text(p.reason, 1000),
          status: 'Open',
          createdAt: stamp()
        });
        touched.add('reports');
        return { ok: true };
      }
      if (action === 'markRead') {
        D.assert(get('notifications', p.id)?.userId === uid, 'Not your notification');
        patch('notifications', p.id, { read: true });
        touched.add('notifications');
        return { ok: true };
      }
      D.assert(admin, 'Administrator access required');
      if (action === 'savePriceRule') {
        const item = Catalogue.items.find(i => i.id === p.catalogueId);
        D.assert(item, 'Choose a standard catalogue item');
        const name = item.name;
        const maxPrice = D.integer(p.maxPrice, 1, 100000);
        D.assert(typeof p.active === 'boolean', 'Invalid price rule state');
        D.assert(Array.isArray(p.aliases) && p.aliases.length <= 20, 'Provide up to 20 aliases');
        const aliases = p.aliases.map(a => D.text(a));
        const key = p.id || id();
        if (p.id) D.assert(get('priceRules', key), 'Price guideline not found');
        put('priceRules', key, {
          name,
          catalogueId: item.id,
          maxPrice,
          aliases: [...new Set([...item.aliases, ...aliases])],
          active: p.active,
          updatedAt: stamp()
        });
        touched.add('priceRules');
        return { id: key };
      }
      if (action === 'manageUser') {
        const target = get('users', p.id);
        D.assert(target && target.role !== 'admin' && target.id !== uid, 'Account cannot be changed');
        D.assert(typeof p.disabled === 'boolean' && typeof p.approved === 'boolean', 'Invalid state');
        patch('users', p.id, { disabled: p.disabled, approved: p.approved });
        touched.add('users');
        return { ok: true };
      }
      if (action === 'moderate') {
        D.assert(typeof p.hidden === 'boolean', 'Invalid state');
        patch('products', p.id, { hidden: p.hidden });
        touched.add('products');
        return { ok: true };
      }
      if (action === 'resolveReport') {
        patch('reports', p.id, { status: 'Resolved' });
        touched.add('reports');
        return { ok: true };
      }
      throw Error('Unknown action');
    });

    if (staleImage) deleteOldImage(staleImage);
    if (touched.size) broadcast([...touched]);
    return result;
  }

  function readable(collection, uid) {
    const profile = uid && get('users', uid);
    const active = profile && !profile.disabled;
    const admin = active && profile.role === 'admin';
    D.assert(
      ['users', 'products', 'orders', 'reviews', 'notifications', 'reports', 'priceRules'].includes(collection),
      'Unknown collection'
    );
    return list(collection).filter(r => {
      if (collection === 'products') return !r.hidden || (active && r.farmerId === uid) || admin;
      if (collection === 'reviews' || collection === 'priceRules') return true;
      if (collection === 'users') return r.id === uid || admin;
      if (!active) return false;
      if (collection === 'orders') return admin || r.buyerId === uid || r.farmerId === uid;
      if (collection === 'notifications') return r.userId === uid;
      return admin;
    });
  }

  function migrateCatalogue() {
    transaction(() => {
      for (const collection of ['products', 'priceRules']) {
        for (const row of list(collection)) {
          if (row.catalogueId) continue;
          const item = Catalogue.infer(row.name);
          if (item) {
            put(collection, row.id, {
              ...row,
              catalogueId: item.id,
              ...(collection === 'products'
                ? { catalogueName: item.name, category: item.category, lowStockThreshold: row.lowStockThreshold ?? 10 }
                : {})
            });
          }
        }
      }
    });
  }
  migrateCatalogue();

  const rates = new Map();
  const startedAt = Date.now();
  const server = http.createServer(async (req, res) => {
    const appOrigin = process.env.APP_ORIGIN || '';
    const secure = process.env.NODE_ENV === 'production' && (!appOrigin || appOrigin.startsWith('https://'));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; img-src 'self' data: https:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; script-src 'self'; connect-src 'self'; frame-ancestors 'none'"
    );

    const json = (status, value) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(value));
    };

    try {
      const url = new URL(req.url, 'http://localhost');
      const token = (req.headers.cookie || '')
        .split(';')
        .map(x => x.trim())
        .find(x => x.startsWith('hl_session='))
        ?.slice(11);
      const session = token
        ? db
            .prepare('SELECT userId FROM sessions WHERE token=? AND expires>?')
            .get(crypto.createHash('sha256').update(token).digest('hex'), Date.now())
        : null;
      const uid = session?.userId;

      if (url.pathname.startsWith('/api/')) {
        if (url.pathname === '/api/health' && req.method === 'GET') {
          db.prepare('SELECT 1 AS ok').get();
          return json(200, {
            status: 'ok',
            uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
            storageMode: s3.enabled ? 's3' : 'local-ebs',
            db: 'sqlite-wal',
            activeStreams: sseClients.size,
            memoryMB: Math.round(process.memoryUsage().rss / 1024 / 1024),
            timestamp: new Date().toISOString()
          });
        }

        if (url.pathname === '/api/events' && req.method === 'GET') {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no'
          });
          res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);
          sseClients.add(res);
          const ping = setInterval(() => {
            try {
              res.write(': keepalive\n\n');
            } catch {
              clearInterval(ping);
              sseClients.delete(res);
            }
          }, 25_000);
          req.on('close', () => {
            clearInterval(ping);
            sseClients.delete(res);
          });
          return;
        }

        if (!['GET', 'POST'].includes(req.method)) return json(405, { error: 'Method not allowed' });

        let body = {};
        if (req.method === 'POST') {
          D.assert(req.headers['x-harvestlink'] === '1', 'Missing request header');
          if (req.headers.origin) {
            const expected = process.env.APP_ORIGIN || `http://${req.headers.host}`;
            D.assert(req.headers.origin === expected, 'Origin not allowed');
          }
          D.assert((req.headers['content-type'] || '').startsWith('application/json'), 'JSON required');
          let bytes = 0;
          const chunks = [];
          for await (const chunk of req) {
            bytes += chunk.length;
            D.assert(bytes <= 8 * 1024 * 1024, 'Request too large');
            chunks.push(chunk);
          }
          body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
        }

        if (url.pathname === '/api/session' && req.method === 'GET') {
          const account = uid && db.prepare('SELECT id,email FROM accounts WHERE id=?').get(uid);
          return json(200, {
            user: account ? { uid: account.id, email: account.email } : null,
            demo: !!options.demo,
            storageMode: s3.enabled ? 's3' : 'local-ebs'
          });
        }

        if (['/api/login', '/api/signup'].includes(url.pathname) && req.method === 'POST') {
          const key = clientIp(req);
          const rate = rates.get(key) || { at: Date.now(), count: 0 };
          if (Date.now() - rate.at > 60000) {
            rate.at = Date.now();
            rate.count = 0;
          }
          D.assert(++rate.count <= 20, 'Too many attempts. Try again in a minute.');
          rates.set(key, rate);
          if (rates.size > 5000) rates.clear();

          const email = D.text(body.email, 254).toLowerCase();
          D.assert(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email), 'Invalid email');
          let account = db.prepare('SELECT * FROM accounts WHERE email=?').get(email);
          if (url.pathname === '/api/signup') {
            D.assert(!account, 'Account already exists');
            account = { id: id(), email, password: await passwordHash(body.password) };
            db.prepare('INSERT INTO accounts VALUES(?,?,?)').run(account.id, email, account.password);
          } else {
            const stored = account?.password || '00000000000000000000000000000000:' + Buffer.alloc(64).toString('hex');
            const computed = await passwordHash(body.password, stored.split(':')[0]);
            D.assert(account && verifyPasswordHash(computed, stored), 'Incorrect email or password');
            D.assert(!get('users', account.id)?.disabled, 'Account suspended');
          }
          const raw = crypto.randomBytes(32).toString('hex');
          db.prepare('DELETE FROM sessions WHERE expires<=?').run(Date.now());
          db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(
            crypto.createHash('sha256').update(raw).digest('hex'),
            account.id,
            Date.now() + 7 * 86400000
          );
          res.setHeader(
            'Set-Cookie',
            `hl_session=${raw}; HttpOnly; SameSite=Lax; Path=/; Max-Age=604800${secure ? '; Secure' : ''}`
          );
          return json(200, { user: { uid: account.id, email: account.email } });
        }

        if (url.pathname === '/api/logout' && req.method === 'POST') {
          if (token) {
            db.prepare('DELETE FROM sessions WHERE token=?').run(crypto.createHash('sha256').update(token).digest('hex'));
          }
          res.setHeader('Set-Cookie', `hl_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure ? '; Secure' : ''}`);
          return json(200, { ok: true });
        }

        if (url.pathname === '/api/records' && req.method === 'GET') {
          return json(200, { records: readable(url.searchParams.get('collection'), uid) });
        }

        if (!uid) return json(401, { error: 'Please sign in' });

        if (url.pathname === '/api/change-password' && req.method === 'POST') {
          const account = db.prepare('SELECT * FROM accounts WHERE id=?').get(uid);
          D.assert(account, 'Account not found');
          const computed = await passwordHash(body.currentPassword, account.password.split(':')[0]);
          D.assert(verifyPasswordHash(computed, account.password), 'Current password is incorrect');
          D.assert(body.newPassword !== body.currentPassword, 'Choose a different new password');
          const nextHash = await passwordHash(body.newPassword);
          const raw = crypto.randomBytes(32).toString('hex');
          transaction(() => {
            db.prepare('UPDATE accounts SET password=? WHERE id=?').run(nextHash, uid);
            db.prepare('DELETE FROM sessions WHERE userId=?').run(uid);
            db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(
              crypto.createHash('sha256').update(raw).digest('hex'),
              uid,
              Date.now() + 7 * 86400000
            );
          });
          res.setHeader(
            'Set-Cookie',
            `hl_session=${raw}; HttpOnly; SameSite=Lax; Path=/; Max-Age=604800${secure ? '; Secure' : ''}`
          );
          return json(200, { ok: true });
        }

        if (url.pathname === '/api/cloud-status' && req.method === 'GET') {
          const profile = get('users', uid);
          D.assert(profile && !profile.disabled && profile.role === 'admin', 'Administrator access required');
          const dbSizeKB = fs.existsSync(dbPath) ? Math.round(fs.statSync(dbPath).size / 1024) : 0;
          const mem = process.memoryUsage();
          return json(200, {
            compute: {
              hostname: os.hostname(),
              platform: `${os.type()} ${os.release()} (${os.arch()})`,
              nodeVersion: process.version,
              uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
              rssMB: Math.round(mem.rss / 1024 / 1024),
              heapUsedMB: Math.round(mem.heapUsed / 1024 / 1024),
              cpuCores: os.cpus().length
            },
            storage: {
              mode: s3.enabled ? 'Amazon S3 Object Storage' : 'EC2 EBS Local Disk',
              bucket: s3.enabled ? s3.bucket : null,
              region: s3.enabled ? s3.region : process.env.AWS_REGION || 'local',
              databaseEngine: 'SQLite 3 (WAL Mode)',
              databaseSizeKB: dbSizeKB
            },
            realtime: {
              protocol: 'Server-Sent Events (SSE)',
              activeClients: sseClients.size
            },
            security: {
              environment: process.env.NODE_ENV || 'development',
              httpsCookies: secure,
              proxyAwareRateLimit: process.env.TRUST_PROXY === '1' || secure,
              passwordHashing: 'scrypt (64-byte derived key)',
              csrfProtection: 'SameSite=Lax + Origin + X-HarvestLink header'
            },
            counts: {
              users: list('users').length,
              products: list('products').length,
              orders: list('orders').length,
              priceRules: list('priceRules').length
            }
          });
        }

        if (url.pathname === '/api/action' && req.method === 'POST') {
          return json(200, dispatch(uid, body.action, body.payload));
        }

        if (url.pathname === '/api/upload' && req.method === 'POST') {
          const p = get('users', uid);
          D.assert(p?.role === 'farmer' && p.approved && !p.disabled, 'Approved farmer account required');
          D.assert(typeof body.base64 === 'string', 'Missing file');
          const bytes = Buffer.from(body.base64, 'base64');
          D.assert(bytes.length > 0 && bytes.length < 5 * 1024 * 1024, 'Image must be under 5 MB');
          let ext;
          let contentType;
          if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
            ext = 'png';
            contentType = 'image/png';
          } else if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) {
            ext = 'jpg';
            contentType = 'image/jpeg';
          } else if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
            ext = 'webp';
            contentType = 'image/webp';
          }
          D.assert(ext, 'Use a valid PNG, JPEG or WebP');
          const name = `${uid}/${id()}.${ext}`;
          if (s3.enabled) {
            await s3.putObject(name, bytes, contentType);
          } else {
            fs.mkdirSync(path.join(dir, 'uploads', uid), { recursive: true });
            fs.writeFileSync(path.join(dir, 'uploads', name), bytes);
          }
          return json(200, { path: name, storage: s3.enabled ? 's3' : 'local-ebs' });
        }
        return json(404, { error: 'Endpoint not found' });
      }

      D.assert(req.method === 'GET' || req.method === 'HEAD', 'Method not allowed');
      const upload = url.pathname.startsWith('/uploads/');
      if (upload && s3.enabled) {
        const relative = decodeURIComponent(url.pathname.slice(9));
        D.assert(/^[a-zA-Z0-9_/-]+\.(png|jpg|webp)$/.test(relative) && !relative.includes('..'), 'Invalid path');
        if (s3.publicBaseUrl) {
          res.writeHead(302, { Location: `${s3.publicBaseUrl}/${relative}`, 'Cache-Control': 'public, max-age=86400' });
          return res.end();
        }
        const obj = await s3.getObject(relative);
        if (!obj.ok) {
          res.writeHead(404);
          return res.end('Not found');
        }
        res.writeHead(200, {
          'Content-Type': obj.headers.get('content-type') || 'application/octet-stream',
          'Cache-Control': 'public, max-age=86400'
        });
        if (req.method === 'HEAD') return res.end();
        const buf = Buffer.from(await obj.arrayBuffer());
        return res.end(buf);
      }

      const root = upload ? path.join(dir, 'uploads') : path.join(__dirname, 'dist');
      let relative = decodeURIComponent(upload ? url.pathname.slice(9) : url.pathname.slice(1));
      if (!relative || relative === 'index.html') relative = 'cloud.html';
      const target = path.resolve(root, relative);
      D.assert(target.startsWith(root + path.sep), 'Invalid path');
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
        res.writeHead(404);
        return res.end('Not found');
      }
      const mime = {
        '.html': 'text/html; charset=utf-8',
        '.js': 'text/javascript; charset=utf-8',
        '.css': 'text/css; charset=utf-8',
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.webp': 'image/webp',
        '.svg': 'image/svg+xml',
        '.json': 'application/json'
      }[path.extname(target)];
      D.assert(mime, 'File type not served');
      res.writeHead(200, {
        'Content-Type': mime,
        'Cache-Control': upload ? 'public, max-age=86400' : 'no-cache'
      });
      if (req.method === 'HEAD') res.end();
      else fs.createReadStream(target).pipe(res);
    } catch (e) {
      if (!res.headersSent) json(400, { error: e.message || 'Request failed' });
      else res.end();
    }
  });

  async function seed() {
    D.assert(!process.env.NODE_ENV || process.env.NODE_ENV !== 'production', 'Demo accounts cannot be created in production');
    if (list('users').length) return;
    for (const [role, name, email] of [
      ['admin', 'Project Admin', 'admin@harvestlink.test'],
      ['farmer', 'Ramesh Gowda', 'farmer@harvestlink.test'],
      ['buyer', 'Demo Buyer', 'buyer@harvestlink.test']
    ]) {
      const uid = id();
      db.prepare('INSERT INTO accounts VALUES(?,?,?)').run(uid, email, await passwordHash('HarvestDemo123!'));
      put('users', uid, { name, location: 'Mysuru, Karnataka', role, approved: true, disabled: false, createdAt: stamp() });
      if (role === 'farmer') {
        for (const [productName, category, price, stock] of [
          ['Vine-ripened tomatoes', 'Vegetables', 38, 120],
          ['Fresh green broccoli', 'Vegetables', 85, 45],
          ['Sweet pomegranates', 'Fruits', 140, 60],
          ['Golden sweet corn', 'Vegetables', 45, 90],
          ['Fresh bananas', 'Fruits', 55, 80],
          ['Sona Masoori rice', 'Grains', 62, 240]
        ]) {
          put('products', id(), {
            name: productName,
            category,
            price,
            stock,
            description: 'Fresh seasonal produce available for farm pickup. Sample listing for your project demonstration.',
            location: 'Mysuru, Karnataka',
            farmerId: uid,
            farmerName: 'Ramesh Gowda',
            available: true,
            hidden: false,
            imagePath: '',
            updatedAt: stamp()
          });
        }
      }
    }
    migrateCatalogue();
  }

  function promote(email) {
    const account = db.prepare('SELECT id FROM accounts WHERE email=?').get(email.toLowerCase());
    D.assert(account && get('users', account.id), 'Register and complete this profile first');
    patch('users', account.id, { role: 'admin', approved: true, disabled: false });
  }

  function close() {
    for (const res of sseClients) {
      try {
        res.end();
      } catch {
        // Ignore
      }
    }
    sseClients.clear();
    return new Promise(resolve => server.close(() => {
      try {
        db.close();
      } catch {
        // Ignore if already closed
      }
      resolve();
    }));
  }

  return { server, db, s3, seed, promote, dispatch, get, list, put, close };
}

if (require.main === module) {
  (async () => {
    const demo = process.argv.includes('--demo');
    if (demo && process.env.NODE_ENV === 'production') throw Error('Demo mode is local only');
    const app = createApp({ demo });
    const flag = process.argv.indexOf('--make-admin');
    if (flag >= 0) {
      app.promote(process.argv[flag + 1]);
      console.log('Administrator role granted. Sign out and back in.');
      app.db.close();
      return;
    }
    if (demo) await app.seed();
    const host = process.env.HOST || '127.0.0.1';
    const port = Number(process.env.PORT || 3000);
    app.server.listen(port, host, () =>
      console.log(
        `HarvestLink running at http://${host}:${port} (storage: ${app.s3.enabled ? `S3/${app.s3.bucket}` : 'local-ebs'}${demo ? ', local demo accounts enabled' : ''})`
      )
    );
    const shutdown = signal => {
      console.log(`Received ${signal}, shutting down HarvestLink cleanly...`);
      app.close().then(() => process.exit(0));
    };
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
  })().catch(e => {
    console.error(e.message);
    process.exitCode = 1;
  });
}

module.exports = { createApp };
