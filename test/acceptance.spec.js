import { test, expect } from '@playwright/test';

const BASE = 'http://localhost:8787';

async function cleanService(page) {
  await page.request.post(BASE + '/api/__reset');
}

async function firstVisit(page) {
  const seen = [];
  page.on('request', (r) => {
    const u = r.url();
    if (u.startsWith(BASE + '/js/') || u.startsWith(BASE + '/api/')) {
      seen.push(r.method() + ' ' + u.slice(BASE.length));
    }
  });
  await page.goto(BASE + '/', { waitUntil: 'networkidle' });
  await page.waitForTimeout(500);
  return seen;
}

test('首访只读堆区目录，且不下载详情资源', async ({ page }) => {
  await cleanService(page);
  const seen = await firstVisit(page);
  const js = seen.filter((s) => s.includes('/js/'));
  const api = seen.filter((s) => s.includes('/api/'));
  // 仅 bootstrap.js 一个脚本 + 仅目录接口。
  expect(js).toEqual(['GET /js/bootstrap.js']);
  expect(api).toEqual(['GET /api/directory']);
  // 10 堆区、360 桌签渲染。
  await expect(page.locator('.zone-card')).toHaveCount(10);
  expect(await page.locator('#zone-count').innerText()).toBe('10');
  expect(await page.locator('#tag-count').innerText()).toBe('360');
});

test('页面可执行代码不超过 121000 字节（含打开详情后）', async ({ page }) => {
  await cleanService(page);
  await page.goto(BASE + '/', { waitUntil: 'networkidle' });
  await page.waitForTimeout(400);
  const first = await page.evaluate(() => window.__compost.codeBytes);
  expect(first).toBeLessThanOrEqual(121000);
  // 打开最长路径（含详情+表单+记录模块）后再量一次。
  await page.click('.zone-card[data-zone-id="Z01"]');
  await page.waitForSelector('#zone-panel:not([hidden])');
  await page.waitForTimeout(400);
  const after = await page.evaluate(() => window.__compost.codeBytes);
  expect(after).toBeLessThanOrEqual(121000);
  expect(after).toBeGreaterThan(first);
});

test('同名批次以内部 id 区分', async ({ page }) => {
  await cleanService(page);
  await page.goto(BASE + '/', { waitUntil: 'networkidle' });
  await page.click('.zone-card[data-zone-id="Z01"]');
  await page.waitForSelector('#zone-panel:not([hidden])');
  const ids = await page.locator('.batch-pill').evaluateAll((ns) => ns.map((n) => n.dataset.batchId));
  expect(ids).toEqual(['B-Z01-A', 'B-Z01-B']);
  const names = await page.locator('.batch-pill .batch-name').allInnerTexts();
  expect(names).toEqual(['同名批次', '同名批次']);
  // 下拉可选到两笔。
  const optCount = await page.locator('#batch-select option').count();
  expect(optCount).toBe(2);
});

test('存量充足：完整登记保存，重开查回', async ({ page }) => {
  await cleanService(page);
  await page.goto(BASE + '/', { waitUntil: 'networkidle' });
  await page.click('.zone-card[data-zone-id="Z01"]');
  await page.waitForSelector('#zone-panel:not([hidden])');
  await page.click('#confirm-btn');
  await page.waitForSelector('#reg-result[data-status="saved"]');
  const status = await page.getAttribute('#reg-result', 'data-status');
  expect(status).toBe('saved');

  // 重开页面：从已确认登记查回。
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForTimeout(700);
  expect(await page.evaluate(() => window.__compost.hasPersistedData)).toBe(true);
  await expect(page.locator('.record-card')).toHaveCount(1);
  const rec = page.locator('.record-card').first();
  expect(await rec.getAttribute('data-record-id')).toBeTruthy();
  expect(await rec.getAttribute('data-synced')).toBe('false');
  // 完整登记应带物料明细。
  expect(await rec.locator('.rec-mats').innerText()).toContain('厨余');
});

test('空间只够短登记：保住身份核心，说明未存资料，且不覆盖上一笔', async ({ page }) => {
  await cleanService(page);
  await page.goto(BASE + '/', { waitUntil: 'networkidle' });
  await page.click('.zone-card[data-zone-id="Z01"]');
  await page.waitForSelector('#zone-panel:not([hidden])');

  // 第一笔：存量充足，完整保存。
  await page.click('#confirm-btn');
  await page.waitForSelector('#reg-result[data-status="saved"]');
  const firstId = await page.evaluate(() => window.__compost.previewDraft());

  // 第二笔：让“剩余”刚好落在短登记容量区间内。
  const { full, short } = await page.evaluate(() => window.__compost.previewDraft());
  await page.evaluate((remain) => window.__compost.setRemainOverride(remain), Math.floor((full + short) / 2));
  await page.click('#confirm-btn');
  await page.waitForSelector('#reg-result[data-status="short"]');

  // 短登记：保留身份核心。
  const box = page.locator('#reg-result');
  expect(await box.innerText()).toContain('空间只够短登记');
  expect(await box.innerText()).toContain('物料明细');
  expect(await page.locator('.record-card.is-short')).toHaveCount(1);

  // 上一笔未被覆盖：两笔均在，且第一笔仍是完整记录。
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForTimeout(700);
  const cards = page.locator('.record-card');
  await expect(cards).toHaveCount(2);
  const shorts = await page.locator('.record-card.is-short').count();
  expect(shorts).toBe(1);
  // 第一笔（完整）仍保留了物料。
  const firstCard = cards.first();
  expect(await firstCard.locator('.rec-mats').innerText()).toContain('厨余');
  // 未保存资料面板出现，且指向被舍弃的部分。
  await expect(page.locator('#unsaved-panel')).toBeVisible();
  expect(await page.locator('#unsaved').innerText()).toContain('物料明细');
});

test('真实配额错误：完整写入失败后回退短登记，确认记录不丢', async ({ page }) => {
  await cleanService(page);
  await page.goto(BASE + '/', { waitUntil: 'networkidle' });
  await page.click('.zone-card[data-zone-id="Z01"]');
  await page.waitForSelector('#zone-panel:not([hidden])');

  // 先确认一笔完整记录。
  await page.click('#confirm-btn');
  await page.waitForSelector('#reg-result[data-status="saved"]');

  // 注入真实 QuotaExceededError：下一次写入（完整）失败。
  await page.evaluate(() => window.__compost.failNextWriteWithQuota());
  await page.click('#confirm-btn');
  await page.waitForSelector('#reg-result[data-status="short"]');

  // 短登记已确认；两笔都在；上报真实配额错误名。
  await expect(page.locator('.record-card')).toHaveCount(2);
  expect(await page.locator('#reg-result').innerText()).toContain('QuotaExceededError');
  // 读数区显示真实配额错误。
  await expect(page.locator('#quota-error')).toBeVisible();
  expect(await page.locator('#quota-error').innerText()).toContain('QuotaExceededError');
});

test('联网交接幂等：重复接受只记一次', async ({ page }) => {
  await cleanService(page);
  await page.goto(BASE + '/', { waitUntil: 'networkidle' });
  await page.click('.zone-card[data-zone-id="Z01"]');
  await page.waitForSelector('#zone-panel:not([hidden])');
  await page.click('#confirm-btn');
  await page.waitForSelector('#reg-result[data-status="saved"]');

  // 第一次交接。
  await page.click('#handoff-btn');
  await page.waitForFunction(() => document.querySelector('#handoff-result').innerText.includes('交接完成'));
  // 第二次交接：无可重发。
  await page.click('#handoff-btn');
  await page.waitForFunction(() => document.querySelector('#handoff-result').innerText.includes('没有待交接'));

  const server = await (await page.request.get(BASE + '/api/handoffs')).json();
  expect(server.total).toBe(1);
  // 重开后再交接：同样不重复。
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForTimeout(700);
  await page.click('#handoff-btn');
  await page.waitForTimeout(400);
  const after = await (await page.request.get(BASE + '/api/handoffs')).json();
  expect(after.total).toBe(1);
});

test('服务端幂等键：同一键重复 POST 只落一条', async ({ request }) => {
  await request.post(BASE + '/api/__reset');
  const key = 'k-dup';
  const body = { idempotencyKey: key, record: { tagCode: 'Z01-001' } };
  const headers = { 'Content-Type': 'application/json', 'Idempotency-Key': key };
  const r1 = await (await request.post(BASE + '/api/handoffs', { headers, data: body })).json();
  const r2 = await (await request.post(BASE + '/api/handoffs', {
    headers,
    data: { idempotencyKey: key, record: { tagCode: 'Z01-002' } },
  })).json();
  expect(r1.duplicate).toBe(false);
  expect(r2.duplicate).toBe(true);
  expect(r2.record.serverSeq).toBe(r1.record.serverSeq);
  expect(r2.record.tagCode).toBe('Z01-001');
  const total = (await (await request.get(BASE + '/api/handoffs')).json()).total;
  expect(total).toBe(1);
});

test('十五次重开后本地留存增幅小于 1 MiB', async ({ page }) => {
  await cleanService(page);
  await page.goto(BASE + '/', { waitUntil: 'networkidle' });
  await page.click('.zone-card[data-zone-id="Z01"]');
  await page.waitForSelector('#zone-panel:not([hidden])');
  await page.click('#confirm-btn');
  await page.waitForSelector('#reg-result[data-status="saved"]');
  await page.waitForTimeout(400);

  const start = await page.evaluate(() => window.__compost.storageBytes);
  let prev = start.usage;
  for (let i = 0; i < 15; i++) {
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForTimeout(500);
    const now = await page.evaluate(() => window.__compost.storageBytes);
    expect(now.usage).toBeGreaterThanOrEqual(0);
    // 每次重开不应显著增长（不应重写/翻倍记录）。
    if (i === 14) {
      const delta = now.usage - start.usage;
      expect(delta).toBeLessThan(1024 * 1024);
    }
    prev = now.usage;
  }
  const end = await page.evaluate(() => window.__compost.storageBytes);
  expect(end.usage - start.usage).toBeLessThan(1024 * 1024);
  // 记录数仍为 1，未被重开复制。
  await expect(page.locator('.record-card')).toHaveCount(1);
});

test('真实配额读数与留存总量可读取', async ({ page }) => {
  await cleanService(page);
  await page.goto(BASE + '/', { waitUntil: 'networkidle' });
  const est = await page.evaluate(() => window.__compost.usage());
  expect(est).not.toBeNull();
  expect(typeof est.quota).toBe('number');
  expect(est.quota).toBeGreaterThan(0);
  const bytes = await page.evaluate(() => window.__compost.storageBytes);
  expect(bytes.quota).toBeGreaterThan(0);
  expect(bytes.usage).toBeGreaterThanOrEqual(0);
  // 读数面板渲染。
  await expect(page.locator('#storage-readout')).not.toHaveText('–');
});
