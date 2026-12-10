// 详情模块：仅在打开某个堆区时被动态载入（首访不会下载）。
// 负责拉取该区的桌签与批次，并绑定“加详情 / 确认登记”表单。
import { previewSizes, registerRecord } from './records.js';

let current = null; // { zone, tags, batches }

const el = (id) => document.getElementById(id);

function materialRow(kind = '物料', qty = 1, unit = '袋') {
  const row = document.createElement('div');
  row.className = 'material-row';
  row.innerHTML =
    `<input class="m-kind" value="${kind}" aria-label="物料">` +
    `<input class="m-qty" type="number" min="1" step="1" value="${qty}" aria-label="数量">` +
    `<input class="m-unit" value="${unit}" aria-label="单位">` +
    `<button type="button" class="ghost small-btn m-remove" aria-label="移除">×</button>`;
  row.querySelector('.m-remove').addEventListener('click', () => row.remove());
  return row;
}

function readMaterials() {
  const out = [];
  for (const row of document.querySelectorAll('#materials .material-row')) {
    const kind = row.querySelector('.m-kind').value.trim();
    const qty = Number(row.querySelector('.m-qty').value);
    const unit = row.querySelector('.m-unit').value.trim();
    if (!kind) continue;
    out.push({ kind, qty: Number.isFinite(qty) ? qty : 1, unit });
  }
  return out;
}

function renderDetail(data) {
  current = data;
  el('zone-panel').hidden = false;
  el('directory-panel').hidden = true;
  el('zone-title').textContent = `${data.zone.id} · ${data.zone.name}`;
  el('tag-count-current').textContent = String(data.tags.length);

  // 批次下拉：同名批次以 id 区分，下拉文字带 id 以免混淆。
  const batchSel = el('batch-select');
  batchSel.innerHTML = '';
  for (const b of data.batches) {
    const opt = document.createElement('option');
    opt.value = b.id;
    opt.textContent = `${b.name}（${b.id}${b.arrival ? ' · ' + b.arrival : ''}）`;
    batchSel.appendChild(opt);
  }

  const tagSel = el('tag-select');
  tagSel.innerHTML = '';
  for (const t of data.tags) {
    const opt = document.createElement('option');
    opt.value = t.code;
    opt.textContent = t.label;
    tagSel.appendChild(opt);
  }

  const batchList = el('batch-list');
  batchList.innerHTML = '';
  for (const b of data.batches) {
    const node = document.createElement('div');
    node.className = 'batch-pill';
    node.dataset.batchId = b.id;
    node.innerHTML =
      `<span class="batch-name">${b.name}</span>` +
      `<span class="batch-id muted small">${b.id}</span>`;
    batchList.appendChild(node);
  }

  const tagList = el('tag-list');
  tagList.innerHTML = '';
  for (const t of data.tags) {
    const node = document.createElement('span');
    node.className = 'tag-chip';
    node.textContent = t.code;
    tagList.appendChild(node);
  }

  // 默认两行物料，让“完整记录”相对“短登记”有可见的体积差。
  const mats = el('materials');
  mats.innerHTML = '';
  mats.appendChild(materialRow('厨余', 3, '袋'));
  mats.appendChild(materialRow('秸秆', 1, '捆'));
}

let bound = false;
function bindFormOnce() {
  if (bound) return;
  bound = true;

  el('add-material').addEventListener('click', () => {
    el('materials').appendChild(materialRow());
  });

  el('reg-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!current) return;
    const resultBox = el('reg-result');
    const batchId = el('batch-select').value;
    const batch = current.batches.find((b) => b.id === batchId);
    const draft = {
      id: 'rec-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8),
      zoneId: current.zone.id,
      batchId,
      batchName: batch ? batch.name : batchId,
      tagCode: el('tag-select').value,
      materials: readMaterials(),
      note: el('note').value.trim(),
      createdAt: Date.now(),
    };
    el('confirm-btn').disabled = true;
    try {
      const res = await registerRecord(draft);
      renderRegisterResult(res, draft);
    } catch (err) {
      resultBox.dataset.status = 'error';
      resultBox.textContent = '登记失败：' + (err.message || err);
    } finally {
      el('confirm-btn').disabled = false;
    }
  });
}

function renderRegisterResult(res, draft) {
  const box = el('reg-result');
  box.dataset.status = res.status;
  const sizes = res.sizes;
  const est = res.estimate;
  const remainText = Number.isFinite(est.remain) ? `${est.remain} B` : '未知';

  if (res.status === 'saved') {
    box.innerHTML =
      `<div class="ok">已保存完整登记（约 ${sizes.full} B）。剩余 ${remainText}。` +
      `重开页面可从“已确认登记”查回。</div>`;
    return;
  }
  if (res.status === 'short') {
    const unsaved = res.unsaved.map((u) => `<li><b>${u.kind}</b>：${u.detail}</li>`).join('');
    const errLine = res.quotaError
      ? `<div class="muted small">真实配额错误：${res.quotaError.name}（已回退短登记保底）</div>`
      : '';
    box.innerHTML =
      `<div class="warn">空间只够短登记：已保住身份核心（约 ${sizes.short} B），整笔已确认。` +
      `剩余 ${remainText}。</div>` +
      `<div class="small">以下资料未能存入本地：</div><ul>${unsaved || '<li>（无）</li>'}</ul>` +
      errLine;
    return;
  }
  const unsaved = res.unsaved.map((u) => `<li><b>${u.kind}</b>：${u.detail}</li>`).join('');
  box.innerHTML =
    `<div class="bad">空间不足以写入，整笔登记未保存。</div>` +
    `<div class="small">未保存的资料：</div><ul>${unsaved || '<li>（无明细）</li>'}</ul>` +
    (res.quotaError ? `<div class="muted small">真实配额错误：${res.quotaError.name}</div>` : '');
}

export async function openZoneDetail(zoneId) {
  bindFormOnce();
  el('reg-result').textContent = '';
  const res = await fetch('/api/zones/' + encodeURIComponent(zoneId), { cache: 'no-store' });
  if (!res.ok) {
    el('reg-result').dataset.status = 'error';
    el('reg-result').textContent = '无法载入该堆区详情：' + res.status;
    return;
  }
  const data = await res.json();
  renderDetail(data);
  window.__compost = window.__compost || {};
  window.__compost.currentZone = data.zone.id;
  window.__compost.previewDraft = (over) => {
    const base = {
      id: 'draft-' + Date.now(),
      zoneId: data.zone.id,
      batchId: data.batches[0].id,
      batchName: data.batches[0].name,
      tagCode: data.tags[0].code,
      materials: [{ kind: '厨余', qty: 3, unit: '袋' }, { kind: '秸秆', qty: 1, unit: '捆' }],
      note: '断网登记要点',
      createdAt: Date.now(),
    };
    return previewSizes(Object.assign(base, over || {}));
  };
}
