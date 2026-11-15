/**
 * ==============================================================================
 * REVIT STORE HUB — API v2 (Cloudflare Worker)
 * Cổng trung gian DUY NHẤT được phép đọc/ghi GitHub. Token GitHub chỉ nằm ở đây (secret).
 *
 * Secrets (wrangler secret put ...):
 *   GITHUB_TOKEN      Fine-grained token: chỉ 2 repo (site + data), quyền Contents R/W + Issues R/W
 *   ADMIN_PASSWORD    Mật khẩu đăng nhập trang quản trị
 *   SESSION_SECRET    Chuỗi ngẫu nhiên dài (>= 32 ký tự) để ký phiên đăng nhập
 * Vars (wrangler.toml [vars]):
 *   SITE_REPO         Repo website công khai, vd "sonbigcar/license"
 *   DATA_REPO         Repo RIÊNG TƯ chứa giấy phép / tài khoản / đơn hàng, vd "sonbigcar/license-data"
 *   ADMIN_USERNAMES   Danh sách tên đăng nhập admin, cách nhau dấu phẩy
 *   ALLOWED_ORIGINS   Các domain website được gọi API (vd "https://doanson.com,http://localhost:3000")
 * ==============================================================================
 */

const VAULT_PATH = 'revit-store-hub/data/licenses_vault.json';
const SENSITIVE_FILE_RE = /(^|\/)data\/(licenses_vault|trials_vault|mywork_hub_data)\.json$/i;
const SESSION_TTL_SEC = 12 * 3600;
const PBKDF2_ITER = 5000; // giữ thấp để không vượt giới hạn CPU của Workers gói Free
const HEARTBEAT_MIN_INTERVAL_MS = 10 * 60 * 1000;
const TASK_APP_NAME = 'PHẦN MỀM QUẢN LÝ CÔNG VIỆC';

class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

// ------------------------------------------------------------------------------
// Tiện ích chung
// ------------------------------------------------------------------------------
const enc = new TextEncoder();

function cfg(env) {
  const siteRepo = env.SITE_REPO || 'sonbigcar/license';
  return {
    siteRepo,
    dataRepo: env.DATA_REPO || siteRepo,
    admins: String(env.ADMIN_USERNAMES || 'sonbigcar,admin,admin@doanson.com,doanson')
      .split(',').map(s => s.trim().toLowerCase()).filter(Boolean),
    origins: String(env.ALLOWED_ORIGINS || '*').split(',').map(s => s.trim()).filter(Boolean)
  };
}

function corsFor(request, env) {
  const { origins } = cfg(env);
  const origin = request.headers.get('Origin') || '';
  let allow = '*';
  if (!origins.includes('*')) allow = origins.includes(origin) ? origin : origins[0] || 'null';
  return {
    'Access-Control-Allow-Origin': allow,
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin'
  };
}

function json(data, status, cors) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
  });
}

function b64urlFromBytes(bytes) {
  let s = '';
  bytes.forEach(b => { s += String.fromCharCode(b); });
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlToString(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const bin = atob(s);
  const bytes = Uint8Array.from(bin, c => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}
function utf8ToB64(str) {
  const bytes = enc.encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 8192) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
  return btoa(bin);
}
function b64ToUtf8(b64) {
  const bin = atob(String(b64 || '').replace(/\s/g, ''));
  return new TextDecoder().decode(Uint8Array.from(bin, c => c.charCodeAt(0)));
}
function hex(buf) {
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}
function safeEqual(a, b) {
  a = String(a || ''); b = String(b || '');
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}
const norm = (s) => String(s || '').trim().toLowerCase();
const normKey = (s) => String(s || '').trim().toUpperCase();
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ------------------------------------------------------------------------------
// Phiên đăng nhập (HMAC-SHA256)
// ------------------------------------------------------------------------------
async function hmacKey(secret) {
  return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}
async function signSession(env, payload) {
  if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 32) throw new HttpError(500, 'SESSION_SECRET chưa được cấu hình (>= 32 ký tự)');
  const body = b64urlFromBytes(enc.encode(JSON.stringify({ ...payload, exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SEC })));
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(env.SESSION_SECRET), enc.encode(body));
  return body + '.' + b64urlFromBytes(new Uint8Array(sig));
}
async function readSession(request, env) {
  const h = request.headers.get('Authorization') || '';
  const m = h.match(/^Bearer\s+(.+)$/i);
  if (!m || !env.SESSION_SECRET) return null;
  const [body, sig] = m[1].split('.');
  if (!body || !sig) return null;
  try {
    const expected = await crypto.subtle.sign('HMAC', await hmacKey(env.SESSION_SECRET), enc.encode(body));
    if (!safeEqual(b64urlFromBytes(new Uint8Array(expected)), sig)) return null;
    const payload = JSON.parse(b64urlToString(body));
    if (!payload.exp || payload.exp < Date.now() / 1000) return null;
    return payload;
  } catch (e) {
    return null;
  }
}

// ------------------------------------------------------------------------------
// Mật khẩu (PBKDF2-SHA256)
// ------------------------------------------------------------------------------
async function hashPassword(password, saltHex) {
  const salt = saltHex || hex(crypto.getRandomValues(new Uint8Array(16)));
  const keyMat = await crypto.subtle.importKey('raw', enc.encode(String(password)), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(salt), iterations: PBKDF2_ITER }, keyMat, 256);
  return `pbkdf2$${PBKDF2_ITER}$${salt}$${hex(bits)}`;
}
async function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2') return false;
  const again = await hashPassword(password, parts[2]);
  return safeEqual(again, stored);
}

// ------------------------------------------------------------------------------
// GitHub
// ------------------------------------------------------------------------------
async function gh(env, repoFull, apiPath, init = {}) {
  if (!env.GITHUB_TOKEN) throw new HttpError(500, 'GITHUB_TOKEN chưa được cấu hình trên Worker');
  const url = `https://api.github.com/repos/${repoFull}/${apiPath}`;
  return fetch(url, {
    ...init,
    headers: {
      'Authorization': `Bearer ${env.GITHUB_TOKEN}`,
      'Accept': 'application/vnd.github+json',
      'User-Agent': 'revit-store-hub-worker',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(init.body ? { 'Content-Type': 'application/json' } : {})
    }
  });
}

async function readJsonFile(env, repo, path) {
  const res = await gh(env, repo, `contents/${path}?ref=main&t=${Date.now()}`);
  if (res.status === 404) return { data: null, sha: null };
  if (!res.ok) throw new HttpError(502, `Không đọc được ${path} (GitHub ${res.status})`);
  const file = await res.json();
  let data;
  try { data = JSON.parse(b64ToUtf8(file.content)); } catch (e) { throw new HttpError(502, `Giải mã ${path} thất bại`); }
  return { data, sha: file.sha };
}

/** Đọc → sửa → ghi vault với khóa lạc quan (SHA) và thử lại khi xung đột. */
async function mutateVault(env, message, mutator) {
  const { dataRepo } = cfg(env);
  let lastStatus = 0;
  for (let attempt = 1; attempt <= 5; attempt++) {
    const { data, sha } = await readJsonFile(env, dataRepo, VAULT_PATH);
    const vault = (data && typeof data === 'object' && !Array.isArray(data)) ? data : {};
    if (data && (typeof data !== 'object' || Array.isArray(data))) throw new HttpError(502, 'Vault không hợp lệ');
    const result = await mutator(vault);
    if (!result || !result.changed) return result || {};
    const body = { message, content: utf8ToB64(JSON.stringify(vault, null, 2)), branch: 'main' };
    if (sha) body.sha = sha;
    const put = await gh(env, dataRepo, `contents/${VAULT_PATH}`, { method: 'PUT', body: JSON.stringify(body) });
    if (put.ok) return result;
    lastStatus = put.status;
    if (put.status === 409 || put.status === 422 || put.status >= 500) {
      await sleep(300 * attempt + Math.random() * 400);
      continue;
    }
    break;
  }
  throw new HttpError(503, `Không ghi được vault (GitHub ${lastStatus}), vui lòng thử lại`);
}

// ------------------------------------------------------------------------------
// Issues (tài khoản / đơn hàng / yêu cầu)
// ------------------------------------------------------------------------------
const BLOCKS = {
  account: ['<!-- ACCOUNT_DATA_JSON_START -->', '<!-- ACCOUNT_DATA_JSON_END -->'],
  order: ['<!-- ORDER_DATA_JSON_START -->', '<!-- ORDER_DATA_JSON_END -->'],
  request: ['<!-- REQUEST_DATA_JSON_START -->', '<!-- REQUEST_DATA_JSON_END -->']
};

function issueKind(title) {
  const t = String(title || '');
  if (t.startsWith('[ACCOUNT')) return 'account';
  if (t.startsWith('[ORDER')) return 'order';
  if (/^\[(REQUEST|YÊU CẦU|CUSTOM)/i.test(t) || t.includes('REQUEST')) return 'request';
  return 'other';
}
function readBlock(body, kind) {
  const b = BLOCKS[kind];
  if (!b || !body) return null;
  const i = body.indexOf(b[0]);
  const j = body.indexOf(b[1], i + 1);
  if (i < 0 || j < 0) return null;
  try { return JSON.parse(body.slice(i + b[0].length, j)); } catch (e) { return null; }
}
function writeBlock(body, kind, obj) {
  const b = BLOCKS[kind];
  const block = b[0] + JSON.stringify(obj) + b[1];
  const i = body ? body.indexOf(b[0]) : -1;
  const j = i >= 0 ? body.indexOf(b[1], i + 1) : -1;
  if (i < 0 || j < 0) return (body || '') + '\n' + block;
  return body.slice(0, i) + block + body.slice(j + b[1].length);
}
function stripSecrets(acc) {
  if (!acc || typeof acc !== 'object') return acc;
  const { password, password_hash, ...rest } = acc;
  return rest;
}
function sanitizeIssue(issue) {
  if (!issue || issueKind(issue.title) !== 'account') return issue;
  const acc = readBlock(issue.body, 'account');
  if (!acc) return issue;
  return { ...issue, body: writeBlock(issue.body, 'account', stripSecrets(acc)) };
}
function ownsIssue(issue, email) {
  const kind = issueKind(issue.title);
  const data = readBlock(issue.body, kind);
  if (!data || !email) return false;
  if (kind === 'account') return norm(data.email) === email;
  if (kind === 'order') return norm(data.user_email) === email;
  if (kind === 'request') return norm(data.contact_email) === email;
  return false;
}

async function listAllIssues(env) {
  const { dataRepo } = cfg(env);
  const all = [];
  for (let page = 1; page <= 10; page++) {
    const res = await gh(env, dataRepo, `issues?state=all&per_page=100&page=${page}`);
    if (!res.ok) throw new HttpError(502, `Không đọc được danh sách (GitHub ${res.status})`);
    const batch = await res.json();
    all.push(...batch.filter(i => !i.pull_request));
    if (batch.length < 100) break;
  }
  return all;
}

async function findAccountIssue(env, identifier) {
  const id = norm(identifier);
  const issues = await listAllIssues(env);
  for (const issue of issues) {
    if (issueKind(issue.title) !== 'account' || issue.state === 'closed') continue;
    const acc = readBlock(issue.body, 'account');
    if (acc && (norm(acc.email) === id || norm(acc.username) === id)) return { issue, acc };
  }
  return null;
}

/** Chuẩn hóa mật khẩu trong JSON tài khoản: không bao giờ lưu mật khẩu dạng chữ thường. */
async function secureAccountJson(incoming, existing) {
  const out = { ...incoming };
  if (incoming.password) {
    out.password_hash = await hashPassword(incoming.password);
  } else if (existing && existing.password_hash) {
    out.password_hash = existing.password_hash;
  } else if (existing && existing.password) {
    out.password_hash = await hashPassword(existing.password);
  }
  delete out.password;
  return out;
}

// ------------------------------------------------------------------------------
// Luật cho phép khách hàng (không phải admin) sửa issue
// ------------------------------------------------------------------------------
function customerOrderPatch(existing, incoming) {
  const merged = { ...existing };
  // Khách chỉ được: báo đã chuyển khoản, hủy đơn đang chờ, lưu license key sau khi Admin đã duyệt
  if (existing.status !== 'paid') {
    if (['cancelled', 'pending', 'waiting_confirmation', 'notified', 'pending_verification'].includes(incoming.status)) {
      merged.status = incoming.status;
    }
    if (incoming.notified_at) merged.notified_at = incoming.notified_at;
    if (incoming.transfer_content) merged.transfer_content = incoming.transfer_content;
    if (incoming.customer_note !== undefined) merged.customer_note = incoming.customer_note;
  } else if (Array.isArray(incoming.licenses) && !(Array.isArray(existing.licenses) && existing.licenses.length)) {
    merged.licenses = incoming.licenses;
  }
  merged.updated_at = new Date().toISOString();
  return merged;
}

// ------------------------------------------------------------------------------
// Proxy GitHub có kiểm soát quyền: /api/v2/gh/contents/... và /api/v2/gh/issues...
// ------------------------------------------------------------------------------
async function handleGhProxy(request, env, url, session, cors) {
  const { siteRepo, dataRepo } = cfg(env);
  const isAdmin = session && session.role === 'admin';
  const email = session && session.role === 'customer' ? norm(session.sub) : null;
  const method = request.method.toUpperCase();
  const sub = url.pathname.replace(/^\/api\/v2\/gh\//, '');
  const qs = new URLSearchParams(url.search);
  qs.delete('t'); qs.delete('_bust');
  const qsStr = qs.toString() ? '?' + qs.toString() : '';

  // ---------------- CONTENTS ----------------
  if (sub.startsWith('contents/')) {
    const filePath = decodeURIComponent(sub.slice('contents/'.length));
    if (filePath.includes('..')) throw new HttpError(400, 'Đường dẫn không hợp lệ');
    const sensitive = SENSITIVE_FILE_RE.test(filePath);
    const repo = sensitive ? dataRepo : siteRepo;

    if (method === 'GET') {
      if (sensitive && !isAdmin) throw new HttpError(403, 'Chỉ Admin được đọc dữ liệu này');
    } else if (['PUT', 'DELETE'].includes(method)) {
      if (!isAdmin) throw new HttpError(403, 'Chỉ Admin được ghi dữ liệu');
    } else {
      throw new HttpError(405, 'Phương thức không hỗ trợ');
    }
    const body = method === 'GET' ? undefined : await request.text();
    const res = await gh(env, repo, `contents/${encodeURI(filePath)}${qsStr}`, { method, body });
    return new Response(res.body, { status: res.status, headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
  }

  // ---------------- ISSUES ----------------
  const m = sub.match(/^issues(?:\/(\d+))?$/);
  if (!m) throw new HttpError(404, 'Không hỗ trợ đường dẫn này');
  const issueNo = m[1] ? Number(m[1]) : null;

  // Danh sách
  if (!issueNo && method === 'GET') {
    const issues = await listAllIssues(env);
    const visible = isAdmin ? issues : (email ? issues.filter(i => ownsIssue(i, email)) : []);
    return json(visible.map(sanitizeIssue), 200, cors);
  }

  // Tạo mới
  if (!issueNo && method === 'POST') {
    const payload = await request.json().catch(() => ({}));
    const kind = issueKind(payload.title);
    let body = String(payload.body || '');
    let title = String(payload.title || '').slice(0, 250);

    if (kind === 'account') {
      const acc = readBlock(body, 'account');
      if (!acc || !acc.email) throw new HttpError(400, 'Thiếu dữ liệu tài khoản');
      if (!isAdmin) {
        acc.role = 'customer';
        acc.status = 'active';
        title = title.replace(/\[(admin|customer)\]\s*$/i, '[customer]');
        body = body.replace(/(Phân quyền:\*\*\s*`)[^`]*`/, '$1customer`');
      }
      const dup = await findAccountIssue(env, acc.email);
      if (dup) throw new HttpError(409, 'Email này đã được đăng ký');
      if (acc.username) {
        const dupU = await findAccountIssue(env, acc.username);
        if (dupU) throw new HttpError(409, 'Tên đăng nhập đã tồn tại');
      }
      body = writeBlock(body, 'account', await secureAccountJson(acc, null));
    } else if (kind === 'order') {
      const order = readBlock(body, 'order');
      if (!order) throw new HttpError(400, 'Thiếu dữ liệu đơn hàng');
      if (!isAdmin) {
        if (email && norm(order.user_email) !== email) throw new HttpError(403, 'Không thể tạo đơn cho người khác');
        order.status = 'pending';
        delete order.paid_at; delete order.licenses; delete order.payment_reference;
        body = writeBlock(body, 'order', order);
        title = title.replace(/\(([^)]*)\)\s*$/, '(pending)');
      }
    } else if (kind !== 'request' && !isAdmin) {
      throw new HttpError(403, 'Không được phép tạo mục này');
    }

    const res = await gh(env, dataRepo, 'issues', { method: 'POST', body: JSON.stringify({ title, body, labels: payload.labels }) });
    const data = await res.json().catch(() => ({}));
    return json(sanitizeIssue(data), res.status, cors);
  }

  // Một issue cụ thể
  if (issueNo) {
    const curRes = await gh(env, dataRepo, `issues/${issueNo}`);
    if (!curRes.ok) throw new HttpError(curRes.status === 404 ? 404 : 502, 'Không tìm thấy dữ liệu');
    const current = await curRes.json();
    const kind = issueKind(current.title);

    if (method === 'GET') {
      if (!isAdmin && !(email && ownsIssue(current, email))) throw new HttpError(403, 'Không có quyền xem');
      return json(sanitizeIssue(current), 200, cors);
    }

    if (method === 'PATCH') {
      const payload = await request.json().catch(() => ({}));
      const patch = {};
      if (isAdmin) {
        if (payload.title !== undefined) patch.title = payload.title;
        if (payload.state !== undefined) patch.state = payload.state;
        if (payload.state_reason !== undefined) patch.state_reason = payload.state_reason;
        if (payload.body !== undefined) {
          patch.body = payload.body;
          if (kind === 'account') {
            const inc = readBlock(payload.body, 'account');
            if (inc) patch.body = writeBlock(payload.body, 'account', await secureAccountJson(inc, readBlock(current.body, 'account')));
          }
        }
      } else {
        if (!email || !ownsIssue(current, email)) throw new HttpError(403, 'Không có quyền sửa');
        if (kind === 'account') {
          const existing = readBlock(current.body, 'account') || {};
          const inc = readBlock(String(payload.body || ''), 'account') || {};
          const merged = await secureAccountJson({
            ...existing, ...inc,
            email: existing.email, role: existing.role || 'customer', status: existing.status || 'active',
            password: inc.password || undefined
          }, existing);
          patch.body = writeBlock(current.body, 'account', merged);
        } else if (kind === 'order') {
          const existing = readBlock(current.body, 'order') || {};
          const inc = readBlock(String(payload.body || ''), 'order') || {};
          const merged = customerOrderPatch(existing, inc);
          patch.body = writeBlock(current.body, 'order', merged);
          if (merged.status !== existing.status) patch.title = current.title.replace(/\(([^)]*)\)\s*$/, `(${merged.status})`);
        } else {
          throw new HttpError(403, 'Không có quyền sửa');
        }
      }
      const res = await gh(env, dataRepo, `issues/${issueNo}`, { method: 'PATCH', body: JSON.stringify(patch) });
      const data = await res.json().catch(() => ({}));
      return json(sanitizeIssue(data), res.status, cors);
    }
  }
  throw new HttpError(405, 'Phương thức không hỗ trợ');
}

// ------------------------------------------------------------------------------
// Đăng nhập
// ------------------------------------------------------------------------------
async function handleLogin(request, env, cors) {
  const { identifier, password } = await request.json().catch(() => ({}));
  const id = norm(identifier);
  const pass = String(password || '');
  if (!id || !pass) throw new HttpError(400, 'Vui lòng nhập tài khoản và mật khẩu');
  const { admins } = cfg(env);

  if (admins.includes(id)) {
    if (!env.ADMIN_PASSWORD) throw new HttpError(500, 'ADMIN_PASSWORD chưa được cấu hình trên Worker');
    if (!safeEqual(pass, env.ADMIN_PASSWORD)) {
      await sleep(800);
      throw new HttpError(401, 'Mật khẩu quản trị viên không chính xác');
    }
    const account = {
      id: 'acc-admin-01', username: id, email: env.ADMIN_EMAIL || 'admin@doanson.com',
      full_name: env.ADMIN_FULL_NAME || 'Quản trị viên', role: 'admin', status: 'active'
    };
    return json({ success: true, token: await signSession(env, { role: 'admin', sub: id }), account }, 200, cors);
  }

  const found = await findAccountIssue(env, id);
  if (!found) {
    await sleep(500);
    throw new HttpError(401, 'Tài khoản chưa được đăng ký hoặc mật khẩu không đúng');
  }
  const { issue, acc } = found;
  let ok = false;
  if (acc.password_hash) ok = await verifyPassword(pass, acc.password_hash);
  else if (acc.password) {
    ok = safeEqual(pass, acc.password);
    if (ok) {
      // Nâng cấp mật khẩu cũ (chữ thường) sang dạng băm
      const upgraded = await secureAccountJson({ ...acc, password: pass }, acc);
      await gh(env, cfg(env).dataRepo, `issues/${issue.number}`, { method: 'PATCH', body: JSON.stringify({ body: writeBlock(issue.body, 'account', upgraded) }) });
    }
  }
  if (!ok) {
    await sleep(500);
    throw new HttpError(401, 'Tài khoản chưa được đăng ký hoặc mật khẩu không đúng');
  }
  if (acc.status === 'suspended') throw new HttpError(403, 'Tài khoản này đã bị tạm khóa. Vui lòng liên hệ ban quản trị.');
  if (acc.role === 'admin') throw new HttpError(403, 'Tài khoản admin phải đăng nhập bằng tên quản trị');

  const account = { ...stripSecrets(acc), github_issue_number: issue.number, role: 'customer' };
  const token = await signSession(env, { role: 'customer', sub: norm(acc.email) });
  return json({ success: true, token, account }, 200, cors);
}

// ------------------------------------------------------------------------------
// Giấy phép cho MyWork / Revit add-in (mã key chính là "mật khẩu")
// ------------------------------------------------------------------------------
const LOCKED_STATES = ['locked', 'inactive', 'suspended', 'disabled', 'blocked'];
const isLockedStatus = (s) => LOCKED_STATES.includes(norm(s));

function publicEntry(key, entry) {
  if (!entry) return null;
  const { user_email, user_id, order_id, ...rest } = entry;
  return { license_key: key, ...rest };
}

async function handleLicenseGet(request, env, cors) {
  const { license_key } = await request.json().catch(() => ({}));
  const key = normKey(license_key);
  if (!key) throw new HttpError(400, 'Thiếu mã key');
  const { data } = await readJsonFile(env, cfg(env).dataRepo, VAULT_PATH);
  const vault = data || {};
  const realKey = Object.keys(vault).find(k => normKey(k) === key);
  if (!realKey || !vault[realKey] || vault[realKey].status === 'deleted') {
    await sleep(300);
    return json({ found: false, code: 'KEY_NOT_FOUND' }, 404, cors);
  }
  return json({ found: true, entry: publicEntry(realKey, vault[realKey]) }, 200, cors);
}

async function handleLicenseRegister(request, env, cors) {
  const p = await request.json().catch(() => ({}));
  const key = normKey(p.license_key);
  const mode = p.mode === 'task' ? 'task' : 'revit';
  const machineId = String(p.machine_id || '').trim();
  const username = String(p.username || '').trim();
  if (!key) throw new HttpError(400, 'Thiếu mã key');
  if (mode === 'revit' && !machineId) throw new HttpError(400, 'Thiếu mã máy');
  if (mode === 'task' && !username) throw new HttpError(400, 'Thiếu tên tài khoản');

  const result = await mutateVault(env, `${mode === 'task' ? 'MyWork' : 'Revit add-in'} register ${key}`, async (vault) => {
    const realKey = Object.keys(vault).find(k => normKey(k) === key);
    const entry = realKey ? vault[realKey] : null;
    if (!entry || entry.status === 'deleted') return { code: 'KEY_NOT_FOUND', status: 404 };
    if (isLockedStatus(entry.status) || entry.is_locked === true || entry.locked === true || entry.is_active === false) {
      return { code: 'KEY_LOCKED', status: 403, entry: publicEntry(realKey, entry) };
    }
    if (entry.expiry_date && Date.parse(entry.expiry_date) < Date.now()) {
      return { code: 'EXPIRED', status: 403, entry: publicEntry(realKey, entry) };
    }
    if (machineId && Array.isArray(entry.blocked_machines) && entry.blocked_machines.some(b => norm(b) === norm(machineId))) {
      return { code: 'MACHINE_BLOCKED', status: 403, entry: publicEntry(realKey, entry) };
    }

    const accounts = Array.isArray(entry.registered_accounts) ? entry.registered_accounts : [];
    const matchIdx = accounts.findIndex(a => mode === 'task'
      ? norm(a.username) === norm(username)
      : norm(a.machineId || a.machine_id || a.hwid) === norm(machineId));
    const now = new Date().toISOString();

    if (matchIdx >= 0) {
      const acc = accounts[matchIdx];
      if (isLockedStatus(acc.status) || acc.is_locked === true || acc.locked === true || acc.is_active === false) {
        return { code: 'ACCOUNT_LOCKED', status: 403, entry: publicEntry(realKey, entry) };
      }
      const last = Date.parse(acc.lastActive || acc.last_checked_at || '') || 0;
      const nameChanged = p.full_name && p.full_name !== acc.fullName && !/^(DS-TASK-|REVIT-TASK-)/i.test(p.full_name);
      if (Date.now() - last < HEARTBEAT_MIN_INTERVAL_MS && !nameChanged) {
        return { code: 'OK', status: 200, existing: true, entry: publicEntry(realKey, entry) };
      }
      accounts[matchIdx] = {
        ...acc,
        lastActive: now, last_checked_at: now, status: 'Active',
        app: p.app || acc.app,
        ...(nameChanged ? { fullName: p.full_name } : {}),
        ...(p.machine_name ? { machine_name: p.machine_name } : {}),
        ...(p.revit_version ? { revit_version: p.revit_version } : {})
      };
      entry.registered_accounts = accounts;
      entry.updated_at = now;
      return { changed: true, code: 'OK', status: 200, existing: true, entry: publicEntry(realKey, entry) };
    }

    const maxM = Number(entry.max_machines || entry.max_accounts || 0);
    const maxA = Number(entry.max_accounts || entry.max_machines || 0);
    const limit = mode === 'task' ? Math.max(maxA || 50, maxM || 50, 50) : (maxM > 0 ? maxM : 3);
    if (accounts.length >= limit) {
      return { code: 'LIMIT_EXCEEDED', status: 403, limit, entry: publicEntry(realKey, entry) };
    }
    const newAcc = {
      username: username || p.machine_name || 'user',
      fullName: p.full_name || username || p.machine_name || 'PC-Workstation',
      machineId: machineId || ('HWID-' + Date.now()),
      machine_id: machineId || undefined,
      machine_name: p.machine_name || undefined,
      app: p.app || (mode === 'task' ? TASK_APP_NAME : 'Revit Add-in'),
      revit_version: p.revit_version || undefined,
      os_info: p.os_info || undefined,
      registeredAt: now, lastActive: now, last_checked_at: now,
      status: 'Active'
    };
    Object.keys(newAcc).forEach(k => newAcc[k] === undefined && delete newAcc[k]);
    accounts.push(newAcc);
    entry.registered_accounts = accounts;
    entry.updated_at = now;
    return { changed: true, code: 'OK', status: 200, existing: false, entry: publicEntry(realKey, entry) };
  });

  const { changed, status, ...rest } = result;
  return json({ success: rest.code === 'OK', ...rest }, status || 200, cors);
}

async function handleLicenseUnregister(request, env, cors) {
  const p = await request.json().catch(() => ({}));
  const key = normKey(p.license_key);
  const machineId = norm(p.machine_id);
  const username = norm(p.username);
  if (!key || (!machineId && !username)) throw new HttpError(400, 'Thiếu thông tin');
  const r = await mutateVault(env, `Unregister from ${key}`, async (vault) => {
    const realKey = Object.keys(vault).find(k => normKey(k) === key);
    if (!realKey) return { removed: false };
    const list = Array.isArray(vault[realKey].registered_accounts) ? vault[realKey].registered_accounts : [];
    const kept = list.filter(a => !((machineId && norm(a.machineId || a.machine_id || a.hwid) === machineId) || (username && norm(a.username) === username)));
    if (kept.length === list.length) return { removed: false };
    vault[realKey].registered_accounts = kept;
    vault[realKey].updated_at = new Date().toISOString();
    return { changed: true, removed: true };
  });
  return json({ success: true, removed: !!r.removed }, 200, cors);
}

/** Quản lý key từ MyWork: người giữ key được gỡ/khóa tài khoản trong key; đổi giới hạn/module/khóa key cần Admin. */
async function handleLicenseManage(request, env, session, cors) {
  const p = await request.json().catch(() => ({}));
  const key = normKey(p.license_key);
  const action = p.action;
  const isAdmin = session && session.role === 'admin';
  if (!key) throw new HttpError(400, 'Thiếu mã key');
  if (['lock-key', 'set-limit', 'set-modules'].includes(action) && !isAdmin) {
    throw new HttpError(403, 'Thao tác này chỉ Admin được thực hiện trên trang quản trị doanson.com');
  }
  const r = await mutateVault(env, `Manage ${key}: ${action}`, async (vault) => {
    const realKey = Object.keys(vault).find(k => normKey(k) === key);
    if (!realKey) return { code: 'KEY_NOT_FOUND' };
    const entry = vault[realKey];
    const list = Array.isArray(entry.registered_accounts) ? entry.registered_accounts : [];
    const u = norm(p.username);
    if (action === 'kick') {
      entry.registered_accounts = list.filter(a => norm(a.username) !== u && norm(a.fullName) !== u);
    } else if (action === 'lock-account') {
      const acc = list.find(a => norm(a.username) === u || norm(a.fullName) === u);
      if (!acc) return { code: 'ACCOUNT_NOT_FOUND' };
      acc.status = p.locked ? 'Locked' : 'Active';
      acc.is_locked = !!p.locked;
    } else if (action === 'lock-key') {
      entry.status = p.locked ? 'Locked' : 'active';
      entry.is_locked = !!p.locked;
    } else if (action === 'set-limit') {
      const n = parseInt(p.max_accounts, 10);
      if (!(n > 0)) throw new HttpError(400, 'Giới hạn không hợp lệ');
      entry.max_accounts = n;
    } else if (action === 'set-modules') {
      if (!Array.isArray(p.allowed_modules)) throw new HttpError(400, 'Danh sách module không hợp lệ');
      entry.allowed_modules = p.allowed_modules;
    } else {
      throw new HttpError(400, 'Thao tác không hợp lệ');
    }
    entry.updated_at = new Date().toISOString();
    return { changed: true, code: 'OK', entry: publicEntry(realKey, entry) };
  });
  return json({ success: r.code === 'OK', ...r, changed: undefined }, r.code === 'OK' ? 200 : 404, cors);
}

// ------------------------------------------------------------------------------
// Router
// ------------------------------------------------------------------------------
export async function handleV2(request, env) {
  const cors = corsFor(request, env);
  if (request.method === 'OPTIONS') return new Response(null, { headers: cors });
  const url = new URL(request.url);
  const path = url.pathname;
  try {
    const session = await readSession(request, env);

    if (path === '/api/v2/health') {
      // Chẩn đoán token (không bao giờ trả về nội dung token)
      const tok = String(env.GITHUB_TOKEN || '');
      const diag = {
        token_length: tok.length,
        token_prefix_ok: tok.startsWith('github_pat_') || tok.startsWith('ghp_'),
        token_has_whitespace: /\s/.test(tok),
        token_has_non_ascii: /[^\x20-\x7E]/.test(tok)
      };
      return json({ ok: true, github: Boolean(env.GITHUB_TOKEN), admin: Boolean(env.ADMIN_PASSWORD), session: Boolean(env.SESSION_SECRET), dataRepo: cfg(env).dataRepo !== cfg(env).siteRepo, diag }, 200, cors);
    }
    if (path === '/api/v2/auth/login' && request.method === 'POST') return await handleLogin(request, env, cors);
    if (path === '/api/v2/auth/me') {
      if (!session) throw new HttpError(401, 'Phiên đăng nhập đã hết hạn');
      return json({ role: session.role, sub: session.sub, exp: session.exp }, 200, cors);
    }
    if (path.startsWith('/api/v2/gh/')) return await handleGhProxy(request, env, url, session, cors);
    if (path === '/api/v2/license/get' && request.method === 'POST') return await handleLicenseGet(request, env, cors);
    if (path === '/api/v2/license/register' && request.method === 'POST') return await handleLicenseRegister(request, env, cors);
    if (path === '/api/v2/license/unregister' && request.method === 'POST') return await handleLicenseUnregister(request, env, cors);
    if (path === '/api/v2/license/manage' && request.method === 'POST') return await handleLicenseManage(request, env, session, cors);
    throw new HttpError(404, 'Không tìm thấy API');
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 500;
    return json({ success: false, error: err.message, message: err.message, ...(err.extra || {}) }, status, cors);
  }
}

/**
 * ĐƯỜNG KÍCH HOẠT CŨ (v1) — add-in bản cũ và bước dự phòng của add-in mới vẫn gọi các đường này.
 * Trước đây chúng chấp nhận MỌI key. Nay chuyển qua đúng logic kiểm tra kho giấy phép của v2,
 * rồi trả lời theo định dạng cũ để add-in hiểu được.
 */
const MODULE_NAMES = {
  'MEP-DUCT': 'Ống Gió (Duct Tools)', 'MEP-PIPE': 'Ống Nước (Pipe Tools)', 'MEP-SHEET': 'Bản Vẽ (Sheet Manager)',
  'MEP-FIRE': 'PCCC (Fire Protection)', 'MEP-ELEC': 'Điện (Electrical Tools)', 'MEP-AI': 'Trợ Lý AI & Family',
  'MEP-ALL': 'Toàn Bộ Công Cụ (All-in-One)'
};
const LEGACY_MESSAGES = {
  KEY_NOT_FOUND: 'Mã bản quyền không tồn tại trên hệ thống DoanSon. Vui lòng kiểm tra lại hoặc liên hệ Admin.',
  KEY_LOCKED: 'Mã bản quyền này đã bị TẠM KHÓA trên hệ thống. Vui lòng liên hệ Admin DoanSon.',
  EXPIRED: 'Mã bản quyền này đã hết hạn. Vui lòng gia hạn tại https://doanson.com/revit-store-hub/',
  MACHINE_BLOCKED: 'Máy tính này đã bị Quản trị viên chặn khỏi mã bản quyền.',
  ACCOUNT_LOCKED: 'Máy tính này đã bị khóa trên mã bản quyền.',
  LIMIT_EXCEEDED: 'Đã vượt quá số lượng máy cho phép của mã bản quyền này.'
};

export async function handleLegacyLicense(request, env, kind) {
  const cors = corsFor(request, env);
  const body = await request.json().catch(() => ({}));
  const key = normKey(body.license_key || body.LicenseKey);
  const machineId = String(body.machine_id || body.MachineId || '').trim();
  const fail = (code, status, extra = {}) => json({
    valid: false, Success: false, code, message: LEGACY_MESSAGES[code] || 'Không xác thực được bản quyền.', Message: LEGACY_MESSAGES[code], ...extra
  }, status, cors);
  if (!key) return fail('MISSING_PARAMS', 400, { message: 'Thiếu License Key' });

  let r;
  if (kind === 'heartbeat') {
    // Chỉ kiểm tra trạng thái, không ghi
    const sub = new Request('https://internal/api/v2/license/get', { method: 'POST', body: JSON.stringify({ license_key: key }) });
    r = await handleV2(sub, env);
  } else {
    if (!machineId) return fail('MISSING_PARAMS', 400, { message: 'Thiếu mã máy (Machine ID)' });
    const sub = new Request('https://internal/api/v2/license/register', {
      method: 'POST',
      body: JSON.stringify({
        license_key: key, mode: 'revit', machine_id: machineId,
        machine_name: body.machine_name || body.MachineName, username: body.username || body.Username,
        full_name: body.fullName || body.full_name, revit_version: body.revit_version, os_info: body.os_info,
        app: body.app || 'Revit Add-in'
      })
    });
    r = await handleV2(sub, env);
  }
  const data = await r.json().catch(() => ({}));
  const entry = data.entry;
  if (r.status >= 500) return json({ valid: false, Success: false, code: 'SERVER_ERROR', message: data.message || 'Máy chủ bản quyền đang bận' }, 503, cors);
  if (!entry) return fail(data.code || 'KEY_NOT_FOUND', 404);

  if (kind === 'heartbeat') {
    if (isLockedStatus(entry.status) || entry.is_locked === true) return fail('KEY_LOCKED', 403);
    if (entry.expiry_date && Date.parse(entry.expiry_date) < Date.now()) return fail('EXPIRED', 403);
    if (machineId && Array.isArray(entry.blocked_machines) && entry.blocked_machines.some(b => norm(b) === norm(machineId))) return fail('MACHINE_BLOCKED', 403);
  } else if (data.code !== 'OK') {
    return fail(data.code || 'ERROR', 403);
  }

  const mods = Array.isArray(entry.allowed_modules) ? entry.allowed_modules : [];
  const display = entry.plan_name || mods.map(m => MODULE_NAMES[m] || m).join(' + ') || 'DS Tools';
  const token = 'CF_TOKEN_' + b64urlFromBytes(crypto.getRandomValues(new Uint8Array(18)));
  return json({
    valid: true, Success: true, code: kind === 'heartbeat' ? 'HEARTBEAT_OK' : 'ACTIVATED',
    license_key: entry.license_key, LicenseKey: entry.license_key,
    allowed_modules: mods, AllowedModules: mods,
    modules_display: display, ModulesDisplay: display, ProductName: display,
    CustomerName: entry.user_name || 'Khách hàng DoanSon', customer_name: entry.user_name || 'Khách hàng DoanSon',
    ExpiryDate: entry.expiry_date, expiry_date: entry.expiry_date,
    max_machines: entry.max_machines, Token: token, token,
    message: 'Kích hoạt thành công', Message: 'Kích hoạt thành công'
  }, 200, cors);
}

export { readSession };
