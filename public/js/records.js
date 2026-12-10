// 已确认登记、配额感知提交、未保存说明、联网交接与存储读数。
import {
  openDb, commitRecord, listRecords, getSyncedIds, markSynced,
  addPending, listPending, readEstimate, recordByteSize, humanBytes,
} from './store.js';

let db = null;
let lastEstimate = null;
let lastQuotaError = null;

const el = (id) => document.getElementById(id);

// ---- 记录形状与降级（短登记）----
function coreFields(draft) {
  return {
    zoneId: draft.zoneId,
    batchId: draft.batchId,
    batchName: draft.batchName,
    tagCode: draft.tagCode,
  };
}

function buildFullRecord(draft) {
  return {
    id: draft.id,
    ...coreFields(draft),
    materials: Array.isArray(draft.materials) ? draft.materials : [],
    note: draft.note || '',
    createdAt: draft.createdAt,
    short: false,
  };
}

// 短登记：只保留身份核心，舍弃物料明细与备注；被舍弃项列入“未保存”。
function buildShortRecord(draft) {
  return {
    id: draft.id,
    ...coreFields(draft),
    materials: [],
    note: '',
    createdAt: draft.createdAt,
    short: true,
  };
}

function unsavedParts(draft) {
  const parts = [];
  if (Array.isArray(draft.materials) && draft.materials.length) {
    parts.push({
      kind: '物料明细',
      detail: draft.materials.map((m) => `${m.kind}×${m.qty}${m.unit || ''}`).join('、'),
    });
  }
  if (draft.note) parts.push({ kind: '备注', detail: draft.note });
  return parts;
}

/** 供验证/演练读取的字节预估。 */
export function previewSizes(draft) {
  return {
    full: recordByteSize(buildFullRecord(draft)),
    short: recordByteSize(buildShortRecord(draft)),
  };
}

async function recordPendingBestEffort(draft, savedId, parts) {
  if (!parts.length) return;
  try {
    await addPending(db, {
      id: 'pend-' + draft.id,
      recordId: savedId || null,
      at: Date.now(),
      zoneId: draft.zoneId,
      batchId: draft.batchId,
      tagCode: draft.tagCode,
      parts,
    });
  } catch (_) {
    // 配额满时连草稿也存不下，用户仍会看到内存中的未保存说明。
  }
}

function isQuotaError(err) {
  return err && (err.name === 'QuotaExceededError' ||
    err.code === 22 || err.code === 1014);
}

/**
 * 配额感知提交：
 *  1) 先追加“完整记录”，失败也绝不触碰已确认的旧记录（add 不覆盖）。
 *  2) 若空间只够“短登记”，改追加短记录，并列出被舍弃的资料。
 *  3) 若连短登记都不够，则整笔不落库，明确报告未保存。
 * 已确认记录始终保持不变。
 */
export async function registerRecord(draft) {
  if (!db) db = await openDb();
  const sizes = previewSizes(draft);
  const estimate = await readEstimate();
  lastEstimate = estimate;
  const finite = Number.isFinite(estimate.remain);

  let plan = 'full';
  if (finite) {
    if (estimate.remain < sizes.full && estimate.remain >= sizes.short) plan = 'short';
    else if (estimate.remain < sizes.short) plan = 'none';
  }

  let quotaError = null;

  if (plan === 'none') {
    const parts = unsavedParts(draft);
    lastQuotaError = { name: 'QuotaNearlyFull', message: '剩余空间不足以写入短登记' };
    await recordPendingBestEffort(draft, null, parts);
    await refreshRecords();
    await refreshStorage();
    return {
      status: 'failed',
      plan: 'none',
      sizes,
      estimate,
      savedRecord: null,
      unsaved: parts,
      quotaError: lastQuotaError,
    };
  }

  const attempt = async (which) => {
    const rec = which === 'full' ? buildFullRecord(draft) : buildShortRecord(draft);
    await commitRecord(db, rec);
    return rec;
  };

  try {
    const rec = await attempt(plan);
    lastQuotaError = null;
    const parts = plan === 'short' ? unsavedParts(draft) : [];
    if (parts.length) await recordPendingBestEffort(draft, rec.id, parts);
    await refreshRecords();
    await refreshStorage();
    return {
      status: plan === 'short' ? 'short' : 'saved',
      plan,
      sizes,
      estimate,
      savedRecord: rec,
      unsaved: parts,
      quotaError: null,
    };
  } catch (err) {
    if (!isQuotaError(err)) throw err;
    quotaError = { name: err.name, message: err.message || String(err) };
    lastQuotaError = quotaError;
    // 真实配额错误：再试短登记（若尚未尝试）。
    if (plan === 'full') {
      try {
        const rec = await attempt('short');
        const parts = unsavedParts(draft);
        if (parts.length) await recordPendingBestEffort(draft, rec.id, parts);
        await refreshRecords();
        await refreshStorage();
      return {
        status: 'short',
        plan: 'short',
        sizes,
        estimate,
        savedRecord: rec,
        unsaved: parts,
        quotaError,
      };
      } catch (err2) {
        if (!isQuotaError(err2)) throw err2;
        quotaError = { name: err2.name, message: err2.message || String(err2) };
      }
    }
    const parts = unsavedParts(draft);
    await recordPendingBestEffort(draft, null, parts);
    return {
      status: 'failed',
      plan: 'none',
      sizes,
      estimate,
      savedRecord: null,
      unsaved: parts,
      quotaError,
    };
  }
}

// ---- UI：已确认登记列表 ----
function formatRecord(r) {
  const mats = Array.isArray(r.materials) && r.materials.length
    ? r.materials.map((m) => `${m.kind}×${m.qty}${m.unit || ''}`).join('、')
    : '（无物料明细）';
  return {
    title: `${r.zoneId} · ${r.batchName || r.batchId}`,
    meta: `桌签 ${r.tagCode} · 批次 ${r.batchId}`,
    mats,
    note: r.note || '',
    short: !!r.short,
    id: r.id,
  };
}

async function refreshRecords() {
  if (!db) return;
  const records = await listRecords(db);
  const synced = await getSyncedIds(db);

  el('records-count').textContent = String(records.length);
  const box = el('records');
  box.innerHTML = '';
  if (!records.length) {
    box.innerHTML = '<p class="muted small">还没有已确认登记。</p>';
  }
  for (const r of records) {
    const card = document.createElement('div');
    card.className = 'record-card';
    card.dataset.recordId = r.id;
    card.dataset.synced = synced.has(r.id) ? 'true' : 'false';
    if (r.short) card.classList.add('is-short');
    const f = formatRecord(r);
    card.innerHTML =
      `<div class="rec-top"><span class="rec-title">${f.title}</span>` +
      (f.short ? '<span class="badge short">短登记</span>' : '') +
      (synced.has(r.id) ? '<span class="badge synced">已交接</span>' : '<span class="badge local">待交接</span>') +
      `</div>` +
      `<div class="rec-meta muted small">${f.meta}</div>` +
      `<div class="rec-mats small">${f.mats}</div>` +
      (f.note ? `<div class="rec-note small">备注：${f.note}</div>` : '');
    box.appendChild(card);
  }

  // 未保存资料面板
  const pending = await listPending(db).catch(() => []);
  renderUnsaved(pending);
  return { records, synced };
}

function renderUnsaved(pending) {
  const panel = el('unsaved-panel');
  const box = el('unsaved');
  box.innerHTML = '';
  if (!pending.length) {
    panel.hidden = true;
    return;
  }
  panel.hidden = false;
  for (const p of pending) {
    const item = document.createElement('div');
    item.className = 'unsaved-item';
    const parts = p.parts.map((x) => `<li><b>${x.kind}</b>：${x.detail}</li>`).join('');
    item.innerHTML =
      `<div class="muted small">${p.zoneId} · 批次 ${p.batchId} · 桌签 ${p.tagCode}</div>` +
      `<ul>${parts}</ul>` +
      `<div class="muted small">${p.recordId ? '登记已保存，但以下资料未能存入本地。' : '整笔登记未能存入本地。'}</div>`;
    box.appendChild(item);
  }
}

// ---- 存储读数 ----
async function refreshStorage() {
  const estimate = await readEstimate();
  lastEstimate = estimate;
  const box = el('storage-readout');
  const err = el('quota-error');
  const lines = [
    `已用 ${humanBytes(estimate.usage)}`,
    `配额 ${Number.isFinite(estimate.quota) && estimate.quota ? humanBytes(estimate.quota) : '未知'}`,
    `剩余 ${humanBytes(estimate.remain)}${estimate.overridden ? '（演练注入）' : ''}`,
  ];
  box.textContent = lines.join('　·　');
  if (estimate.error) {
    err.hidden = false;
    err.textContent = `真实配额读数错误：${estimate.error.name}: ${estimate.error.message}`;
  } else if (lastQuotaError) {
    // 保留最近一次真实写入配额错误，直到下一次成功写入清除。
    err.hidden = false;
    err.textContent = `真实配额错误：${lastQuotaError.name}: ${lastQuotaError.message || ''}`;
  } else {
    err.hidden = true;
    err.textContent = '';
  }
  return estimate;
}

// ---- 联网交接：幂等，仅发送尚未交接的记录 ----
function idempotencyKeyFor(record) {
  return 'handoff:' + record.id;
}

export async function handoff() {
  if (!db) return { ok: false, error: '本地库未就绪' };
  const out = el('handoff-result');
  out.textContent = '正在交接…';
  const records = await listRecords(db);
  const synced = await getSyncedIds(db);
  const todo = records.filter((r) => !synced.has(r.id));
  if (!todo.length) {
    out.textContent = '没有待交接的记录（已交接记录不会重复提交）。';
    return { ok: true, sent: 0, duplicate: 0 };
  }

  let sent = 0;
  let duplicate = 0;
  let failed = 0;
  for (const r of todo) {
    try {
      const res = await fetch('/api/handoffs', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': idempotencyKeyFor(r),
        },
        body: JSON.stringify({ idempotencyKey: idempotencyKeyFor(r), record: r }),
      });
      const data = await res.json();
      if (res.ok && data.accepted) {
        if (data.duplicate) duplicate += 1; else sent += 1;
        await markSynced(db, r.id, { at: Date.now() });
      } else {
        failed += 1;
      }
    } catch (err) {
      failed += 1;
    }
  }
  await refreshRecords();
  out.textContent = `交接完成：新增 ${sent} 笔，重复接受 ${duplicate} 笔（只记一次），失败 ${failed} 笔。`;
  return { ok: failed === 0, sent, duplicate, failed };
}

let readyPromise = null;

/** 惰性初始化：打开本地库并渲染；可重复调用。 */
export async function ensureReady(opts) {
  if (readyPromise) return readyPromise;
  readyPromise = (async () => {
    db = await openDb();
    bindActionsOnce();
    await refreshRecords();
    await refreshStorage();
    window.__compost = window.__compost || {};
    Object.assign(window.__compost, {
      refreshRecords,
      refreshStorage,
      handoff,
      previewSizes,
      registerRecord,
      get lastEstimate() {
        return lastEstimate;
      },
    });
    if (opts && typeof opts.onReady === 'function') opts.onReady();
    return true;
  })();
  return readyPromise;
}

let actionsBound = false;
function bindActionsOnce() {
  // DOM 按钮由 bootstrap 惰性绑定；此处仅确保不重复绑定。
  if (actionsBound) return;
  actionsBound = true;
}

// 向后兼容旧入口名。
export const initRecordsUI = ensureReady;
