/*
 * سرور رتبه‌بندی «کاوه آهنگر»
 * - بدون نیاز به نصب هیچ کتابخانه‌ای (فقط Node.js نسخهٔ ۱۶ یا بالاتر)
 * - ذخیرهٔ اطلاعات در فایل data.json
 * اجرا:  node server.js
 */
const http = require('http');
const fs = require('fs');
const crypto = require('crypto');

// ---------- تنظیمات ----------
const PORT = process.env.PORT || 3000;
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || 'https://mahdierfan607-hub.github.io';
const DATA_FILE = process.env.DATA_FILE || './data.json';
const MAX_SCORE = 1e12;          // سقف امتیاز قابل قبول
const MAX_BODY = 2048;           // حداکثر حجم درخواست (بایت)
const RATE_LIMIT = 120;          // حداکثر درخواست هر IP در دقیقه
const REGISTER_LIMIT = 10;       // حداکثر ثبت‌نام جدید هر IP در ساعت
const MAX_PLAYERS = 200000;      // سقف تعداد بازیکنان

// ---------- ذخیره‌سازی ----------
let players = {}; // id -> { th: hash توکن, n: نام, s: امتیاز, t: زمان آخرین تغییر }
try { players = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')) || {}; } catch (e) { players = {}; }

let saveTimer = null;
function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    const tmp = DATA_FILE + '.tmp';
    fs.writeFile(tmp, JSON.stringify(players), err => {
      if (!err) fs.rename(tmp, DATA_FILE, () => {});
    });
  }, 2000);
}

// ---------- جدول رتبه (کش‌شده) ----------
let sorted = [], rankMap = new Map(), dirty = true;
function rebuild() {
  if (!dirty) return;
  sorted = Object.keys(players).map(id => ({ id, n: players[id].n, s: players[id].s, t: players[id].t }));
  sorted.sort((a, b) => b.s - a.s || a.t - b.t);
  rankMap = new Map();
  sorted.forEach((p, i) => rankMap.set(p.id, i + 1));
  dirty = false;
}

// ---------- ابزارها ----------
const hash = s => crypto.createHash('sha256').update(s).digest('hex');
const cleanName = n => String(n == null ? '' : n).replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 52) || 'آهنگر';

const hits = new Map(), regs = new Map();
function limited(map, ip, max, windowMs) {
  const now = Date.now();
  let e = map.get(ip);
  if (!e || now - e.t > windowMs) e = { t: now, c: 0 };
  e.c++; map.set(ip, e);
  return e.c > max;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of hits) if (now - v.t > 60000) hits.delete(k);
  for (const [k, v] of regs) if (now - v.t > 3600000) regs.delete(k);
}, 60000).unref();

function send(res, status, obj) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
    'Cache-Control': 'no-store'
  });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0, chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error('big')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch (e) { reject(new Error('json')); }
    });
    req.on('error', reject);
  });
}

// ---------- سرور ----------
const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') return send(res, 204, {});

  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  if (limited(hits, ip, RATE_LIMIT, 60000)) return send(res, 429, { error: 'rate' });

  const u = new URL(req.url, 'http://x');
  const path = u.pathname.replace(/^\/api/, '').replace(/\/+$/, '') || '/';

  try {
    if (req.method === 'GET' && path === '/') return send(res, 200, { ok: true });

    // ثبت‌نام
    if (req.method === 'POST' && path === '/register') {
      if (limited(regs, ip, REGISTER_LIMIT, 3600000)) return send(res, 429, { error: 'rate' });
      if (Object.keys(players).length >= MAX_PLAYERS) return send(res, 503, { error: 'full' });
      const b = await readBody(req);
      const id = crypto.randomBytes(9).toString('hex');
      const token = crypto.randomBytes(24).toString('hex');
      players[id] = { th: hash(token), n: cleanName(b.name), s: 0, t: Date.now() };
      dirty = true; scheduleSave();
      return send(res, 200, { id, token });
    }

    // ثبت امتیاز
    if (req.method === 'POST' && path === '/score') {
      const b = await readBody(req);
      const p = typeof b.id === 'string' && players[b.id];
      if (!p || typeof b.token !== 'string') return send(res, 403, { error: 'auth' });
      const a = Buffer.from(hash(b.token)), c = Buffer.from(p.th);
      if (a.length !== c.length || !crypto.timingSafeEqual(a, c)) return send(res, 403, { error: 'auth' });
      const sc = Math.floor(Number(b.score));
      if (!isFinite(sc) || sc < 0 || sc > MAX_SCORE) return send(res, 400, { error: 'score' });
      p.s = sc; p.n = cleanName(b.name); p.t = Date.now();
      dirty = true; scheduleSave();
      return send(res, 200, { ok: true });
    }

    // جدول برترین‌ها
    if (req.method === 'GET' && path === '/top') {
      rebuild();
      let limit = parseInt(u.searchParams.get('limit'), 10);
      if (!(limit > 0)) limit = 10;
      limit = Math.min(limit, 50);
      const id = u.searchParams.get('id') || '';
      const top = sorted.slice(0, limit).map((p, i) => ({ rank: i + 1, name: p.n, score: p.s, you: p.id === id }));
      let me = null;
      if (id && rankMap.has(id)) me = { rank: rankMap.get(id), name: players[id].n };
      return send(res, 200, { top, me, total: sorted.length });
    }

    return send(res, 404, { error: 'not found' });
  } catch (e) {
    return send(res, e.message === 'big' ? 413 : 400, { error: 'bad request' });
  }
});

server.listen(PORT, () => console.log('Leaderboard server on port ' + PORT));

process.on('SIGTERM', () => { try { fs.writeFileSync(DATA_FILE, JSON.stringify(players)); } catch (e) {} process.exit(0); });
