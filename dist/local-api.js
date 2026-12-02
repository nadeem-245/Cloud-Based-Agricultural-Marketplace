// Same-origin adapter with Server-Sent Events (SSE) live updates and visibility-aware fallback.
export async function request(path, body) {
  const response = await fetch('/api/' + path, {
    method: body === undefined ? 'GET' : 'POST',
    credentials: 'same-origin',
    headers: body === undefined ? {} : { 'Content-Type': 'application/json', 'X-HarvestLink': '1' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const result = await response.json();
  if (!response.ok) throw Error(result.error || 'Request failed');
  return result;
}

const listeners = new Set();
async function changed() {
  const result = await request('session');
  for (const fn of listeners) await fn(result.user);
}

export const auth = {
  onAuthStateChanged(_, fn) {
    listeners.add(fn);
    changed().catch(e => {
      const msg = document.querySelector('#message');
      if (msg) msg.textContent = e.message;
    });
    return () => listeners.delete(fn);
  },
  async createUserWithEmailAndPassword(_, email, password) {
    const r = await request('signup', { email, password });
    await changed();
    return r;
  },
  async signInWithEmailAndPassword(_, email, password) {
    const r = await request('login', { email, password });
    await changed();
    return r;
  },
  async changePassword(currentPassword, newPassword) {
    return request('change-password', { currentPassword, newPassword });
  },
  async signOut() {
    await request('logout', {});
    await changed();
  }
};

// Shared SSE connection for instant collection refresh without 4-second polling overhead
const collectionWatchers = new Map();
let eventSource = null;

function ensureEventStream() {
  if (eventSource || typeof EventSource === 'undefined') return;
  eventSource = new EventSource('/api/events');
  eventSource.addEventListener('update', ev => {
    try {
      const { collections } = JSON.parse(ev.data || '{}');
      if (!Array.isArray(collections)) return;
      for (const name of collections) {
        const watchers = collectionWatchers.get(name);
        if (watchers) watchers.forEach(fn => fn());
      }
    } catch {
      // Ignore malformed event payloads
    }
  });
  eventSource.onerror = () => {
    // Browser EventSource automatically reconnects; fallback timer handles offline periods
  };
}

const snap = r => ({ id: r.id, data: () => r, exists: () => true });

async function fetchQuery(q) {
  const { records } = await request('records?collection=' + encodeURIComponent(q.name));
  return records.filter(r => (q.filters || []).every(f => r[f.field] === f.value)).map(snap);
}

export const database = {
  collection: (_, name) => ({ name }),
  where: (field, op, value) => ({ field, value }),
  query: (collection, ...filters) => ({ ...collection, filters }),
  doc: (_, name, id) => ({ name, id }),
  async getDoc(q) {
    const rows = await fetchQuery(q);
    return rows.find(r => r.id === q.id) || { exists: () => false };
  },
  async getDocs(q) {
    const docs = await fetchQuery(q);
    return { docs, empty: !docs.length };
  },
  onSnapshot(q, callback, error) {
    let cancelled = false;
    let timer;
    let last;
    ensureEventStream();

    async function sync() {
      if (cancelled) return;
      try {
        const docs = await fetchQuery(q);
        const value = JSON.stringify(docs.map(d => d.data()));
        if (!cancelled && value !== last) {
          last = value;
          callback({ docs });
        }
      } catch (e) {
        if (!cancelled) error(e);
      }
    }

    const scheduleFallback = () => {
      clearTimeout(timer);
      if (cancelled) return;
      timer = setTimeout(async () => {
        if (!document.hidden) await sync();
        scheduleFallback();
      }, 30000);
    };

    const onVisibility = () => {
      if (!document.hidden) sync();
    };
    document.addEventListener('visibilitychange', onVisibility);

    if (!collectionWatchers.has(q.name)) collectionWatchers.set(q.name, new Set());
    collectionWatchers.get(q.name).add(sync);

    sync();
    scheduleFallback();

    return () => {
      cancelled = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
      collectionWatchers.get(q.name)?.delete(sync);
    };
  }
};

export const storage = {
  ref: (_, path) => ({ path }),
  async getDownloadURL(ref) {
    return '/uploads/' + ref.path.split('/').map(encodeURIComponent).join('/');
  },
  async uploadBytes(ref, file) {
    const base64 = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result.split(',')[1]);
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
    const result = await request('upload', { base64 });
    return { path: result.path };
  }
};
