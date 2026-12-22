// 露水信箱 DewMail — D1 数据访问层（Cloudflare Workers）
// API 无关；被 src/index.js 的 fetch / email 处理器调用。

export const MIN_TTL = 5;
export const MAX_TTL = 86400;

export class StoreError extends Error {
  constructor(code) {
    super(code);
    this.name = 'StoreError';
    this.code = code;
  }
}

const ADJECTIVES = [
  'mint', 'fern', 'opal', 'plum', 'sage', 'iris', 'pearl', 'cove', 'lime', 'dew',
  'amber', 'cocoa', 'lilac', 'mango', 'olive', 'peach', 'rain', 'silk', 'tide', 'wren',
];
const CODE_CHARS = 'abcdefghjkmnpqrstuvwxyz23456789';
const ROLES = ['主力', '备用', '观察中'];
const LOCAL_RE = /^[a-z0-9][a-z0-9_-]{2,29}$/;
const DOMAIN_RE = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

function randomLocal() {
  const buf = new Uint8Array(4);
  crypto.getRandomValues(buf);
  let suffix = '';
  for (let i = 0; i < 4; i += 1) suffix += CODE_CHARS[buf[i] % CODE_CHARS.length];
  const adj = ADJECTIVES[Math.floor(Math.random() * ADJECTIVES.length)];
  return `${adj}-${suffix}`;
}

function randomToken() {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function rowToDomain(row) {
  return {
    name: row.name,
    role: row.role || '备用',
    enabled: !!row.enabled,
    mx: !!row.mx,
    spf: !!row.spf,
    dkim: !!row.dkim,
    dmarc: !!row.dmarc,
  };
}

export function domainStatus(d) {
  if (!d.enabled) return '停用';
  if (!(d.mx && d.spf && d.dkim && d.dmarc)) return '观察';
  return '正常';
}

// ---------------------------------------------------------------------------
// 域名池
// ---------------------------------------------------------------------------

let seeded = false;

export async function ensureSeed(env) {
  if (seeded) return;
  const marker = await env.DB.prepare("SELECT value FROM meta WHERE key='seeded_domains'").first();
  if (!marker) {
    const name = String(env.DEFAULT_DOMAIN || '').trim().toLowerCase();
    const stmts = [
      env.DB.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('seeded_domains', ?)").bind(String(Date.now())),
    ];
    if (name) {
      stmts.unshift(env.DB.prepare(
        'INSERT OR IGNORE INTO domains (name, role, enabled, mx, spf, dkim, dmarc, created_at) VALUES (?,?,1,1,1,1,1,?)',
      ).bind(name, '主力', Date.now()));
    }
    await env.DB.batch(stmts);
  }
  seeded = true;
}

export async function listDomains(env) {
  const res = await env.DB.prepare('SELECT * FROM domains ORDER BY created_at, name').all();
  return (res.results || []).map(rowToDomain);
}

export async function enabledDomainNames(env) {
  const res = await env.DB.prepare('SELECT name FROM domains WHERE enabled=1 ORDER BY created_at, name').all();
  return (res.results || []).map((r) => r.name);
}

// ---------------------------------------------------------------------------
// 邮箱
// ---------------------------------------------------------------------------

async function mailboxDict(env, row) {
  if (!row) return null;
  const domains = row.mode === 'shared' ? await enabledDomainNames(env) : [row.domain];
  return {
    token: row.token,
    mode: row.mode,
    local: row.local,
    domain: row.domain,
    domains,
    addresses: domains.map((d) => `${row.local}@${d}`),
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

async function localTaken(env, local, mode, domain, excludeToken = null) {
  let sql = 'SELECT mode, domain FROM mailboxes WHERE local=? AND expires_at>?';
  const args = [local, Date.now()];
  if (excludeToken) {
    sql += ' AND token<>?';
    args.push(excludeToken);
  }
  const res = await env.DB.prepare(sql).bind(...args).all();
  for (const r of res.results || []) {
    if (mode === 'shared' || r.mode === 'shared' || r.domain === domain) return true;
  }
  return false;
}

export async function cleanupExpired(env) {
  const expired = await env.DB.prepare('SELECT id FROM mailboxes WHERE expires_at<=?').bind(Date.now()).all();
  const ids = (expired.results || []).map((r) => r.id);
  if (!ids.length) return 0;
  const stmts = [];
  for (const id of ids) {
    stmts.push(env.DB.prepare('DELETE FROM messages WHERE mailbox_id=?').bind(id));
    stmts.push(env.DB.prepare('DELETE FROM mailboxes WHERE id=?').bind(id));
  }
  await env.DB.batch(stmts);
  return ids.length;
}

export async function createMailbox(env, { mode = 'separate', domain = null, local = null, ttl = null } = {}) {
  mode = String(mode || 'separate').trim().toLowerCase();
  if (mode !== 'separate' && mode !== 'shared') throw new StoreError('bad_mode');

  let ttlNum;
  if (ttl === null || ttl === undefined || ttl === '') ttlNum = Number(env.DEFAULT_TTL || 600);
  else ttlNum = Number(ttl);
  if (!Number.isFinite(ttlNum) || !Number.isInteger(ttlNum) || ttlNum < MIN_TTL || ttlNum > MAX_TTL) {
    throw new StoreError('bad_ttl');
  }

  const enabled = await enabledDomainNames(env);
  if (mode === 'separate') {
    domain = String(domain || '').trim().toLowerCase();
    if (!enabled.includes(domain)) throw new StoreError('bad_domain');
  } else {
    domain = null;
    if (!enabled.length) throw new StoreError('no_domains');
  }

  const want = String(local || '').trim().toLowerCase();
  if (want && !LOCAL_RE.test(want)) throw new StoreError('bad_local');

  await cleanupExpired(env);

  let chosen = want;
  if (chosen) {
    if (await localTaken(env, chosen, mode, domain)) throw new StoreError('local_taken');
  } else {
    chosen = null;
    for (let i = 0; i < 24; i += 1) {
      const cand = randomLocal();
      if (!(await localTaken(env, cand, mode, domain))) {
        chosen = cand;
        break;
      }
    }
    if (!chosen) throw new StoreError('local_taken');
  }

  const now = Date.now();
  const token = randomToken();
  await env.DB.prepare(
    'INSERT INTO mailboxes (token, mode, local, domain, created_at, expires_at) VALUES (?,?,?,?,?,?)',
  ).bind(token, mode, chosen, domain, now, now + ttlNum * 1000).run();

  const row = await env.DB.prepare('SELECT * FROM mailboxes WHERE token=?').bind(token).first();
  const data = await mailboxDict(env, row);
  data.ttlSeconds = ttlNum;
  return data;
}

export async function getMailbox(env, token, withMessages = false) {
  const row = await env.DB.prepare('SELECT * FROM mailboxes WHERE token=? AND expires_at>?').bind(token, Date.now()).first();
  if (!row) return null;
  const data = await mailboxDict(env, row);
  if (withMessages) {
    const msgs = await env.DB.prepare(
      'SELECT * FROM messages WHERE mailbox_id=? ORDER BY received_at DESC, id DESC',
    ).bind(row.id).all();
    data.messages = (msgs.results || []).map(msgBrief);
  }
  return data;
}

export async function rotateMailbox(env, token, local = null) {
  const now = Date.now();
  const old = await env.DB.prepare('SELECT * FROM mailboxes WHERE token=? AND expires_at>?').bind(token, now).first();
  if (!old) return null;
  const oldTtl = Math.max(MIN_TTL, Math.min(MAX_TTL, Math.round((old.expires_at - old.created_at) / 1000)));
  const want = String(local || '').trim().toLowerCase() || null;
  if (want && !LOCAL_RE.test(want)) throw new StoreError('bad_local');
  if (want && (await localTaken(env, want, old.mode, old.domain, token))) throw new StoreError('local_taken');
  await env.DB.batch([
    env.DB.prepare('DELETE FROM messages WHERE mailbox_id=?').bind(old.id),
    env.DB.prepare('DELETE FROM mailboxes WHERE id=?').bind(old.id),
  ]);
  return createMailbox(env, { mode: old.mode, domain: old.domain, local: want, ttl: oldTtl });
}

export async function deleteMailbox(env, token) {
  const row = await env.DB.prepare('SELECT id FROM mailboxes WHERE token=?').bind(token).first();
  if (!row) return false;
  await env.DB.batch([
    env.DB.prepare('DELETE FROM messages WHERE mailbox_id=?').bind(row.id),
    env.DB.prepare('DELETE FROM mailboxes WHERE id=?').bind(row.id),
  ]);
  return true;
}

// ---------------------------------------------------------------------------
// 邮件
// ---------------------------------------------------------------------------

function msgBrief(row) {
  return {
    id: row.id,
    senderName: row.sender_name,
    senderAddr: row.sender_addr,
    subject: row.subject,
    preview: String(row.body_text || '').replace(/\s+/g, ' ').trim().slice(0, 90),
    toDomain: row.to_domain,
    receivedAt: row.received_at,
    read: !!row.read,
    hasCode: !!row.code,
  };
}

function msgFull(row) {
  return {
    id: row.id,
    senderName: row.sender_name,
    senderAddr: row.sender_addr,
    subject: row.subject,
    toDomain: row.to_domain,
    receivedAt: row.received_at,
    bodyText: row.body_text,
    bodyHtml: row.body_html,
    code: row.code,
    raw: row.raw,
    read: true,
  };
}

export async function getMessage(env, token, messageId) {
  const now = Date.now();
  const box = await env.DB.prepare('SELECT * FROM mailboxes WHERE token=? AND expires_at>?').bind(token, now).first();
  if (!box) return null;
  const row = await env.DB.prepare('SELECT * FROM messages WHERE id=? AND mailbox_id=?').bind(messageId, box.id).first();
  if (!row) return null;
  if (!row.read) {
    await env.DB.prepare('UPDATE messages SET read=1 WHERE id=?').bind(messageId).run();
  }
  return msgFull(row);
}

// ---------------------------------------------------------------------------
// 收信（HTTP inbound / Email Routing / 演示邮件 共用）
// ---------------------------------------------------------------------------

export function extractCode(text) {
  if (!text) return null;
  if (!/code|验证码|校验码|otp|passcode|verification/i.test(text)) return null;
  const m = text.match(/(?<!\d)(\d{3})[ -]?(\d{3})(?!\d)/);
  if (m) return `${m[1]} ${m[2]}`;
  const m2 = text.match(/(?<!\d)(\d{4,8})(?!\d)/);
  return m2 ? m2[1] : null;
}

export function splitSender(sender) {
  const s = String(sender || '').trim();
  let name = '';
  let addr = '';
  const m = s.match(/^\s*(.*?)\s*<([^<>]+)>\s*$/);
  if (m) {
    name = m[1].replace(/^"|"$/g, '').trim();
    addr = m[2].trim();
  } else if (s.includes('@')) {
    addr = s;
  }
  addr = addr.toLowerCase().slice(0, 120);
  if (!name) name = addr.split('@')[0] || '';
  return [name.slice(0, 80), addr];
}

async function logEvent(env, kind, detail, domain = '') {
  await env.DB.prepare('INSERT INTO events (kind, detail, domain, created_at) VALUES (?,?,?,?)')
    .bind(kind, String(detail).slice(0, 300), String(domain).slice(0, 120), Date.now()).run();
}

export async function resolveRecipient(env, local, domain) {
  const enabled = await enabledDomainNames(env);
  if (!enabled.includes(domain)) return null;
  const now = Date.now();
  const sep = await env.DB.prepare(
    "SELECT * FROM mailboxes WHERE mode='separate' AND local=? AND domain=? AND expires_at>? ORDER BY id DESC LIMIT 1",
  ).bind(local, domain, now).first();
  if (sep) return sep;
  return env.DB.prepare(
    "SELECT * FROM mailboxes WHERE mode='shared' AND local=? AND expires_at>? ORDER BY id DESC LIMIT 1",
  ).bind(local, now).first();
}

export async function ingestMessage(env, payload) {
  const to = String(payload.to || '').trim().toLowerCase();
  if (to.split('@').length !== 2) return { id: null, error: 'bad_recipient' };
  const [local, domain] = to.split('@');
  if (!local || !domain) return { id: null, error: 'bad_recipient' };
  const box = await resolveRecipient(env, local, domain);
  if (!box) return { id: null, error: 'no_mailbox' };

  const [senderName, senderAddr] = splitSender(payload.sender);
  const text = String(payload.text || '').trim();
  const subject = (String(payload.subject || '').trim() || '(无主题)').slice(0, 300);
  const html = payload.html ? String(payload.html).slice(0, 500000) : null;
  const raw = payload.raw ? String(payload.raw).slice(0, 200000) : null;
  const code = extractCode(text);

  const res = await env.DB.prepare(
    'INSERT INTO messages (mailbox_id, sender_name, sender_addr, to_domain, subject, body_text, body_html, code, raw, received_at, read) '
    + 'VALUES (?,?,?,?,?,?,?,?,?,?,0)',
  ).bind(box.id, senderName, senderAddr, domain, subject, text, html, code, raw, Date.now()).run();
  const mid = res.meta ? res.meta.last_row_id : null;
  try {
    await logEvent(env, 'inbound', `${senderName || senderAddr} → ${to}`, domain);
  } catch (err) {
    // 事件写入失败不影响收信
  }
  return { id: mid, error: null };
}

// ---------------------------------------------------------------------------
// 演示邮件（本地 / 无真实来信时的测试入口）
// ---------------------------------------------------------------------------

const DEMO_KINDS = ['github', 'figma', 'discourse'];

export async function sendDemo(env, to, kind = null) {
  kind = String(kind || DEMO_KINDS[Math.floor(Math.random() * DEMO_KINDS.length)]).trim().toLowerCase();
  if (!DEMO_KINDS.includes(kind)) return { ok: false, error: 'bad_kind' };

  let sender;
  let subject;
  let text;
  if (kind === 'github') {
    const code = `${100 + Math.floor(Math.random() * 900)} ${100 + Math.floor(Math.random() * 900)}`;
    sender = 'GitHub <noreply@github.com>';
    subject = 'Verify your email address';
    text = `Hi there,\n\nYour verification code is\n\n${code}\n\n此验证码 10 分钟内有效。如果你没有发起此操作，可以忽略这封邮件。\n\n— GitHub`;
  } else if (kind === 'figma') {
    sender = 'Figma <notify@figma.com>';
    subject = '你的设计评审邀请';
    text = '你好，\n\n设计团队邀请你参加「露水信箱 · 官网改版」设计评审，时间定在今天 15:00，线上会议。\n\n如能出席，请确认邀请。\n\n— Figma';
  } else {
    const toDomain = String(to || '').split('@')[1] || 'example.com';
    sender = `Discourse <hello@forum.${toDomain}>`;
    subject = 'Welcome to the forum';
    text = 'Welcome to the forum!\n\nYour account is ready. 这里可以和同好交流临时邮箱的用法、域名池状态与收信技巧。\n\n— Discourse';
  }
  const res = await ingestMessage(env, { to, sender, subject, text });
  if (res.error) return { ok: false, error: res.error };
  return { ok: true, id: res.id, kind };
}

// ---------------------------------------------------------------------------
// 运营后台
// ---------------------------------------------------------------------------

async function domainAdminRow(env, d, now) {
  const row = await env.DB.prepare(
    'SELECT COUNT(*) AS n FROM messages WHERE to_domain=? AND received_at>?',
  ).bind(d.name, now - 86400000).first();
  return {
    name: d.name,
    role: d.role,
    enabled: d.enabled,
    mx: d.mx,
    spf: d.spf,
    dkim: d.dkim,
    dmarc: d.dmarc,
    inbound24h: row ? row.n : 0,
    status: domainStatus(d),
  };
}

export async function adminDomains(env) {
  const now = Date.now();
  const domains = await listDomains(env);
  const out = [];
  for (const d of domains) out.push(await domainAdminRow(env, d, now));
  return out;
}

export async function adminOverview(env) {
  const now = Date.now();
  const dayAgo = now - 86400000;
  const q = (sql, ...args) => env.DB.prepare(sql).bind(...args).first();

  const active = await q('SELECT COUNT(*) AS n FROM mailboxes WHERE expires_at>?', now);
  const m24 = await q('SELECT COUNT(*) AS n FROM messages WHERE received_at>?', dayAgo);
  const total = await q('SELECT COUNT(*) AS n FROM messages');

  const step = 3600000;
  const hourStart = Math.floor(now / step) * step;
  const start = hourStart - 23 * step;
  const counts = new Array(24).fill(0);
  const recent = await env.DB.prepare('SELECT received_at FROM messages WHERE received_at>=?').bind(start).all();
  for (const r of recent.results || []) {
    const idx = Math.floor((r.received_at - start) / step);
    if (idx >= 0 && idx < 24) counts[idx] += 1;
  }

  const domains = await listDomains(env);
  const inboundRes = await env.DB.prepare(
    'SELECT to_domain, COUNT(*) AS n FROM messages WHERE received_at>? GROUP BY to_domain',
  ).bind(dayAgo).all();
  const inbound = {};
  for (const r of inboundRes.results || []) inbound[r.to_domain] = r.n;

  const domainRows = domains.map((d) => ({
    name: d.name,
    role: d.role,
    enabled: d.enabled,
    status: domainStatus(d),
    inbound24h: inbound[d.name] || 0,
  }));

  const evRes = await env.DB.prepare('SELECT * FROM events ORDER BY id DESC LIMIT 8').all();
  const events = (evRes.results || []).map((r) => ({
    id: r.id, kind: r.kind, detail: r.detail, domain: r.domain, createdAt: r.created_at,
  }));

  return {
    totals: {
      activeMailboxes: active ? active.n : 0,
      messages24h: m24 ? m24.n : 0,
      messagesTotal: total ? total.n : 0,
      domainsEnabled: domains.filter((d) => d.enabled).length,
      domains: domains.length,
    },
    hourly: { start, stepMs: step, counts },
    domains: domainRows,
    events,
  };
}

export async function addDomain(env, name, role = '备用') {
  name = String(name || '').trim().toLowerCase();
  role = String(role || '备用').trim();
  if (!DOMAIN_RE.test(name)) throw new StoreError('bad_domain');
  if (!ROLES.includes(role)) throw new StoreError('bad_role');
  const exists = await env.DB.prepare('SELECT 1 AS x FROM domains WHERE name=?').bind(name).first();
  if (exists) throw new StoreError('exists');
  const item = { name, role, enabled: true, mx: true, spf: true, dkim: true, dmarc: true };
  await env.DB.prepare(
    'INSERT INTO domains (name, role, enabled, mx, spf, dkim, dmarc, created_at) VALUES (?,?,1,1,1,1,1,?)',
  ).bind(name, role, Date.now()).run();
  try { await logEvent(env, 'domain_added', `添加域名 ${name}`, name); } catch (err) { /* ignore */ }
  return domainAdminRow(env, item, Date.now());
}

export async function updateDomain(env, name, patch = {}) {
  name = String(name || '').trim().toLowerCase();
  const row = await env.DB.prepare('SELECT * FROM domains WHERE name=?').bind(name).first();
  if (!row) return null;
  const next = rowToDomain(row);
  const notes = [];

  if (Object.prototype.hasOwnProperty.call(patch, 'role')) {
    const role = String(patch.role || '').trim();
    if (!ROLES.includes(role)) throw new StoreError('bad_role');
    if (next.role !== role) { next.role = role; notes.push(`角色 ${role}`); }
  }
  for (const [key, label] of [['mx', 'MX'], ['spf', 'SPF'], ['dkim', 'DKIM'], ['dmarc', 'DMARC']]) {
    if (Object.prototype.hasOwnProperty.call(patch, key)) {
      const val = !!patch[key];
      if (next[key] !== val) { next[key] = val; notes.push(`${label}${val ? '通过' : '待验证'}`); }
    }
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'enabled')) {
    const val = !!patch.enabled;
    if (next.enabled !== val) { next.enabled = val; notes.push(val ? '启用' : '停用'); }
  }

  await env.DB.prepare(
    'UPDATE domains SET role=?, enabled=?, mx=?, spf=?, dkim=?, dmarc=? WHERE name=?',
  ).bind(next.role, next.enabled ? 1 : 0, next.mx ? 1 : 0, next.spf ? 1 : 0, next.dkim ? 1 : 0, next.dmarc ? 1 : 0, name).run();
  try {
    await logEvent(env, 'domain_updated', `${name}：${notes.length ? notes.join('，') : '无变化'}`, name);
  } catch (err) { /* ignore */ }
  return domainAdminRow(env, next, Date.now());
}

export async function deleteDomain(env, name) {
  name = String(name || '').trim().toLowerCase();
  const row = await env.DB.prepare('SELECT 1 AS x FROM domains WHERE name=?').bind(name).first();
  if (!row) return false;
  const mbs = await env.DB.prepare("SELECT id FROM mailboxes WHERE mode='separate' AND domain=?").bind(name).all();
  const stmts = [env.DB.prepare('DELETE FROM domains WHERE name=?').bind(name)];
  for (const m of mbs.results || []) {
    stmts.push(env.DB.prepare('DELETE FROM messages WHERE mailbox_id=?').bind(m.id));
    stmts.push(env.DB.prepare('DELETE FROM mailboxes WHERE id=?').bind(m.id));
  }
  await env.DB.batch(stmts);
  try { await logEvent(env, 'domain_deleted', `删除域名 ${name}`, name); } catch (err) { /* ignore */ }
  return true;
}
