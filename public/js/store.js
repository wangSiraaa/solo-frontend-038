// 本地留存层：仅追加，不做整表重写。
// 每笔登记写入独立主键（record.id），因此某一次写入失败只会影响它自己，
// 已确认的旧记录永远不会被覆盖。同步状态与“未保存草稿”放在独立表，
// 避免改写登记本体。
const DB_NAME = 'compost-offline-v1';
const DB_VERSION = 1;

let dbPromise = null;

export function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('此浏览器不支持 IndexedDB'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('records')) {
        db.createObjectStore('records', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('synced')) {
        db.createObjectStore('synced', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('pending')) {
        db.createObjectStore('pending', { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('无法打开本地库'));
    req.onblocked = () => reject(new Error('本地库被其他页面占用'));
  });
  return dbPromise;
}

function tx(db, stores, mode) {
  return db.transaction(stores, mode);
}

/** 纯追加：单笔独立事务，只写这一条记录。 */
export async function commitRecord(db, record) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let forcedQuota = null;
    const t = tx(db, 'records', 'readwrite');
    t.oncomplete = () => {
      if (!settled) {
        settled = true;
        resolve();
      }
    };
    t.onerror = () => {
      if (!settled) {
        settled = true;
        reject(forcedQuota || t.error || new Error('写入事务失败'));
      }
    };
    t.onabort = () => {
      if (!settled) {
        settled = true;
        reject(forcedQuota || t.error || new DOMException('事务被中断', 'AbortError'));
      }
    };
    // 演练钩子：注入一次真实形态的 QuotaExceededError，验证“完整写入失败→短登记保底”。
    if (typeof window !== 'undefined' && window.__compostQuotaFailOnce) {
      window.__compostQuotaFailOnce = false;
      forcedQuota = new DOMException('磁盘配额已耗尽', 'QuotaExceededError');
      t.abort();
      return;
    }
    // add（而非 put）：主键唯一，拒绝任何覆盖旧记录的写法。
    t.objectStore('records').add(record);
  });
}

function collectAll(db, storeName) {
  const t = tx(db, storeName, 'readonly');
  const store = t.objectStore(storeName);
  const out = [];
  return new Promise((resolve, reject) => {
    const cur = store.openCursor();
    cur.onsuccess = () => {
      const c = cur.result;
      if (c) {
        out.push(c.value);
        c.continue();
      } else {
        resolve(out);
      }
    };
    cur.onerror = () => reject(cur.error);
  });
}

export async function listRecords(db) {
  const out = await collectAll(db, 'records');
  out.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  return out;
}

export async function getSyncedIds(db) {
  const rows = await collectAll(db, 'synced');
  return new Set(rows.map((r) => r.id));
}

export async function markSynced(db, id, info) {
  return new Promise((resolve, reject) => {
    const t = tx(db, 'synced', 'readwrite');
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
    t.objectStore('synced').put({ id, at: info && info.at ? info.at : Date.now() });
  });
}

/** 记录“未保存”的草稿（尽力而为；配额满时可能写不进去）。 */
export async function addPending(db, entry) {
  return new Promise((resolve, reject) => {
    const t = tx(db, 'pending', 'readwrite');
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
    t.objectStore('pending').put(entry);
  });
}

export async function listPending(db) {
  const out = await collectAll(db, 'pending');
  out.sort((a, b) => (a.at || 0) - (b.at || 0));
  return out;
}

/** 读取真实配额与占用；remain 为剩余字节（无穷表示未知）。 */
export async function readEstimate() {
  let usage = 0;
  let quota = 0;
  let error = null;
  try {
    if (navigator.storage && navigator.storage.estimate) {
      const e = await navigator.storage.estimate();
      usage = e.usage || 0;
      quota = e.quota || 0;
    }
  } catch (err) {
    error = { name: err.name || 'Error', message: err.message || String(err) };
  }
  // 演练钩子：允许注入“所余字节”，稳定复现“所余只够短登记”的条件。
  if (typeof window !== 'undefined' && typeof window.__compostRemainOverride === 'number') {
    return { usage, quota, remain: window.__compostRemainOverride, overridden: true, error };
  }
  return {
    usage,
    quota,
    remain: quota ? Math.max(0, quota - usage) : Infinity,
    overridden: false,
    error,
  };
}

export function byteLength(str) {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(str).length;
  }
  return unescape(encodeURIComponent(str)).length;
}

/** 预估一笔登记将占用的字节（含索引/键开销）。 */
export function recordByteSize(record) {
  return byteLength(JSON.stringify(record)) + 128;
}

export function humanBytes(n) {
  if (!Number.isFinite(n)) return '未知';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MiB`;
}
