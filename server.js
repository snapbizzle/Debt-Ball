// Debt Snowball: single-user, self-hosted server. Zero dependencies (Node 20+).
import http from 'node:http';
import fs from 'node:fs/promises';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.HOST || '0.0.0.0';
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const PUBLIC_DIR = path.join(__dirname, 'public');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const AUTH_FILE = path.join(DATA_DIR, 'auth.json');
const SESSION_DAYS = Number(process.env.SESSION_DAYS) || 30;
// Set COOKIE_SECURE=true when serving over HTTPS (recommended behind a reverse proxy).
const COOKIE_SECURE = /^(1|true|yes)$/i.test(process.env.COOKIE_SECURE || '');
const MAX_BODY = 5 * 1024 * 1024;

mkdirSync(DATA_DIR, { recursive: true });

// ---------- small helpers ----------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

async function readJSON(file, fallback) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return fallback;
    throw e;
  }
}

let writeChain = Promise.resolve();
function writeJSON(file, data, { backup = false } = {}) {
  // Serialize writes; write to temp file then rename so a crash never leaves a half-written file.
  writeChain = writeChain.then(async () => {
    const tmp = `${file}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    if (backup && existsSync(file)) await fs.copyFile(file, `${file}.bak`).catch(() => {});
    await fs.rename(tmp, file);
  });
  return writeChain;
}

function send(res, status, body, headers = {}) {
  const isObj = body !== null && typeof body === 'object' && !Buffer.isBuffer(body);
  const payload = isObj ? JSON.stringify(body) : body ?? '';
  res.writeHead(status, {
    'Content-Type': isObj ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(payload);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('Body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error('Invalid JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const safeEqual = (a, b) => {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
};

// ---------- auth ----------
// auth.json: { username, salt, hash, secret, sessionVersion }
let auth = await readJSON(AUTH_FILE, null);
let setupCode = null;

function scryptHash(password, salt) {
  return new Promise((resolve, reject) =>
    crypto.scrypt(password, salt, 64, { N: 16384, r: 8, p: 1 }, (err, key) => (err ? reject(err) : resolve(key.toString('hex')))),
  );
}

async function createAccount(username, password) {
  const salt = crypto.randomBytes(16).toString('hex');
  auth = {
    username,
    salt,
    hash: await scryptHash(password, salt),
    secret: auth?.secret || crypto.randomBytes(32).toString('hex'),
    sessionVersion: (auth?.sessionVersion || 0) + 1,
    createdAt: new Date().toISOString(),
  };
  await writeJSON(AUTH_FILE, auth);
  setupCode = null;
}

async function verifyPassword(password) {
  if (!auth) return false;
  return safeEqual(await scryptHash(password, auth.salt), auth.hash);
}

function signSession() {
  const payload = b64u(JSON.stringify({ u: auth.username, v: auth.sessionVersion, exp: Date.now() + SESSION_DAYS * 864e5 }));
  const sig = crypto.createHmac('sha256', auth.secret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function checkSession(req) {
  if (!auth) return false;
  const token = parseCookies(req).ds_session;
  if (!token || !token.includes('.')) return false;
  const [payload, sig] = token.split('.');
  const expected = crypto.createHmac('sha256', auth.secret).update(payload).digest('base64url');
  if (!safeEqual(sig, expected)) return false;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return data.u === auth.username && data.v === auth.sessionVersion && data.exp > Date.now();
  } catch {
    return false;
  }
}

function sessionCookie(value, maxAgeSec) {
  return [
    `ds_session=${value}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${maxAgeSec}`,
    COOKIE_SECURE ? 'Secure' : '',
  ].filter(Boolean).join('; ');
}

// Basic brute-force protection: 10 failed logins per IP per 15 minutes.
const attempts = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const rec = attempts.get(ip);
  if (!rec || now - rec.start > 15 * 60e3) return false;
  return rec.count >= 10;
}
function noteFailure(ip) {
  const now = Date.now();
  const rec = attempts.get(ip);
  if (!rec || now - rec.start > 15 * 60e3) attempts.set(ip, { start: now, count: 1 });
  else rec.count += 1;
}

function validCredentials(username, password) {
  if (typeof username !== 'string' || !/^[A-Za-z0-9._@-]{3,64}$/.test(username)) {
    return 'Username must be 3-64 characters: letters, numbers, . _ @ -';
  }
  if (typeof password !== 'string' || password.length < 8 || password.length > 256) {
    return 'Password must be at least 8 characters.';
  }
  return null;
}

// Optional: create the account from environment variables on first start.
if (!auth && process.env.APP_USERNAME && process.env.APP_PASSWORD) {
  const err = validCredentials(process.env.APP_USERNAME, process.env.APP_PASSWORD);
  if (err) {
    console.error(`APP_USERNAME/APP_PASSWORD rejected: ${err}`);
  } else {
    await createAccount(process.env.APP_USERNAME, process.env.APP_PASSWORD);
    console.log(`Account "${auth.username}" created from environment variables.`);
  }
}
if (!auth) {
  setupCode = process.env.SETUP_CODE || crypto.randomBytes(4).toString('hex').toUpperCase();
  console.log('');
  console.log('=====================================================');
  console.log(' No account yet. Open the app and create one.');
  console.log(` One-time setup code: ${setupCode}`);
  console.log('=====================================================');
  console.log('');
}

// ---------- routes ----------
async function handleApi(req, res, pathname) {
  const ip = req.socket.remoteAddress || 'unknown';

  if (pathname === '/api/health') return send(res, 200, { ok: true });

  if (pathname === '/api/session' && req.method === 'GET') {
    return send(res, 200, { setupRequired: !auth, authenticated: checkSession(req), username: checkSession(req) ? auth.username : null });
  }

  if (pathname === '/api/setup' && req.method === 'POST') {
    if (auth) return send(res, 409, { error: 'Account already exists.' });
    if (rateLimited(ip)) return send(res, 429, { error: 'Too many attempts. Try again in 15 minutes.' });
    const { username, password, code } = await readBody(req);
    if (!safeEqual(String(code || '').trim().toUpperCase(), setupCode)) {
      noteFailure(ip);
      return send(res, 403, { error: 'Setup code is incorrect. It is printed in the server log.' });
    }
    const err = validCredentials(username, password);
    if (err) return send(res, 400, { error: err });
    await createAccount(username, password);
    return send(res, 200, { ok: true, username }, { 'Set-Cookie': sessionCookie(signSession(), SESSION_DAYS * 86400) });
  }

  if (pathname === '/api/login' && req.method === 'POST') {
    if (!auth) return send(res, 409, { error: 'No account yet.' });
    if (rateLimited(ip)) return send(res, 429, { error: 'Too many attempts. Try again in 15 minutes.' });
    const { username, password } = await readBody(req);
    const ok = safeEqual(String(username || ''), auth.username) & (await verifyPassword(String(password || '')));
    if (!ok) {
      noteFailure(ip);
      return send(res, 401, { error: 'Wrong username or password.' });
    }
    attempts.delete(ip);
    return send(res, 200, { ok: true, username: auth.username }, { 'Set-Cookie': sessionCookie(signSession(), SESSION_DAYS * 86400) });
  }

  if (pathname === '/api/logout' && req.method === 'POST') {
    return send(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie('', 0) });
  }

  // Everything below requires a session.
  if (!checkSession(req)) return send(res, 401, { error: 'Not signed in.' });

  // CSRF defence in depth: state-changing requests must be JSON (forms cannot send this cross-site).
  if (req.method !== 'GET' && !String(req.headers['content-type'] || '').includes('application/json')) {
    return send(res, 415, { error: 'Expected application/json' });
  }

  if (pathname === '/api/state' && req.method === 'GET') {
    return send(res, 200, { state: await readJSON(STATE_FILE, null) });
  }

  if (pathname === '/api/state' && req.method === 'PUT') {
    const { state } = await readBody(req);
    if (!state || typeof state !== 'object' || Array.isArray(state)) return send(res, 400, { error: 'Invalid state' });
    state.savedAt = new Date().toISOString();
    await writeJSON(STATE_FILE, state, { backup: true });
    return send(res, 200, { ok: true, savedAt: state.savedAt });
  }

  if (pathname === '/api/account' && req.method === 'POST') {
    const { currentPassword, newUsername, newPassword } = await readBody(req);
    if (!(await verifyPassword(String(currentPassword || '')))) return send(res, 403, { error: 'Current password is wrong.' });
    const username = newUsername || auth.username;
    const password = newPassword || currentPassword;
    const err = validCredentials(username, password);
    if (err) return send(res, 400, { error: err });
    await createAccount(username, password); // bumps sessionVersion: signs out other devices
    return send(res, 200, { ok: true, username }, { 'Set-Cookie': sessionCookie(signSession(), SESSION_DAYS * 86400) });
  }

  return send(res, 404, { error: 'Not found' });
}

async function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || !path.extname(rel)) rel = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return send(res, 403, 'Forbidden');
  try {
    const data = await fs.readFile(file);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  } catch {
    send(res, 404, 'Not found');
  }
}

const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  );
  try {
    const { pathname } = new URL(req.url, 'http://localhost');
    if (pathname.startsWith('/api/')) await handleApi(req, res, pathname);
    else await serveStatic(req, res, pathname);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) send(res, e.status || 500, { error: e.status ? e.message : 'Server error' });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Debt Snowball running on http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
  console.log(`Data directory: ${DATA_DIR}`);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    server.close();
    writeChain.finally(() => process.exit(0));
  });
}
