import { auth as localAuth, database as localDatabase, storage as localStorageApi, request } from './local-api.js';

const $ = s => document.querySelector(s);
const escape = s =>
  String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let catalogue = [];
const PICKUP_SLOTS = ['Morning (7–10 AM)', 'Midday (10 AM–2 PM)', 'Evening (4–7 PM)'];
const stockBadge = p =>
  p.stock === 0
    ? '<span class="stock-label sold">Sold out</span>'
    : p.stock <= (p.lowStockThreshold ?? 10)
      ? '<span class="stock-label low">Low stock · ' + p.stock + ' kg left</span>'
      : '<span class="stock-label healthy">In stock</span>';

let auth, db, storage, api, A, F, S, user, profile;
let products = [], cart = {}, selected = [], page = 'market', unsub = [], badgeUnsub = null;
let unreadCount = 0;
let queryText = '', category = '', location = '', maxPrice = '', sort = 'low', generation = 0;
let toastTimer;

const message = text => {
  const target = $('#cloud-dialog').open ? $('#dialog-message') : $('#message');
  target.textContent = text;
  target.style.display = 'block';
  clearTimeout(toastTimer);
  if (target.id === 'message') toastTimer = setTimeout(() => (target.style.display = 'none'), 6000);
};

function dialog(html) {
  $('#dialog-body').innerHTML = '<div id="dialog-message" role="alert" hidden></div>' + html;
  $('#dialog-message').hidden = false;
  if (!$('#cloud-dialog').open) $('#cloud-dialog').showModal();
}
$('#close-dialog').onclick = () => $('#cloud-dialog').close();

const money = n => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 }).format(n);

async function run(work, button) {
  if (button) button.disabled = true;
  try {
    return await work();
  } catch (e) {
    message(e.message || 'Unable to complete this request');
    return null;
  } finally {
    if (button) button.disabled = false;
  }
}

const call = (action, payload = {}) => api({ action, payload }).then(r => r.data);

function listen(name, constraints, callback) {
  return F.onSnapshot(
    F.query(F.collection(db, name), ...constraints),
    s => callback(s.docs.map(d => ({ id: d.id, ...d.data() }))),
    e => message(e.message)
  );
}

function nav() {
  const count = Object.values(cart).reduce((a, b) => a + b, 0);
  const items = [
    ['market', '◈', 'Marketplace'],
    ...(profile?.role === 'buyer'
      ? [
          ['orders', '▣', 'My orders'],
          ['basket', '▱', 'Basket (' + count + ')']
        ]
      : []),
    ...(profile?.role === 'farmer'
      ? [
          ['studio', '▧', 'Farmer studio'],
          ['orders', '▣', 'Incoming orders']
        ]
      : []),
    ...(profile?.role === 'admin'
      ? [
          ['admin', '▦', 'Administration'],
          ['prices', '₹', 'Price guidelines'],
          ['orders', '▣', 'All orders'],
          ['cloud', '☁', 'Cloud status']
        ]
      : [])
  ];

  const notifLabel = unreadCount > 0 ? `Notifications <em class="unread-pill">${unreadCount}</em>` : 'Notifications';
  $('#cloud-nav').innerHTML =
    '<p class="nav-label">WORKSPACE</p>' +
    items
      .map(([id, icon, label]) => `<button data-page="${id}" class="${page === id ? 'active' : ''}"><span>${icon}</span>${label}</button>`)
      .join('') +
    (profile
      ? '<p class="nav-label account-label">YOUR ACCOUNT</p>' +
        [
          ['notifications', '♧', notifLabel],
          ['profile', '◎', 'My profile']
        ]
          .map(([id, icon, label]) => `<button data-page="${id}" class="${page === id ? 'active' : ''}"><span>${icon}</span>${label}</button>`)
          .join('')
      : '');

  $('#session').innerHTML = user
    ? `<button id="account-button" class="account-button"><span class="avatar">${escape((profile?.name || 'U').slice(0, 1))}</span><span>${escape(profile?.name || user.email)}<small>${escape(profile?.role || 'New account')}</small></span></button><button id="logout" class="signout">Sign out</button>`
    : '<button id="login" class="primary">Sign in / Register</button>';

  document.querySelectorAll('[data-page]').forEach(b => (b.onclick = () => show(b.dataset.page)));
  $('#page-title').textContent =
    {
      market: 'Marketplace',
      orders: 'Orders',
      basket: 'Your basket',
      studio: 'Farmer studio',
      admin: 'Administration',
      prices: 'Price guidelines',
      cloud: 'Cloud status',
      profile: 'My profile',
      notifications: 'Notifications'
    }[page] || 'Marketplace';

  if (user) {
    $('#logout').onclick = () => run(() => A.signOut(auth));
    $('#account-button').onclick = () => show('profile');
  } else {
    $('#login').onclick = () => login();
  }
}

function show(next) {
  page = next;
  generation++;
  unsub.forEach(f => f());
  unsub = [];
  nav();
  $('#screen').innerHTML = '';
  if (!profile && user) {
    completeProfile();
    return;
  }
  if (profile?.disabled) {
    $('#screen').innerHTML = '<h2>Account suspended</h2><p>Contact your project administrator to restore access.</p>';
    return;
  }
  if (next === 'market') market();
  else if (next === 'basket') basket();
  else if (next === 'orders') orders();
  else if (next === 'studio') studio();
  else if (next === 'admin') admin();
  else if (next === 'prices') priceAdmin();
  else if (next === 'cloud') cloudStatus();
  else if (next === 'profile') profileForm();
  else if (next === 'notifications') notifications();
}

function login(register = false) {
  dialog(
    `<h2>${register ? 'Join your local marketplace' : 'Welcome back'}</h2>` +
      `<form id="auth-form" class="form">` +
      `<label>Email<input type="email" name="email" required autocomplete="email"></label>` +
      `<label>Password<input type="password" name="password" required minlength="8" autocomplete="${register ? 'new-password' : 'current-password'}"></label>` +
      `<button class="primary">${register ? 'Create account' : 'Sign in'}</button>` +
      `</form>` +
      `<p><button id="auth-toggle">${register ? 'Already registered? Sign in' : 'New here? Create an account'}</button></p>` +
      `${register ? '' : '<p class="meta">Signed-in users can change their password anytime from My profile.</p>'}`
  );
  $('#auth-toggle').onclick = () => login(!register);
  $('#auth-form').onsubmit = e => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    run(async () => {
      await (register ? A.createUserWithEmailAndPassword : A.signInWithEmailAndPassword)(auth, f.email, f.password);
      $('#cloud-dialog').close();
    }, e.submitter);
  };
}

function completeProfile() {
  $('#screen').innerHTML =
    '<h2>Complete your account</h2>' +
    '<p>Farmers need administrator approval before listing products.</p>' +
    '<form id="profile-form" class="form">' +
    '<label>Name / farm name<input name="name" required maxlength="120"></label>' +
    '<label>Location<input name="location" required maxlength="120" placeholder="Mysuru, Karnataka"></label>' +
    '<label>Account type<select name="role"><option value="buyer">Buyer</option><option value="farmer">Farmer</option></select></label>' +
    '<button class="primary">Create profile</button>' +
    '</form>';
  $('#profile-form').onsubmit = e => {
    e.preventDefault();
    run(async () => {
      await call('register', Object.fromEntries(new FormData(e.target)));
      await loadProfile();
      show('market');
    }, e.submitter);
  };
}

async function loadProfile() {
  const s = await F.getDoc(F.doc(db, 'users', user.uid));
  profile = s.exists() ? s.data() : null;
}

function profileForm() {
  $('#screen').innerHTML =
    `<h2>My profile</h2>` +
    `<p class="badge">${escape(profile.role)} · ${profile.approved ? 'Approved' : 'Awaiting approval'}</p>` +
    `<form id="profile-form" class="form" style="margin-top:18px">` +
    `<h3>Account details</h3>` +
    `<label>Name<input name="name" value="${escape(profile.name)}" required maxlength="120"></label>` +
    `<label>Location<input name="location" value="${escape(profile.location)}" required maxlength="120"></label>` +
    `<button class="primary">Save profile</button>` +
    `</form>` +
    `<form id="password-form" class="form" style="margin-top:22px">` +
    `<h3>Security · Change password</h3>` +
    `<label>Current password<input type="password" name="currentPassword" required minlength="8" autocomplete="current-password"></label>` +
    `<label>New password<input type="password" name="newPassword" required minlength="8" maxlength="128" autocomplete="new-password"></label>` +
    `<button class="primary">Update password</button>` +
    `</form>`;

  $('#profile-form').onsubmit = e => {
    e.preventDefault();
    run(async () => {
      await call('profile', Object.fromEntries(new FormData(e.target)));
      await loadProfile();
      nav();
      message('Profile saved');
    }, e.submitter);
  };

  $('#password-form').onsubmit = e => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    run(async () => {
      await A.changePassword(f.currentPassword, f.newPassword);
      e.target.reset();
      message('Password updated. Other sessions have been signed out.');
    }, e.submitter);
  };
}

function market() {
  $('#screen').innerHTML =
    `<p class="eyebrow">GROWN LOCALLY. CONNECTED DIRECTLY.</p>` +
    `<h1>Fresh from the farm.</h1>` +
    `<p class="sub">Browse real listings from approved farmers. Prices are per kilogram.</p>` +
    `<div class="toolbar">` +
    `<input id="q" placeholder="Search produce or farmer" aria-label="Search" value="${escape(queryText)}">` +
    `<input id="loc" placeholder="Location" aria-label="Location" value="${escape(location)}">` +
    `<input id="price" type="number" min="0" placeholder="Max ₹ / kg" aria-label="Maximum price" value="${escape(maxPrice)}">` +
    `<select id="cat" aria-label="Category"><option value="">All categories</option>${['Vegetables', 'Fruits', 'Grains'].map(c => `<option>${c}</option>`).join('')}</select>` +
    `<select id="sort" aria-label="Sort"><option value="low">Lowest price</option><option value="high">Highest price</option></select>` +
    `<button id="compare">Compare selected</button>` +
    `</div>` +
    `<p id="result-count"></p>` +
    `<div id="cloud-products" class="cloud-grid"></div>`;
  $('#cat').value = category;
  $('#sort').value = sort;
  for (const [id, set] of [
    ['q', v => (queryText = v)],
    ['loc', v => (location = v)],
    ['price', v => (maxPrice = v)],
    ['cat', v => (category = v)],
    ['sort', v => (sort = v)]
  ]) {
    $('#' + id).oninput = e => {
      set(e.target.value);
      cards();
    };
  }
  $('#compare').onclick = () => {
    const rows = products.filter(p => selected.includes(p.id));
    dialog(
      `<h2>Compare produce</h2>${
        rows.length < 2
          ? '<p>Select two or three listings.</p>'
          : `<div style="overflow:auto"><table><tr><th>Product</th><th>Farmer</th><th>Location</th><th>₹ / kg</th><th>Stock</th></tr>${rows
              .map(
                p =>
                  `<tr><td>${escape(p.name)}</td><td>${escape(p.farmerName)}</td><td>${escape(p.location)}</td><td>${p.price}</td><td>${p.stock} kg</td></tr>`
              )
              .join('')}</table></div>`
      }`
    );
  };
  unsub.push(
    listen('products', [F.where('hidden', '==', false)], list => {
      products = list;
      cards();
    })
  );
}

async function images() {
  const gen = generation;
  await Promise.all(
    [...document.querySelectorAll('[data-image]')].map(async img => {
      try {
        const url = await S.getDownloadURL(S.ref(storage, img.dataset.image));
        if (gen === generation && img.isConnected) img.src = url;
      } catch {
        img.alt = 'Product image unavailable';
      }
    })
  );
}

function cards() {
  const list = products
    .filter(
      p =>
        p.available &&
        (!category || p.category === category) &&
        `${p.name} ${p.catalogueName || ''} ${p.farmerName}`.toLowerCase().includes(queryText.toLowerCase()) &&
        p.location.toLowerCase().includes(location.toLowerCase()) &&
        (!maxPrice || p.price <= +maxPrice)
    )
    .sort((a, b) => (sort === 'low' ? a.price - b.price : b.price - a.price));

  $('#result-count').textContent = `${list.length} harvests available`;
  $('#cloud-products').innerHTML = list.length
    ? list
        .map(
          p =>
            `<article class="card">${
              p.imagePath
                ? `<img class="product-photo" data-image="${escape(p.imagePath)}" alt="${escape(p.name)}">`
                : '<div class="produce" aria-label="Produce">🌱</div>'
            }<div class="card-body"><h3>${escape(p.name)}</h3><p class="catalogue-label">${escape(
              p.catalogueName || 'Unclassified produce'
            )}</p>${stockBadge(p)}<button data-farmer="${p.farmerId}" style="border:0;padding:0">${escape(
              p.farmerName
            )} ↗</button><p class="meta">${escape(p.location)} · ${p.stock} kg available</p><p class="details">${escape(
              p.description
            )}</p><p class="price">${money(p.price)}<small> / kg</small></p><button class="add" data-add="${p.id}" ${
              p.stock > 0 ? '' : 'disabled'
            }>${p.stock > 0 ? 'Add 1 kg to basket' : 'Sold out'}</button><label class="compare"><input type="checkbox" data-compare="${
              p.id
            }" ${selected.includes(p.id) ? 'checked' : ''}> Compare</label><button data-report="${
              p.id
            }" style="border:0;font-size:11px;padding:8px 0">Report listing</button></div></article>`
        )
        .join('')
    : '<p class="cloud-empty">No matching listings yet. Approved farmers can add their first harvest in Farmer studio.</p>';

  images();
  document.querySelectorAll('[data-add]').forEach(
    b =>
      (b.onclick = () => {
        if (!user) return login();
        if (profile?.role !== 'buyer') return message('Sign in with a buyer account to order.');
        const p = products.find(p => p.id === b.dataset.add);
        if ((cart[p.id] || 0) >= p.stock) return message('Available stock limit reached');
        cart[p.id] = (cart[p.id] || 0) + 1;
        nav();
        message('Added to basket');
      })
  );
  document.querySelectorAll('[data-compare]').forEach(
    b =>
      (b.onchange = () => {
        if (b.checked && selected.length === 3) {
          b.checked = false;
          return message('Select up to three listings');
        }
        selected = b.checked ? [...selected, b.dataset.compare] : selected.filter(id => id !== b.dataset.compare);
      })
  );
  document.querySelectorAll('[data-farmer]').forEach(
    b =>
      (b.onclick = () =>
        run(async () => {
          const rows = await F.getDocs(F.query(F.collection(db, 'reviews'), F.where('farmerId', '==', b.dataset.farmer)));
          const farm = products.find(p => p.farmerId === b.dataset.farmer);
          dialog(
            `<h2>${escape(farm.farmerName)}</h2><p>${escape(farm.location)}</p><h3>Buyer reviews</h3>${
              rows.empty
                ? '<p>No completed-order reviews yet.</p>'
                : rows.docs
                    .map(d => {
                      const r = d.data();
                      return `<div class="panel"><strong>${r.rating}/5 · ${escape(r.buyerName)}</strong><p>${escape(r.comment)}</p></div>`;
                    })
                    .join('')
            }`
          );
        }))
  );
  document.querySelectorAll('[data-report]').forEach(
    b =>
      (b.onclick = () => {
        if (!user) return login();
        dialog(
          '<h2>Report listing</h2><form id="report" class="form"><label>Reason<textarea name="reason" required maxlength="1000"></textarea></label><button class="primary">Send report</button></form>'
        );
        $('#report').onsubmit = e => {
          e.preventDefault();
          run(async () => {
            await call('report', { productId: b.dataset.report, reason: new FormData(e.target).get('reason') });
            $('#cloud-dialog').close();
            message('Report sent to the administrator');
          }, e.submitter);
        };
      })
  );
}

function basket() {
  const lines = Object.entries(cart)
    .map(([id, quantity]) => ({ p: products.find(p => p.id === id), id, quantity }))
    .filter(i => i.p);
  const total = lines.reduce((s, i) => s + i.quantity * i.p.price, 0);
  $('#screen').innerHTML =
    `<h2>Your basket</h2>` +
    (lines.length
      ? lines
          .map(
            i =>
              `<div class="row"><strong>${escape(i.p.name)} · ${escape(i.p.farmerName)}</strong><label>kg <input data-quantity="${i.id}" type="number" min="0" max="${i.p.stock}" value="${i.quantity}" style="width:90px"></label><span>${money(i.p.price * i.quantity)}</span></div>`
          )
          .join('') +
        `<h3>Total ${money(total)}</h3>` +
        `<p>Separate orders are sent to each farmer. Payment is arranged at pickup; no online payment is collected.</p>` +
        `<form id="checkout" class="form">` +
        `<label>Pickup date<input name="pickupDate" type="date" required></label>` +
        `<label>Preferred pickup time slot<select name="pickupSlot" required>${PICKUP_SLOTS.map(s => `<option value="${escape(s)}">${escape(s)}</option>`).join('')}</select></label>` +
        `<button class="primary">Confirm order</button>` +
        `</form>`
      : '<p class="cloud-empty">Your basket is empty.</p>');

  document.querySelectorAll('[data-quantity]').forEach(
    el =>
      (el.onchange = () => {
        const n = Number(el.value);
        if (!Number.isInteger(n) || n < 0 || n > +el.max) return message('Enter a quantity within the available stock');
        if (n) cart[el.dataset.quantity] = n;
        else delete cart[el.dataset.quantity];
        show('basket');
      })
  );

  if ($('#checkout')) {
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    const day = [
      tomorrow.getFullYear(),
      String(tomorrow.getMonth() + 1).padStart(2, '0'),
      String(tomorrow.getDate()).padStart(2, '0')
    ].join('-');
    $('#checkout [name=pickupDate]').min = day;
    $('#checkout [name=pickupDate]').value = day;
    const requestId = crypto.randomUUID();
    $('#checkout').onsubmit = e => {
      e.preventDefault();
      const fd = new FormData(e.target);
      run(async () => {
        await call('order', {
          items: lines.map(i => ({ id: i.id, quantity: i.quantity })),
          pickupDate: fd.get('pickupDate'),
          pickupSlot: fd.get('pickupSlot'),
          requestId
        });
        cart = {};
        show('orders');
        message('Order placed. Your farmer will confirm it.');
      }, e.submitter);
    };
  }
}

function orders() {
  if (!profile) return;
  $('#screen').innerHTML =
    '<h2>Orders</h2><p class="sub">Real-time status updates powered by Server-Sent Events.</p><div id="order-list">Loading orders…</div>';
  const constraints = profile.role === 'admin' ? [] : [F.where(profile.role === 'farmer' ? 'farmerId' : 'buyerId', '==', user.uid)];
  unsub.push(
    listen('orders', constraints, rows => {
      $('#order-list').innerHTML = rows.length
        ? rows
            .sort((a, b) => (b.createdAt?.seconds || 0) - (a.createdAt?.seconds || 0))
            .map(o => {
              const next =
                profile.role === 'farmer'
                  ? { Pending: ['Accepted', 'Rejected'], Accepted: ['Ready for pickup'], 'Ready for pickup': ['Completed'] }[o.status] || []
                  : profile.role === 'buyer' && o.status === 'Pending'
                    ? ['Cancelled']
                    : [];
              return `<article class="panel"><div class="row"><strong>Order ${o.id.slice(-6)} · ${escape(
                o.buyerName
              )}</strong><span class="badge status-${o.status.toLowerCase().replaceAll(' ', '-')}">${escape(
                o.status
              )}</span></div><p>${o.items.map(i => `${escape(i.name)} × ${i.quantity} kg`).join(' · ')}</p><p>Pickup ${escape(
                o.pickupDate
              )}${o.pickupSlot ? ' · ' + escape(o.pickupSlot) : ''} · <strong>${money(o.total)}</strong></p><div class="cancellation-note">${
                o.cancellationReason ? '<strong>Cancellation reason</strong><p>' + escape(o.cancellationReason) + '</p>' : ''
              }${
                o.rejectionReason ? '<strong>Farmer rejection note</strong><p>' + escape(o.rejectionReason) + '</p>' : ''
              }</div><div class="toolbar">${next
                .map(s => `<button data-order="${o.id}" data-status="${s}">${s === 'Cancelled' ? 'Cancel order' : s}</button>`)
                .join('')}${
                profile.role === 'buyer' && o.status === 'Completed' ? `<button data-review="${o.id}">Write review</button>` : ''
              }</div></article>`;
            })
            .join('')
        : '<p class="cloud-empty">No orders yet.</p>';

      document.querySelectorAll('[data-order]').forEach(
        b =>
          (b.onclick = () => {
            if (b.dataset.status === 'Cancelled') cancelOrder(b.dataset.order);
            else if (b.dataset.status === 'Rejected') rejectOrder(b.dataset.order);
            else run(() => call('orderStatus', { id: b.dataset.order, status: b.dataset.status }), b);
          })
      );
      document.querySelectorAll('[data-review]').forEach(
        b =>
          (b.onclick = () => {
            dialog(
              '<h2>Review your farmer</h2><form id="review" class="form"><label>Rating<select name="rating"><option>5</option><option>4</option><option>3</option><option>2</option><option>1</option></select></label><label>Your experience<textarea name="comment" required maxlength="1000"></textarea></label><button class="primary">Publish review</button></form>'
            );
            $('#review').onsubmit = e => {
              e.preventDefault();
              const f = Object.fromEntries(new FormData(e.target));
              run(async () => {
                await call('review', { orderId: b.dataset.review, rating: +f.rating, comment: f.comment });
                $('#cloud-dialog').close();
                message('Review published');
              }, e.submitter);
            };
          })
      );
    })
  );
}

function studio() {
  if (profile?.role !== 'farmer') return;
  $('#screen').innerHTML = `<div class="section-head"><div><h2>Farmer studio</h2><p>${
    profile.approved ? 'Manage your harvest and availability.' : 'Your account is awaiting administrator approval.'
  }</p></div>${
    profile.approved ? '<button id="new-product" class="primary">+ Add harvest</button>' : ''
  }</div><div id="analytics" class="stats"></div><div id="stock-alerts" aria-live="polite"></div><div id="own-products"></div>`;
  if ($('#new-product')) $('#new-product').onclick = () => editProduct();

  unsub.push(
    listen('products', [F.where('farmerId', '==', user.uid)], list => {
      const low = list.filter(p => p.stock <= (p.lowStockThreshold ?? 10));
      $('#stock-alerts').innerHTML = low.length
        ? '<div class="stock-summary"><strong>Inventory needs attention · ' +
          low.length +
          ' ' +
          (low.length === 1 ? 'listing' : 'listings') +
          '</strong><p>' +
          low.filter(p => p.stock === 0).length +
          ' sold out · ' +
          low.filter(p => p.stock > 0).length +
          ' running low. Edit a listing to restock.</p></div>'
        : '<div class="stock-summary healthy">Stock levels look good. Alerts appear at your chosen threshold.</div>';

      $('#own-products').innerHTML = list.length
        ? list
            .map(
              p =>
                `<div class="panel row"><span><strong>${escape(p.name)}</strong> ${stockBadge(p)}<br><small>${escape(
                  p.catalogueName || 'Select a catalogue item when editing'
                )}</small><br>${money(p.price)}/kg · ${p.stock} kg · ${p.available ? 'Available' : 'Unavailable'}${
                  p.hidden ? ' · Hidden by admin' : ''
                }</span><button data-edit="${p.id}">Edit</button></div>`
            )
            .join('')
        : '<p class="cloud-empty">Add your first agricultural product.</p>';
      document.querySelectorAll('[data-edit]').forEach(b => (b.onclick = () => editProduct(list.find(p => p.id === b.dataset.edit))));
    })
  );

  unsub.push(
    listen('orders', [F.where('farmerId', '==', user.uid)], rows => {
      const completed = rows.filter(o => o.status === 'Completed');
      const sold = {};
      completed.forEach(o => o.items.forEach(i => (sold[i.name] = (sold[i.name] || 0) + i.quantity)));
      const top = Object.entries(sold).sort((a, b) => b[1] - a[1])[0];
      $('#analytics').innerHTML = `<div class="panel">Completed sales value<strong>${money(
        completed.reduce((s, o) => s + o.total, 0)
      )}</strong><small>Recorded order value, not verified payments</small></div><div class="panel">Orders<strong>${
        rows.length
      }</strong></div><div class="panel">Most sold<strong style="font-size:20px">${escape(
        top ? `${top[0]} (${top[1]} kg)` : 'No sales yet'
      )}</strong></div>`;
    })
  );
}

async function editProduct(p = {}) {
  let guidelines;
  try {
    guidelines = (await request('records?collection=priceRules')).records;
  } catch (e) {
    message(e.message);
    return;
  }
  dialog(
    `<h2>${p.id ? 'Edit harvest' : 'Add harvest'}</h2><form id="product-form" class="form"><label>Standard catalogue item<select name="catalogueId" required ${
      p.catalogueId ? 'disabled' : ''
    }><option value="">Select produce</option>${catalogue
      .map(i => `<option value="${i.id}" ${p.catalogueId === i.id ? 'selected' : ''}>${escape(i.name)} · ${i.category}</option>`)
      .join('')}</select></label><label>Listing title<input name="name" required maxlength="120" value="${escape(
      p.name
    )}"></label><label>Description<textarea name="description" required maxlength="1500">${escape(
      p.description
    )}</textarea></label><p class="meta" id="catalogue-category">Category is set automatically from your selected item.</p><p id="price-hint" class="price-hint">Admin-set reference prices. Enter your produce name to check its limit.</p><label>Price per kg (₹)<input name="price" type="number" min="1" max="100000" step="1" required value="${
      p.price || ''
    }"></label><label>Available kg<input name="stock" type="number" min="0" max="1000000" step="1" required value="${
      p.stock ?? ''
    }"></label><label>Low-stock alert threshold (kg)<input name="lowStockThreshold" type="number" min="1" max="1000000" step="1" required value="${
      p.lowStockThreshold ?? 10
    }"></label><label>Pickup location<input name="location" required maxlength="120" value="${escape(
      p.location || profile.location
    )}"></label><label>Product image (JPEG, PNG, WebP; under 5 MB)<input name="image" type="file" accept="image/jpeg,image/png,image/webp"></label><label><span><input name="available" type="checkbox" ${
      p.available !== false ? 'checked' : ''
    }> Available for orders</span></label><button class="primary">Save harvest</button></form>`
  );

  const priceForm = $('#product-form');
  const updateHint = () => {
    const item = catalogue.find(i => i.id === priceForm.elements.catalogueId.value);
    $('#catalogue-category').textContent = item
      ? 'Category: ' + item.category + ' · All quantities are in kg.'
      : 'Choose a standard item to set its category.';
    const name = priceForm.elements.name.value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
    const matching = guidelines.filter(
      r =>
        r.active &&
        ((r.catalogueId && r.catalogueId === priceForm.elements.catalogueId.value) ||
          r.id === p.priceRuleId ||
          [r.name, ...r.aliases].some(n =>
            (' ' + name + ' ').includes(' ' + n.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim() + ' ')
          ))
    );
    const cap = matching.length ? Math.min(...matching.map(r => r.maxPrice)) : null;
    const input = priceForm.elements.price;
    const over = cap !== null && +input.value > cap;
    input.setCustomValidity(over ? 'Price exceeds the admin limit of ₹' + cap + '/kg. Please reduce it.' : '');
    $('#price-hint').classList.toggle('over-limit', over);
    $('#price-hint').textContent =
      cap === null
        ? 'No admin price limit matches this item yet.'
        : (over ? 'Your price is too high. ' : '') + 'Maximum allowed: ₹' + cap + '/kg · Admin-set guideline';
  };
  ['name', 'price', 'catalogueId'].forEach(n => priceForm.elements[n].addEventListener('input', updateHint));
  updateHint();

  $('#product-form').onsubmit = e => {
    e.preventDefault();
    const f = new FormData(e.target);
    run(async () => {
      let imagePath = p.imagePath || '';
      const file = f.get('image');
      if (file?.size) {
        if (file.size >= 5 * 1024 * 1024 || !['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
          throw Error('Select JPEG, PNG or WebP under 5 MB');
        }
        imagePath = `products/${user.uid}/${crypto.randomUUID()}`;
        const upload = await S.uploadBytes(S.ref(storage, imagePath), file, { contentType: file.type });
        imagePath = upload.path;
      }
      await call('saveProduct', {
        id: p.id || null,
        name: f.get('name'),
        description: f.get('description'),
        catalogueId: p.catalogueId || f.get('catalogueId'),
        category: catalogue.find(i => i.id === (p.catalogueId || f.get('catalogueId')))?.category,
        lowStockThreshold: +f.get('lowStockThreshold'),
        price: +f.get('price'),
        stock: +f.get('stock'),
        location: f.get('location'),
        available: f.has('available'),
        priceRuleId: p.priceRuleId || '',
        imagePath
      });
      $('#cloud-dialog').close();
      message('Harvest saved');
    }, e.submitter);
  };
}

function notifications() {
  $('#screen').innerHTML = '<h2>Notifications</h2><div id="notifications"></div>';
  unsub.push(
    listen('notifications', [F.where('userId', '==', user.uid)], rows => {
      $('#notifications').innerHTML = rows.length
        ? rows
            .sort((a, b) => (b.createdAt?.seconds || 0) - (a.createdAt?.seconds || 0))
            .map(
              n =>
                `<div class="panel row"><span>${escape(n.message)}${
                  n.orderId ? ' · Order ' + escape(n.orderId.slice(-6)) : ''
                }</span>${n.read ? '<small>Read</small>' : `<button data-read="${n.id}">Mark read</button>`}</div>`
            )
            .join('')
        : '<p class="cloud-empty">You’re all caught up.</p>';
      document.querySelectorAll('[data-read]').forEach(b => (b.onclick = () => run(() => call('markRead', { id: b.dataset.read }), b)));
    })
  );
}

function admin() {
  if (profile?.role !== 'admin') return;
  $('#screen').innerHTML =
    '<h2>Marketplace administration</h2><div id="admin-stats" class="stats"></div><h3>Accounts and farmer approvals</h3><div id="users"></div><h3>Listing moderation</h3><div id="moderation"></div><h3>Reported listings</h3><div id="reports"></div>';
  const totals = {};
  const stats = () =>
    ($('#admin-stats').innerHTML = Object.entries(totals)
      .map(([label, n]) => `<div class="panel">${label}<strong>${n}</strong></div>`)
      .join(''));

  unsub.push(
    listen('users', [], rows => {
      totals.Farmers = rows.filter(u => u.role === 'farmer').length;
      totals.Buyers = rows.filter(u => u.role === 'buyer').length;
      stats();
      $('#users').innerHTML = rows
        .map(
          u =>
            `<div class="row"><span>${escape(u.name)} · ${escape(u.role)} · ${
              u.disabled ? 'Suspended' : u.approved ? 'Approved' : 'Pending approval'
            }</span>${
              u.role === 'admin'
                ? ''
                : `<span>${!u.approved ? `<button data-approve="${u.id}">Approve farmer</button>` : ''} <button data-suspend="${
                    u.id
                  }">${u.disabled ? 'Restore' : 'Suspend'}</button></span>`
            }</div>`
        )
        .join('');
      document.querySelectorAll('[data-approve]').forEach(
        b =>
          (b.onclick = () =>
            run(() => call('manageUser', { id: b.dataset.approve, approved: true, disabled: rows.find(u => u.id === b.dataset.approve).disabled }), b))
      );
      document.querySelectorAll('[data-suspend]').forEach(
        b =>
          (b.onclick = () => {
            const u = rows.find(u => u.id === b.dataset.suspend);
            run(() => call('manageUser', { id: u.id, approved: u.approved, disabled: !u.disabled }), b);
          })
      );
    })
  );

  unsub.push(
    listen('products', [], rows => {
      totals.Products = rows.length;
      totals['Active listings'] = rows.filter(p => p.available && !p.hidden && p.stock > 0).length;
      stats();
      $('#moderation').innerHTML = rows
        .map(
          p =>
            `<div class="row"><span>${escape(p.name)} · ${escape(p.farmerName)}<br><small>${p.id}</small></span><button data-moderate="${p.id}">${
              p.hidden ? 'Restore' : 'Hide'
            }</button></div>`
        )
        .join('');
      document.querySelectorAll('[data-moderate]').forEach(
        b =>
          (b.onclick = () =>
            run(() => call('moderate', { id: b.dataset.moderate, hidden: !rows.find(p => p.id === b.dataset.moderate).hidden }), b))
      );
    })
  );

  unsub.push(
    listen('orders', [], rows => {
      totals.Orders = rows.length;
      stats();
    })
  );

  unsub.push(
    listen('reports', [], rows => {
      $('#reports').innerHTML = rows.length
        ? rows
            .map(
              r =>
                `<div class="panel row"><span><strong>Product ${escape(r.productId)}</strong><br>${escape(r.reason)} · ${escape(
                  r.status
                )}</span>${r.status === 'Open' ? `<button data-resolve="${r.id}">Resolve report</button>` : ''}</div>`
            )
            .join('')
        : '<p>No reports.</p>';
      document.querySelectorAll('[data-resolve]').forEach(b => (b.onclick = () => run(() => call('resolveReport', { id: b.dataset.resolve }), b)));
    })
  );
}

async function cloudStatus() {
  if (profile?.role !== 'admin') return;
  $('#screen').innerHTML =
    '<div class="section-head"><div><p class="eyebrow">AWS INFRASTRUCTURE TELEMETRY</p><h2>Cloud status</h2><p class="sub">Live compute, storage, real-time streaming, and security posture.</p></div><button id="refresh-cloud" class="primary">Refresh metrics</button></div><div id="cloud-metrics">Loading live metrics…</div>';
  const load = async () => {
    const data = await request('cloud-status');
    const mins = Math.floor(data.compute.uptimeSeconds / 60);
    const secs = data.compute.uptimeSeconds % 60;
    $('#cloud-metrics').innerHTML =
      `<div class="stats">` +
      `<div class="panel">Storage backend<strong style="font-size:20px">${escape(data.storage.mode)}</strong><small>${escape(
        data.storage.bucket ? `Bucket: ${data.storage.bucket} (${data.storage.region})` : 'EBS local uploads directory'
      )}</small></div>` +
      `<div class="panel">Database engine<strong style="font-size:20px">${escape(data.storage.databaseEngine)}</strong><small>${data.storage.databaseSizeKB} KB on disk</small></div>` +
      `<div class="panel">Server uptime<strong style="font-size:20px">${mins}m ${secs}s</strong><small>Memory: ${data.compute.rssMB} MB RSS (${data.compute.heapUsedMB} MB heap)</small></div>` +
      `<div class="panel">Live SSE streams<strong style="font-size:20px">${data.realtime.activeClients}</strong><small>${escape(data.realtime.protocol)}</small></div>` +
      `</div>` +
      `<div class="panel"><h3>Compute & Virtualization (EC2 / Linux)</h3><p><strong>Host:</strong> ${escape(data.compute.hostname)} · <strong>OS:</strong> ${escape(
        data.compute.platform
      )} · <strong>Runtime:</strong> Node ${escape(data.compute.nodeVersion)} · <strong>vCPUs:</strong> ${data.compute.cpuCores}</p></div>` +
      `<div class="panel"><h3>Cloud Security Posture</h3><p><strong>Mode:</strong> ${escape(data.security.environment)} · <strong>HTTPS Secure Cookies:</strong> ${
        data.security.httpsCookies ? 'Enabled' : 'Local HTTP mode'
      } · <strong>Proxy-Aware Rate Limiting:</strong> ${
        data.security.proxyAwareRateLimit ? 'Enabled' : 'Direct IP'
      }</p><p><strong>Password Hashing:</strong> ${escape(data.security.passwordHashing)} · <strong>CSRF Defense:</strong> ${escape(
        data.security.csrfProtection
      )}</p></div>`;
  };
  $('#refresh-cloud').onclick = () => run(load, $('#refresh-cloud'));
  await run(load);
}

function cancelOrder(id) {
  dialog(
    '<p class="eyebrow">ORDER CANCELLATION</p><h2>What changed?</h2><p class="sub">Tell the farmer why you need to cancel. Your order stays active until you confirm.</p><form id="cancel-form" class="form"><label>Reason for cancellation<select name="reason" required><option value="">Choose a reason</option><option>Ordered by mistake</option><option>Pickup plans changed</option><option>Found a better price</option><option>No longer needed</option><option>Other</option></select></label><label>Additional details<textarea name="details" maxlength="400" placeholder="Anything else the farmer should know?"></textarea></label><div class="dialog-actions"><button type="button" id="keep-order">Keep my order</button><button class="danger" type="submit">Confirm cancellation</button></div></form>'
  );
  const form = $('#cancel-form');
  form.elements.reason.onchange = () => {
    form.elements.details.required = form.elements.reason.value === 'Other';
  };
  $('#keep-order').onclick = () => $('#cloud-dialog').close();
  form.onsubmit = e => {
    e.preventDefault();
    const reason = form.elements.reason.value;
    const details = form.elements.details.value.trim();
    if (reason === 'Other' && !details) {
      message('Please describe your reason.');
      return;
    }
    run(async () => {
      await call('orderStatus', { id, status: 'Cancelled', reason: reason + (details ? ': ' + details : '') });
      $('#cloud-dialog').close();
      message('Order cancelled. The farmer can see your reason.');
    }, e.submitter);
  };
}

function rejectOrder(id) {
  dialog(
    '<p class="eyebrow">FARMER RESPONSE</p><h2>Reject order</h2><p class="sub">Stock will be restored automatically. Share a brief reason with the buyer.</p><form id="reject-form" class="form"><label>Reason for rejection<select name="reason" required><option value="">Choose a reason</option><option>Harvest delayed due to weather</option><option>Quality check failed for this batch</option><option>Pickup slot unavailable</option><option>Other</option></select></label><label>Additional note (optional)<textarea name="details" maxlength="400" placeholder="Suggest an alternate day or quantity if helpful"></textarea></label><div class="dialog-actions"><button type="button" id="keep-pending">Keep pending</button><button class="danger" type="submit">Reject order</button></div></form>'
  );
  const form = $('#reject-form');
  $('#keep-pending').onclick = () => $('#cloud-dialog').close();
  form.onsubmit = e => {
    e.preventDefault();
    const reason = form.elements.reason.value;
    const details = form.elements.details.value.trim();
    run(async () => {
      await call('orderStatus', { id, status: 'Rejected', reason: reason + (details ? ': ' + details : '') });
      $('#cloud-dialog').close();
      message('Order rejected and stock restored.');
    }, e.submitter);
  };
}

function priceAdmin() {
  if (profile?.role !== 'admin') return;
  $('#screen').innerHTML =
    '<div class="section-head"><div><p class="eyebrow">FAIR PRICING</p><h2>Price guidelines</h2><p class="sub">Set a maximum price per kilogram for each item.</p></div><button id="add-rule" class="primary">+ Add price limit</button></div><div class="info-card">These limits are set by you, not fetched from a live market feed. Matching listings cannot be saved or ordered above the limit. Existing orders keep their original prices.</div><div id="price-rules"></div>';
  $('#add-rule').onclick = () => editRule();
  unsub.push(
    listen('priceRules', [], rows => {
      $('#price-rules').innerHTML = rows.length
        ? rows
            .map(
              r =>
                `<article class="panel row"><span><strong>${escape(r.name)}</strong><small class="rule-aliases">Also matches: ${escape(
                  r.aliases.join(', ') || 'item name only'
                )}</small></span><span class="price">${money(r.maxPrice)}<small> / kg maximum</small></span><span class="badge">${
                  r.active ? 'Active' : 'Paused'
                }</span><button data-rule="${r.id}">Edit limit</button></article>`
            )
            .join('')
        : '<div class="cloud-empty"><h3>No price limits yet</h3><p>Add an item such as Tomato and its maximum allowed price.</p></div>';
      document.querySelectorAll('[data-rule]').forEach(b => (b.onclick = () => editRule(rows.find(r => r.id === b.dataset.rule))));
    })
  );
}

function editRule(r = {}) {
  dialog(
    `<h2>${r.id ? 'Edit price limit' : 'Add price limit'}</h2><form id="rule-form" class="form"><label>Standard catalogue item<select name="catalogueId" required><option value="">Select produce</option>${catalogue
      .map(i => `<option value="${i.id}" ${r.catalogueId === i.id ? 'selected' : ''}>${escape(i.name)} · ${i.category}</option>`)
      .join('')}</select></label><label>Other names (comma-separated)<input name="aliases" placeholder="Tomatoes, vine-ripened tomatoes" value="${escape(
      (r.aliases || []).join(', ')
    )}"></label><label>Maximum price per kg (₹)<input name="maxPrice" type="number" min="1" max="100000" step="1" required value="${
      r.maxPrice || ''
    }"></label><label><span><input name="active" type="checkbox" ${
      r.active !== false ? 'checked' : ''
    }> Enforce this price limit</span></label><p class="meta">Limits apply to every listing for the selected catalogue item, regardless of its listing title. Aliases also cover older unclassified listings.</p><button class="primary">Save price limit</button></form>`
  );
  $('#rule-form').onsubmit = e => {
    e.preventDefault();
    const f = new FormData(e.target);
    run(async () => {
      await call('savePriceRule', {
        id: r.id,
        catalogueId: f.get('catalogueId'),
        maxPrice: +f.get('maxPrice'),
        aliases: f
          .get('aliases')
          .split(',')
          .map(s => s.trim())
          .filter(Boolean),
        active: f.has('active')
      });
      $('#cloud-dialog').close();
      message('Price guideline saved.');
    }, e.submitter);
  };
}

async function start() {
  try {
    A = localAuth;
    F = localDatabase;
    S = localStorageApi;
    auth = {};
    db = {};
    storage = {};
    api = async ({ action, payload }) => ({ data: await request('action', { action, payload }) });

    const catalogueResponse = await fetch('/catalogue.json');
    if (!catalogueResponse.ok) throw Error('Could not load the product catalogue');
    catalogue = await catalogueResponse.json();

    const status = await request('session');
    const storageLabel = status.storageMode === 's3' ? 'Amazon S3 storage' : 'EC2 local storage';
    $('#connection').textContent = status.demo ? `Demo workspace · ${storageLabel}` : `Live cloud · ${storageLabel}`;
    if (status.demo) {
      const demoBox = $('#demo-details');
      demoBox.hidden = false;
      const hint = document.createElement('div');
      hint.className = 'demo-help';
      hint.textContent = 'Try buyer@harvestlink.test, farmer@harvestlink.test or admin@harvestlink.test · Password: HarvestDemo123!';
      demoBox.append(hint);
    }

    A.onAuthStateChanged(auth, async current => {
      unsub.forEach(f => f());
      unsub = [];
      if (badgeUnsub) {
        badgeUnsub();
        badgeUnsub = null;
      }
      unreadCount = 0;
      user = current;
      profile = null;
      cart = {};
      selected = [];
      await run(async () => {
        if (user) {
          await loadProfile();
          if (profile && !profile.disabled) {
            badgeUnsub = listen('notifications', [F.where('userId', '==', user.uid)], rows => {
              const nextUnread = rows.filter(n => !n.read).length;
              if (nextUnread !== unreadCount) {
                unreadCount = nextUnread;
                nav();
              }
            });
          }
        }
        show('market');
      });
    });
  } catch (e) {
    $('#connection').textContent = 'Server connection unavailable';
    message(e.message);
    $('#screen').innerHTML =
      '<h2>Start your marketplace server</h2><p>Run <code>npm run demo</code> in the project folder, then open <a href="http://127.0.0.1:3000">http://127.0.0.1:3000</a>.</p>';
  }
}

start();
