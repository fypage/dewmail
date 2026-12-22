// 露水信箱 DewMail — Cloudflare Worker 入口
// HTTP API（/api/*）+ 静态资源（public/）+ Email Routing 收信（email 处理器）

import PostalMime from 'postal-mime';
import {
  StoreError,
  addDomain,
  adminDomains,
  adminOverview,
  createMailbox,
  deleteDomain,
  deleteMailbox,
  ensureSeed,
  getMailbox,
  getMessage,
  ingestMessage,
  listDomains,
  rotateMailbox,
  sendDemo,
  updateDomain,
} from './store.js';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Token, Authorization',
  'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
};

class HttpError extends Error {
  constructor(status, code) {
    super(code);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
  }
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...CORS,
    },
  });
}

function demoEnabled(env) {
  const raw = String(env.DEMO ?? '1').trim().toLowerCase();
  return !['0', 'false', 'no', 'off'].includes(raw);
}

function safeEqual(a, b) {
  const x = String(a || '');
  const y = String(b || '');
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i += 1) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
}

function requireAdmin(request, env) {
  if (!env.ADMIN_TOKEN) throw new HttpError(503, 'admin_not_configured');
  let token = request.headers.get('X-Admin-Token') || '';
  if (!token) {
    const auth = request.headers.get('Authorization') || '';
    if (auth.toLowerCase().startsWith('bearer ')) token = auth.slice(7).trim();
  }
  if (!token || !safeEqual(token, env.ADMIN_TOKEN)) throw new HttpError(401, 'unauthorized');
}

async function readJson(request, optional = false) {
  const length = Number(request.headers.get('content-length') || 0);
  if (length > 2_000_000) throw new HttpError(413, 'too_large');
  const text = await request.text();
  if (!text) {
    if (optional) return {};
    throw new HttpError(400, 'bad_json');
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new HttpError(400, 'bad_json');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new HttpError(400, 'bad_json');
  return data;
}

function mapStoreError(err) {
  const code = err instanceof StoreError ? err.code : '';
  if (code === 'local_taken' || code === 'exists') return new HttpError(409, code);
  if (code === 'no_mailbox') return new HttpError(404, code);
  return new HttpError(400, code || 'bad_request');
}

async function handleApi(request, env, url) {
  await ensureSeed(env);
  const method = request.method.toUpperCase();
  const path = url.pathname;
  const parts = path.split('/').filter(Boolean); // ['api', ...]
  const seg = (i) => (parts[i] !== undefined ? decodeURIComponent(parts[i]) : '');

  if (method === 'GET' && path === '/api/health') {
    return json({ ok: true, name: 'dewmail', time: Date.now() });
  }

  if (method === 'GET' && path === '/api/config') {
    const domains = await listDomains(env);
    return json({
      name: '露水信箱',
      domains: domains.filter((d) => d.enabled).map((d) => ({ name: d.name, role: d.role })),
      defaultTtl: Number(env.DEFAULT_TTL || 600),
      demo: demoEnabled(env),
    });
  }

  // --- 邮箱 ---
  if (parts[1] === 'mailboxes') {
    // POST /api/mailboxes
    if (parts.length === 2) {
      if (method !== 'POST') throw new HttpError(405, 'method_not_allowed');
      const body = await readJson(request);
      try {
        const mb = await createMailbox(env, {
          mode: body.mode,
          domain: body.domain,
          local: body.local,
          ttl: body.ttl,
        });
        return json(mb, 201);
      } catch (err) {
        throw mapStoreError(err);
      }
    }

    const token = seg(2);

    // GET / DELETE /api/mailboxes/:token
    if (parts.length === 3) {
      if (method === 'GET') {
        const mb = await getMailbox(env, token, true);
        if (!mb) throw new HttpError(404, 'not_found');
        return json(mb);
      }
      if (method === 'DELETE') {
        const ok = await deleteMailbox(env, token);
        if (!ok) throw new HttpError(404, 'not_found');
        return json({ ok: true });
      }
      throw new HttpError(405, 'method_not_allowed');
    }

    // POST /api/mailboxes/:token/rotate
    if (parts.length === 4 && parts[3] === 'rotate') {
      if (method !== 'POST') throw new HttpError(405, 'method_not_allowed');
      const body = await readJson(request, true);
      try {
        const mb = await rotateMailbox(env, token, body.local);
        if (!mb) throw new HttpError(404, 'not_found');
        return json(mb, 201);
      } catch (err) {
        if (err instanceof HttpError) throw err;
        throw mapStoreError(err);
      }
    }

    // GET /api/mailboxes/:token/messages/:id
    if (parts.length === 5 && parts[3] === 'messages' && /^\d+$/.test(parts[4])) {
      if (method !== 'GET') throw new HttpError(405, 'method_not_allowed');
      const msg = await getMessage(env, token, Number(parts[4]));
      if (!msg) throw new HttpError(404, 'not_found');
      return json(msg);
    }
  }

  // --- 收信 HTTP 入口（本地测试 / 其他邮件服务转发）---
  if (method === 'POST' && path === '/api/inbound') {
    const body = await readJson(request);
    const to = String(body.to || body.to_addr || '');
    if (!to) throw new HttpError(400, 'bad_recipient');
    const res = await ingestMessage(env, {
      to,
      sender: String(body.from || body.sender || ''),
      subject: String(body.subject || ''),
      text: String(body.text || body.body || ''),
      html: typeof body.html === 'string' ? body.html : null,
      raw: typeof body.raw === 'string' ? body.raw : null,
    });
    if (res.error === 'no_mailbox') throw new HttpError(404, 'no_mailbox');
    if (res.error) throw new HttpError(400, res.error);
    return json({ ok: true, id: res.id }, 201);
  }

  // --- 演示邮件 ---
  if (method === 'POST' && path === '/api/demo/send') {
    if (!demoEnabled(env)) throw new HttpError(403, 'demo_disabled');
    const body = await readJson(request);
    const res = await sendDemo(env, String(body.to || ''), body.kind);
    if (!res.ok) {
      if (res.error === 'no_mailbox') throw new HttpError(404, 'no_mailbox');
      throw new HttpError(400, res.error || 'demo_failed');
    }
    return json(res, 201);
  }

  // --- 运营后台 ---
  if (parts[1] === 'admin') {
    requireAdmin(request, env);
    if (method === 'GET' && path === '/api/admin/overview') {
      return json(await adminOverview(env));
    }
    if (parts.length === 3 && parts[2] === 'domains') {
      if (method === 'GET') return json({ domains: await adminDomains(env) });
      if (method === 'POST') {
        const body = await readJson(request);
        try {
          const item = await addDomain(env, body.name, body.role || '备用');
          return json({ ok: true, domain: item }, 201);
        } catch (err) {
          throw mapStoreError(err);
        }
      }
      throw new HttpError(405, 'method_not_allowed');
    }
    if (parts.length === 4 && parts[2] === 'domains') {
      const name = seg(3);
      if (method === 'PATCH') {
        const body = await readJson(request);
        try {
          const item = await updateDomain(env, name, body);
          if (!item) throw new HttpError(404, 'not_found');
          return json({ ok: true, domain: item });
        } catch (err) {
          if (err instanceof HttpError) throw err;
          throw mapStoreError(err);
        }
      }
      if (method === 'DELETE') {
        const ok = await deleteDomain(env, name);
        if (!ok) throw new HttpError(404, 'not_found');
        return json({ ok: true });
      }
      throw new HttpError(405, 'method_not_allowed');
    }
  }

  throw new HttpError(404, 'not_found');
}

// ---------------------------------------------------------------------------
// Email Routing 入口
// ---------------------------------------------------------------------------

async function handleEmail(message, env) {
  try {
    await ensureSeed(env);
    const buf = await new Response(message.raw).arrayBuffer();
    const parsed = await PostalMime.parse(buf);
    const fromObj = parsed.from || {};
    const sender = fromObj.address
      ? (fromObj.name ? `${fromObj.name} <${fromObj.address}>` : fromObj.address)
      : String(message.from || '');
    const subject = parsed.subject || (message.headers && message.headers.get ? message.headers.get('subject') : '') || '';
    const rawText = new TextDecoder().decode(buf).slice(0, 200000);
    const res = await ingestMessage(env, {
      to: String(message.to || ''),
      sender,
      subject,
      text: parsed.text || '',
      html: parsed.html || null,
      raw: rawText,
    });
    if (res.error === 'no_mailbox' || res.error === 'bad_recipient') {
      message.setReject('550 5.1.1 No such mailbox');
    }
  } catch (err) {
    console.error('email handler failed', err && err.stack ? err.stack : err);
  }
}

// ---------------------------------------------------------------------------
// Worker 入口
// ---------------------------------------------------------------------------

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === 'OPTIONS' && url.pathname.startsWith('/api/')) {
      return new Response(null, { status: 204, headers: CORS });
    }

    if (url.pathname.startsWith('/api/')) {
      try {
        return await handleApi(request, env, url);
      } catch (err) {
        if (err instanceof HttpError) return json({ error: err.code }, err.status);
        console.error('api error', err && err.stack ? err.stack : err);
        return json({ error: 'server_error' }, 500);
      }
    }

    if (env.ASSETS) {
      // 静态资源：默认 html_handling 会把 /admin 解析到 /admin.html，无需手工改写路径
      return env.ASSETS.fetch(request);
    }

    return new Response('Not Found', { status: 404 });
  },

  async email(message, env) {
    await handleEmail(message, env);
  },
};
