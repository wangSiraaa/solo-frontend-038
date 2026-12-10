// 堆肥站断网录单 → 库房交接
// 零依赖 Node 服务器：静态资源 + 只读目录/详情 API + 幂等交接 API。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, 'public');
const PORT = Number(process.env.PORT || 8787);

// ---- 数据集：十个堆区，每区 36 张桌签，共 360 张；Z01 有两笔同名批次 ----
const ZONE_NAMES = [
  '堆区一', '堆区二', '堆区三', '堆区四', '堆区五',
  '堆区六', '堆区七', '堆区八', '堆区九', '堆区十',
];
const TAGS_PER_ZONE = 36;
const TOTAL_TAGS = ZONE_NAMES.length * TAGS_PER_ZONE; // 360

const zoneMeta = ZONE_NAMES.map((name, i) => {
  const id = 'Z' + String(i + 1).padStart(2, '0');
  return { id, name, index: i + 1, tagCount: TAGS_PER_ZONE };
});

function tagsFor(zoneId) {
  const tags = [];
  for (let i = 1; i <= TAGS_PER_ZONE; i++) {
    const code = `${zoneId}-${String(i).padStart(3, '0')}`;
    tags.push({ code, label: `桌签 ${code}`, seq: i });
  }
  return tags;
}

function batchesFor(zoneId) {
  if (zoneId === 'Z01') {
    // 两笔同名批次：名字相同，内部 id 不同，必须靠 id 区分。
    return [
      { id: 'B-Z01-A', name: '同名批次', carrier: '甲班', arrival: '第一车' },
      { id: 'B-Z01-B', name: '同名批次', carrier: '乙班', arrival: '第二车' },
    ];
  }
  const idx = Number(zoneId.slice(1));
  return [
    { id: `B-${zoneId}-A`, name: `${ZONE_NAMES[idx - 1]}·收运`, carrier: '常规班', arrival: '当日' },
  ];
}

function pickZone(zoneId) {
  return zoneMeta.find((z) => z.id === zoneId) || null;
}

// ---- 幂等交接存储：以 Idempotency-Key 去重，重复提交只记一次 ----
const handoffs = new Map(); // key -> stored record
let handoffSeq = 0;

function json(res, status, body) {
  const buf = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
  });
  res.end(buf);
}

function readJson(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error('payload too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch (e) {
        reject(Object.assign(new Error('invalid json'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
};

function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  const abs = path.resolve(PUBLIC_DIR, '.' + rel);
  if (!abs.startsWith(PUBLIC_DIR)) {
    res.writeHead(403).end('forbidden');
    return;
  }
  fs.stat(abs, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('not found');
      return;
    }
    const ext = path.extname(abs).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': 'no-store',
    });
    fs.createReadStream(abs).pipe(res);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  try {
    // 首访只读的堆区目录：只有元数据，不含桌签/批次明细
    if (req.method === 'GET' && pathname === '/api/directory') {
      json(res, 200, {
        ok: true,
        zones: zoneMeta,
        totalZones: zoneMeta.length,
        totalTags: TOTAL_TAGS,
      });
      return;
    }

    // 详情资源：仅在打开堆区时按需请求（首访不下载）
    if (req.method === 'GET' && pathname.startsWith('/api/zones/')) {
      const zoneId = decodeURIComponent(pathname.slice('/api/zones/'.length));
      const zone = pickZone(zoneId);
      if (!zone) {
        json(res, 404, { ok: false, error: 'unknown zone' });
        return;
      }
      json(res, 200, {
        ok: true,
        zone,
        tags: tagsFor(zone.id),
        batches: batchesFor(zone.id),
      });
      return;
    }

    // 联网交接：幂等接收，重复“接受”只记一次
    if (pathname === '/api/handoffs' && req.method === 'POST') {
      const body = await readJson(req);
      const key = req.headers['idempotency-key'] || body.idempotencyKey;
      if (!key || typeof key !== 'string') {
        json(res, 400, { ok: false, error: 'missing idempotency key' });
        return;
      }
      if (handoffs.has(key)) {
        const existing = handoffs.get(key);
        json(res, 200, {
          ok: true,
          accepted: true,
          duplicate: true,
          record: existing,
          total: handoffs.size,
        });
        return;
      }
      handoffSeq += 1;
      const stored = {
        ...(body.record || {}),
        serverSeq: handoffSeq,
        idempotencyKey: key,
        acceptedAt: new Date().toISOString(),
      };
      handoffs.set(key, stored);
      json(res, 201, {
        ok: true,
        accepted: true,
        duplicate: false,
        record: stored,
        total: handoffs.size,
      });
      return;
    }

    if (pathname === '/api/handoffs' && req.method === 'GET') {
      json(res, 200, {
        ok: true,
        total: handoffs.size,
        records: Array.from(handoffs.values()),
      });
      return;
    }

    // 测试辅助：清空服务端交接（仅用于本地验证）
    if (pathname === '/api/__reset' && req.method === 'POST') {
      handoffs.clear();
      handoffSeq = 0;
      json(res, 200, { ok: true });
      return;
    }

    if (req.method === 'GET') {
      serveStatic(req, res, pathname);
      return;
    }

    json(res, 405, { ok: false, error: 'method not allowed' });
  } catch (err) {
    json(res, err.statusCode || 500, { ok: false, error: err.message });
  }
});

server.listen(PORT, () => {
  // eslint-disable-next-line no-console
  console.log(`compost offline handoff on http://localhost:${PORT}`);
});

export { server, TOTAL_TAGS, ZONE_NAMES };
