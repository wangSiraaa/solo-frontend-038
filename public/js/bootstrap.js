// 首访入口：仅读取堆区目录并渲染。
// 详情（桌签/批次/物料表单）与本地登记模块均为惰性载入：
//  - 首访没有任何本地数据时，不载入详情或整理资源；
//  - 仅当检测到本地已留存记录（重开场景）或用户主动操作时才载入。
const DIRECTORY_CACHE_KEY = 'compost-directory-v1';
const DB_NAME = 'compost-offline-v1';

const el = (id) => document.getElementById(id);

const state = {
  directory: null,
  recordsModule: null,
  detailModule: null,
};

function setConn(online) {
  const node = el('conn-status');
  if (!node) return;
  node.dataset.state = online ? 'online' : 'offline';
  node.textContent = online ? '连接：在线' : '连接：离线（仅本地登记）';
}

async function loadDirectory() {
  try {
    const res = await fetch('/api/directory', { cache: 'no-store' });
    if (!res.ok) throw new Error('目录请求失败 ' + res.status);
    const data = await res.json();
    // 仅在目录变化时写缓存，反复重开不会累积留存。
    try {
      const prev = localStorage.getItem(DIRECTORY_CACHE_KEY);
      const next = JSON.stringify(data);
      if (prev !== next) localStorage.setItem(DIRECTORY_CACHE_KEY, next);
    } catch (_) {}
    setConn(true);
    return data;
  } catch (err) {
    try {
      const cached = localStorage.getItem(DIRECTORY_CACHE_KEY);
      if (cached) {
        setConn(false);
        return JSON.parse(cached);
      }
    } catch (_) {}
    setConn(false);
    throw err;
  }
}

function renderDirectory(dir) {
  el('zone-count').textContent = String(dir.zones.length);
  el('tag-count').textContent = String(dir.totalTags);
  el('directory-source').textContent = '目录数据（只读）';
  const list = el('zone-list');
  list.innerHTML = '';
  for (const zone of dir.zones) {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'zone-card';
    card.dataset.zoneId = zone.id;
    card.innerHTML =
      `<span class="zone-id">${zone.id}</span>` +
      `<span class="zone-name">${zone.name}</span>` +
      `<span class="zone-tags">${zone.tagCount} 张桌签</span>`;
    card.addEventListener('click', () => openZone(zone.id));
    list.appendChild(card);
  }
}

async function openZone(zoneId) {
  if (!state.detailModule) {
    el('directory-source').textContent = '正在载入该堆区详情…';
    // 惰性载入：首访不会请求该资源，也不会请求 /api/zones/*。
    state.detailModule = await import('./details.js');
  }
  await state.detailModule.openZoneDetail(zoneId);
}

/** 惰性载入本地登记模块（含存储层）；仅首次调用触发网络请求。 */
async function loadRecords() {
  if (!state.recordsModule) {
    state.recordsModule = await import('./records.js');
  }
  await state.recordsModule.ensureReady();
  return state.recordsModule;
}

/**
 * 是否已有本地留存（用于重开查回），但不创建新库。
 * 使用 indexedDB.databases() 只做枚举；若不可用则视为无数据，
 * 以免首访因打开数据库而新建存储。
 */
async function hasPersistedData() {
  try {
    if (!indexedDB || !indexedDB.databases) return false;
    const dbs = await indexedDB.databases();
    if (!dbs.some((d) => d.name === DB_NAME)) return false;
    const db = await new Promise((resolve) => {
      const r = indexedDB.open(DB_NAME);
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => resolve(null);
      r.onblocked = () => resolve(null);
    });
    if (!db) return false;
    if (!db.objectStoreNames.contains('records')) {
      db.close();
      return false;
    }
    const n = await new Promise((resolve) => {
      const t = db.transaction('records', 'readonly');
      const c = t.objectStore('records').count();
      c.onsuccess = () => resolve(c.result || 0);
      c.onerror = () => resolve(0);
    });
    db.close();
    return n > 0;
  } catch (_) {
    return false;
  }
}

// 页面拿到的可执行代码字节数：按脚本资源的解码体积累计。
function updateCodeBytes() {
  let total = 0;
  try {
    for (const e of performance.getEntriesByType('resource')) {
      if (!e.name || !e.name.endsWith('.js')) continue;
      total += e.decodedBodySize || e.transferSize || 0;
    }
  } catch (_) {}
  const node = el('code-bytes');
  if (node) node.textContent = String(total);
  return total;
}

/** 首访也给出真实配额/占用读数（直接调用浏览器 API，不载入详情资源）。 */
async function renderStorageReadout() {
  const box = el('storage-readout');
  if (!box) return;
  const fmt = (n) => {
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MiB`;
  };
  let usage = 0;
  let quota = 0;
  let errText = '';
  try {
    if (navigator.storage && navigator.storage.estimate) {
      const e = await navigator.storage.estimate();
      usage = e.usage || 0;
      quota = e.quota || 0;
    }
  } catch (err) {
    errText = `真实配额读数错误：${err.name}: ${err.message}`;
  }
  box.textContent = [
    `已用 ${fmt(usage)}`,
    `配额 ${quota ? fmt(quota) : '未知'}`,
    `剩余 ${quota ? fmt(Math.max(0, quota - usage)) : '未知'}`,
  ].join('　·　');
  const errNode = el('quota-error');
  if (errNode) {
    errNode.hidden = !errText;
    errNode.textContent = errText;
  }
}

window.addEventListener('online', () => setConn(true));
window.addEventListener('offline', () => setConn(false));

(async function init() {
  setConn(navigator.onLine);
  try {
    state.directory = await loadDirectory();
    renderDirectory(state.directory);
  } catch (err) {
    el('directory-source').textContent = '目录不可用：' + err.message;
  }

  document.getElementById('back-btn')?.addEventListener('click', () => {
    el('zone-panel').hidden = true;
    el('directory-panel').hidden = false;
  });

  // 联网交接 / 读数按钮在首次点击时才载入登记模块。
  el('handoff-btn')?.addEventListener('click', async () => {
    try {
      const m = await loadRecords();
      await m.handoff();
    } catch (err) {
      el('handoff-result').textContent = '无法载入交接模块：' + err.message;
    }
  });
  el('refresh-storage')?.addEventListener('click', async () => {
    try {
      const m = await loadRecords();
      await m.refreshStorage();
    } catch (err) {
      el('storage-readout').textContent = '无法载入存储读数：' + err.message;
    }
  });

  // 重开场景：已有本地确认记录时才惰性载入并查回。
  const hasData = await hasPersistedData();
  if (hasData) {
    try {
      await loadRecords();
    } catch (_) {}
  } else {
    el('records-source').textContent = '首次访问：仅读取目录';
  }

  updateCodeBytes();
  renderStorageReadout();
  window.addEventListener('load', updateCodeBytes);
  setTimeout(updateCodeBytes, 400);

  // 供验证脚本读取的真实运行态；不改变首访资源集。
  window.__compost = {
    get codeBytes() {
      return updateCodeBytes();
    },
    get directory() {
      return state.directory;
    },
    get hasPersistedData() {
      return hasData;
    },
    openZone,
    ensureRecords: loadRecords,
    setRemainOverride(n) {
      if (typeof n === 'number') window.__compostRemainOverride = n;
      else delete window.__compostRemainOverride;
    },
    failNextWriteWithQuota() {
      window.__compostQuotaFailOnce = true;
    },
    async usage() {
      return navigator.storage && navigator.storage.estimate
        ? navigator.storage.estimate()
        : null;
    },
    get storageBytes() {
      // 本地留存的真实占用字节（IndexedDB + localStorage）。
      return (async () => {
        const e = navigator.storage && navigator.storage.estimate
          ? await navigator.storage.estimate()
          : { usage: 0 };
        let ls = 0;
        try {
          for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            const v = localStorage.getItem(k);
            ls += (k.length + v.length) * 2;
          }
        } catch (_) {}
        return { usage: e.usage || 0, quota: e.quota || 0, localStorageBytes: ls };
      })();
    },
  };
})();
