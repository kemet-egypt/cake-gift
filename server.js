'use strict';

/*
 * Cake gift book — re-skinnable copy of the static "Cake" gift site.
 *
 *  /            the original site, byte-for-byte, except that its CONFIG block
 *               is fed from this server (see /config.js)
 *  /admin       password-protected panel to change the name, photos, song and text
 *  /media/:key  uploaded (or bundled) photo / song bytes
 *
 * Uploads and settings live in Postgres (DATABASE_URL) so they survive Render
 * restarts, redeploys and free-plan spin-downs. With no DATABASE_URL the server
 * falls back to a local folder, which is handy for testing.
 */

const express = require('express');
const multer = require('multer');
const crypto = require('crypto');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');

const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(24).toString('hex');
const DATABASE_URL = process.env.DATABASE_URL || '';
const DB_SCHEMA = /^[a-z_][a-z0-9_]{0,40}$/.test(process.env.DB_SCHEMA || '') ? process.env.DB_SCHEMA : 'public';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const PUBLIC_DIR = path.join(__dirname, 'public');

const PHOTO_KEYS = ['photo1.jpg', 'photo2.jpg', 'photo3.jpg', 'photo4.jpg', 'photo5.jpg', 'photo6.jpg', 'photo7.jpg'];
const SONG_KEY = 'song.mp3';
const ALLOWED_IMAGE = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif'];
const ALLOWED_AUDIO = ['audio/mpeg', 'audio/mp3', 'audio/mp4', 'audio/x-m4a', 'audio/aac', 'audio/ogg', 'audio/wav', 'audio/x-wav', 'audio/webm'];

/* ── default content (the template's own) ─────────────────────────── */

const DEFAULT_CONFIG = {
  to: 'TO',
  name: 'NOUR',
  greetName: 'NOUR',
  coverTitle: 'OUR|MEMORIES',
  song: '/media/' + SONG_KEY,
  photos: PHOTO_KEYS.map(function (k) { return '/media/' + k; }),
  caption1: 'أول صورة ليكي',
  caption2: 'وأحلى يوم',
  caption3: 'ذكريات مش بتتنسي',
  caption4: 'ولسه في كتير جاي',
  message: 'كل سنة وأنتي أجمل حاجة في يومي. الكتاب ده صغير، بس اللي جواه كبير.',
  letter: [
    'نور،',
    'كل سنة وانتي معايا، وكل سنة قلبك الحلو ده بياخدني مكان أحسن.',
    'مهما كتبت مش هعرف أوصف، بس عايزك تعرفي إني بشكر ربنا عليكي كل يوم.',
    'عقبال سنين كتير وأنا جنبك.'
  ],
  signature: 'من كل قلبي',
  closing: 'كل سنة وانتِ أحلى حاجة في حياتي',
  finalPhoto: 0,
  wish: 'كل سنة وانتِ حبيبتي. كل شمعة بتنطفي وأنا بتمنى أفضل معاكِ سنة كمان',
  credits: ''
};

/* ── storage ──────────────────────────────────────────────────────── */

function emptyStore() {
  return {
    config: JSON.parse(JSON.stringify(DEFAULT_CONFIG)),
    assets: new Map() // key -> {mime, bytes, version}
  };
}

function localStore() {
  const dir = path.join(DATA_DIR, 'assets');
  const cfgPath = path.join(DATA_DIR, 'config.json');
  const mem = emptyStore();
  let ready = (async function () {
    await fsp.mkdir(dir, { recursive: true });
    try {
      const raw = await fsp.readFile(cfgPath, 'utf8');
      mem.config = Object.assign({}, DEFAULT_CONFIG, JSON.parse(raw));
    } catch (e) { /* first run */ }
    let names = [];
    try { names = await fsp.readdir(dir); } catch (e) { names = []; }
    for (const name of names) {
      try {
        const bytes = await fsp.readFile(path.join(dir, name));
        const st = await fsp.stat(path.join(dir, name));
        mem.assets.set(name, { mime: mimeFor(name), bytes: bytes, version: Math.round(st.mtimeMs) });
      } catch (e) { /* skip */ }
    }
  })();
  return {
    kind: 'local',
    async init() { await ready; },
    async getConfig() { await ready; return mem.config; },
    async saveConfig(cfg) { await ready; mem.config = cfg; await fsp.writeFile(cfgPath, JSON.stringify(cfg, null, 2), 'utf8'); },
    async getAsset(key) { await ready; return mem.assets.get(key) || null; },
    async putAsset(key, mime, bytes) {
      await ready;
      const version = Date.now();
      mem.assets.set(key, { mime: mime, bytes: bytes, version: version });
      await fsp.writeFile(path.join(dir, key), bytes);
      return version;
    },
    async assetVersions() {
      await ready;
      const out = {};
      for (const [k, v] of mem.assets) out[k] = v.version;
      return out;
    }
  };
}

function pgStore() {
  const { Pool } = require('pg');
  const needsSsl = /sslmode=require|neon\.tech|supabase|render\.com/.test(DATABASE_URL) || process.env.PGSSL === '1';
  const pool = new Pool({
    connectionString: DATABASE_URL,
    ssl: needsSsl ? { rejectUnauthorized: false } : false,
    max: 3
  });
  return {
    kind: 'postgres',
    async init() {
      await pool.query('CREATE SCHEMA IF NOT EXISTS ' + DB_SCHEMA);
      await pool.query('CREATE TABLE IF NOT EXISTS ' + DB_SCHEMA + '.cake_config (id integer PRIMARY KEY DEFAULT 1, data jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())');
      await pool.query('CREATE TABLE IF NOT EXISTS ' + DB_SCHEMA + '.cake_assets (key text PRIMARY KEY, mime text NOT NULL, bytes bytea NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())');
    },
    async getConfig() {
      const r = await pool.query('SELECT data FROM ' + DB_SCHEMA + '.cake_config WHERE id = 1');
      if (!r.rows.length) return JSON.parse(JSON.stringify(DEFAULT_CONFIG));
      return Object.assign({}, DEFAULT_CONFIG, r.rows[0].data);
    },
    async saveConfig(cfg) {
      await pool.query(
        'INSERT INTO ' + DB_SCHEMA + '.cake_config (id, data, updated_at) VALUES (1, $1, now()) ON CONFLICT (id) DO UPDATE SET data = $1, updated_at = now()',
        [JSON.stringify(cfg)]
      );
    },
    async getAsset(key) {
      const r = await pool.query('SELECT mime, bytes, updated_at FROM ' + DB_SCHEMA + '.cake_assets WHERE key = $1', [key]);
      if (!r.rows.length) return null;
      return { mime: r.rows[0].mime, bytes: r.rows[0].bytes, version: new Date(r.rows[0].updated_at).getTime() };
    },
    async putAsset(key, mime, bytes) {
      const version = Date.now();
      await pool.query(
        'INSERT INTO ' + DB_SCHEMA + '.cake_assets (key, mime, bytes, updated_at) VALUES ($1, $2, $3, now()) ON CONFLICT (key) DO UPDATE SET mime = $2, bytes = $3, updated_at = now()',
        [key, mime, bytes]
      );
      return version;
    },
    async assetVersions() {
      const r = await pool.query('SELECT key, updated_at FROM ' + DB_SCHEMA + '.cake_assets');
      const out = {};
      for (const row of r.rows) out[row.key] = new Date(row.updated_at).getTime();
      return out;
    }
  };
}

const store = DATABASE_URL ? pgStore() : localStore();

function mimeFor(name) {
  const ext = path.extname(name).toLowerCase();
  return ({
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp',
    '.gif': 'image/gif', '.avif': 'image/avif', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4',
    '.ogg': 'audio/ogg', '.wav': 'audio/wav', '.aac': 'audio/aac'
  })[ext] || 'application/octet-stream';
}

/* ── auth ─────────────────────────────────────────────────────────── */

const SESSION_COOKIE = 'cake_admin';
const SESSION_MS = 1000 * 60 * 60 * 24 * 30;

function sign(value) {
  return crypto.createHmac('sha256', SESSION_SECRET).update(value).digest('base64url');
}

function makeToken() {
  const exp = String(Date.now() + SESSION_MS);
  return exp + '.' + sign(exp);
}

function tokenOk(token) {
  if (!token) return false;
  const i = token.lastIndexOf('.');
  if (i < 1) return false;
  const exp = token.slice(0, i);
  const mac = token.slice(i + 1);
  const expect = sign(exp);
  if (mac.length !== expect.length) return false;
  if (!crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expect))) return false;
  return Number(exp) > Date.now();
}

function parseCookies(header) {
  const out = {};
  (header || '').split(';').forEach(function (part) {
    const i = part.indexOf('=');
    if (i < 0) return;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  });
  return out;
}

function authed(req) {
  return tokenOk(parseCookies(req.headers.cookie)[SESSION_COOKIE]);
}

const loginHits = new Map();
function tooManyLogins(ip) {
  const now = Date.now();
  const rec = loginHits.get(ip) || { n: 0, t: now };
  if (now - rec.t > 15 * 60 * 1000) { rec.n = 0; rec.t = now; }
  return rec.n >= 12;
}
function noteLogin(ip) {
  const now = Date.now();
  const rec = loginHits.get(ip) || { n: 0, t: now };
  if (now - rec.t > 15 * 60 * 1000) { rec.n = 0; rec.t = now; }
  rec.n += 1;
  loginHits.set(ip, rec);
}

function passwordOk(given) {
  if (!ADMIN_PASSWORD) return false;
  const a = Buffer.from(String(given || ''));
  const b = Buffer.from(ADMIN_PASSWORD);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/* ── app ──────────────────────────────────────────────────────────── */

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024, files: 10, fields: 40 }
});

function assetUrl(key, versions) {
  const v = versions[key];
  return '/media/' + key + (v ? '?v=' + v : '');
}

async function publicConfig() {
  const cfg = await store.getConfig();
  const versions = await store.assetVersions();
  const out = Object.assign({}, DEFAULT_CONFIG, cfg);
  out.song = assetUrl(SONG_KEY, versions);
  out.photos = PHOTO_KEYS.map(function (k) { return assetUrl(k, versions); });
  out.finalPhoto = Math.max(0, Math.min(PHOTO_KEYS.length - 1, Number(out.finalPhoto) || 0));
  if (!Array.isArray(out.letter)) out.letter = String(out.letter || '').split('\n');
  return out;
}

app.get('/healthz', function (req, res) { res.type('text/plain').send('ok'); });

app.get('/config.js', async function (req, res) {
  try {
    const cfg = await publicConfig();
    res.set('Content-Type', 'application/javascript; charset=utf-8');
    res.set('Cache-Control', 'no-store, max-age=0');
    res.send('window.__CAKE_CONFIG__ = ' + JSON.stringify(cfg) + ';\n');
  } catch (err) {
    console.error('config.js failed', err);
    res.set('Content-Type', 'application/javascript; charset=utf-8');
    res.set('Cache-Control', 'no-store');
    res.send('window.__CAKE_CONFIG__ = ' + JSON.stringify(DEFAULT_CONFIG) + ';\n');
  }
});

app.get('/media/:key', async function (req, res) {
  const key = req.params.key;
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(key)) return res.status(400).end();
  try {
    const asset = await store.getAsset(key);
    if (asset) {
      return sendBuffer(req, res, asset.bytes, asset.mime, 'W/"' + asset.version + '"');
    }
    const filePath = path.join(PUBLIC_DIR, key);
    if (fs.existsSync(filePath)) {
      const st = fs.statSync(filePath);
      res.set('Cache-Control', 'public, max-age=86400');
      return res.sendFile(filePath, { etag: true, lastModified: st.mtime });
    }
    return res.status(404).type('text/plain').send('not found');
  } catch (err) {
    console.error('media failed', err);
    return res.status(500).end();
  }
});

function sendBuffer(req, res, buf, mime, etag) {
  const total = buf.length;
  res.set('Content-Type', mime);
  res.set('Accept-Ranges', 'bytes');
  res.set('Cache-Control', 'public, max-age=31536000, immutable');
  res.set('ETag', etag);
  const range = req.headers.range;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (m) {
      let start = m[1] ? parseInt(m[1], 10) : 0;
      let end = m[2] ? parseInt(m[2], 10) : total - 1;
      if (isNaN(start)) start = 0;
      if (isNaN(end)) end = total - 1;
      if (start >= total) {
        res.status(416).set('Content-Range', 'bytes */' + total);
        return res.end();
      }
      end = Math.min(end, total - 1);
      res.status(206);
      res.set('Content-Range', 'bytes ' + start + '-' + end + '/' + total);
      res.set('Content-Length', String(end - start + 1));
      return res.end(buf.subarray(start, end + 1));
    }
  }
  res.set('Content-Length', String(total));
  return res.end(buf);
}

/* admin api */

app.get('/admin', function (req, res) {
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'admin.html'));
});

app.get('/admin/api/state', async function (req, res) {
  res.set('Cache-Control', 'no-store');
  if (!authed(req)) return res.status(401).json({ error: 'auth' });
  const cfg = await publicConfig();
  const versions = await store.assetVersions();
  res.json({ config: cfg, versions: versions, storage: store.kind });
});

app.post('/admin/api/login', express.json({ limit: '4kb' }), function (req, res) {
  const ip = req.ip || 'x';
  if (tooManyLogins(ip)) return res.status(429).json({ error: 'too_many' });
  if (!passwordOk((req.body || {}).password)) {
    noteLogin(ip);
    return res.status(401).json({ error: 'bad_password' });
  }
  const token = makeToken();
  res.setHeader('Set-Cookie', SESSION_COOKIE + '=' + encodeURIComponent(token) + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + Math.floor(SESSION_MS / 1000));
  res.json({ ok: true });
});

app.post('/admin/api/logout', function (req, res) {
  res.setHeader('Set-Cookie', SESSION_COOKIE + '=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
  res.json({ ok: true });
});

function cleanText(v, max) {
  return String(v == null ? '' : v).replace(/\r\n/g, '\n').slice(0, max == null ? 4000 : max);
}

app.post('/admin/api/save', function (req, res, next) {
  if (!authed(req)) return res.status(401).json({ error: 'auth' });
  upload.any()(req, res, next);
}, async function (req, res) {
  try {
    const body = req.body || {};
    const files = req.files || [];
    const versions = await store.assetVersions();
    const problems = [];

    for (const f of files) {
      const field = f.fieldname;
      let key = null;
      if (field === 'song') key = SONG_KEY;
      else if (/^photo[1-7]$/.test(field)) key = field + '.jpg';
      if (!key) { problems.push('حقل غير معروف: ' + field); continue; }
      if (!f.size) continue;
      const okType = key === SONG_KEY ? ALLOWED_AUDIO.indexOf(f.mimetype) >= 0 : ALLOWED_IMAGE.indexOf(f.mimetype) >= 0;
      if (!okType) {
        problems.push((key === SONG_KEY ? 'الأغنية' : key) + ': نوع الملف غير مدعوم (' + f.mimetype + ')');
        continue;
      }
      const version = await store.putAsset(key, f.mimetype, f.buffer);
      versions[key] = version;
    }

    const letterRaw = cleanText(body.letter, 8000);
    const letter = letterRaw.split('\n').map(function (s) { return s.trim(); }).filter(function (s) { return s.length > 0; });

    const cfg = {
      to: cleanText(body.to, 60),
      name: cleanText(body.name, 60),
      greetName: cleanText(body.greetName, 60),
      coverTitle: cleanText(body.coverTitle, 120) || 'OUR|MEMORIES',
      song: assetUrl(SONG_KEY, versions),
      photos: PHOTO_KEYS.map(function (k) { return assetUrl(k, versions); }),
      caption1: cleanText(body.caption1, 160),
      caption2: cleanText(body.caption2, 160),
      caption3: cleanText(body.caption3, 160),
      caption4: cleanText(body.caption4, 160),
      message: cleanText(body.message, 600),
      letter: letter.length ? letter : [''],
      signature: cleanText(body.signature, 120),
      closing: cleanText(body.closing, 240),
      finalPhoto: Math.max(0, Math.min(6, parseInt(body.finalPhoto, 10) || 0)),
      wish: cleanText(body.wish, 600),
      credits: cleanText(body.credits, 120)
    };

    await store.saveConfig(cfg);
    const fresh = await publicConfig();
    res.json({ ok: true, config: fresh, problems: problems });
  } catch (err) {
    console.error('save failed', err);
    res.status(500).json({ error: 'save_failed', detail: String(err && err.message || err) });
  }
});

app.post('/admin/api/password-check', express.json({ limit: '4kb' }), function (req, res) {
  res.json({ ok: true });
});

app.use(express.static(PUBLIC_DIR, { maxAge: '1h', index: 'index.html', extensions: false }));

app.use(function (err, req, res, next) {
  if (err && err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'too_big' });
  console.error('unhandled', err);
  res.status(500).json({ error: 'server' });
});

(async function start() {
  if (!ADMIN_PASSWORD) {
    console.warn('WARNING: ADMIN_PASSWORD is not set — the admin panel will refuse every login.');
  }
  try {
    await store.init();
    console.log('storage ready: ' + store.kind);
  } catch (err) {
    console.error('storage init failed (site will still serve, admin saves may fail)', err);
  }
  app.listen(PORT, function () {
    console.log('cake gift listening on ' + PORT);
  });
})();
