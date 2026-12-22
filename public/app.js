/* 露水信箱 DewMail · 前端（Cloudflare Workers 版）
   数据来自同源 /api/*；会话与历史存 localStorage。 */
(() => {
  'use strict';

  const SESSION_KEY = 'dewmail.session.v1';
  const HISTORY_KEY = 'dewmail.history.v1';
  const POLL_MS = 4000;

  const $main = document.getElementById('main');
  const $toast = document.getElementById('toast');
  let toastTimer = 0;
  let refreshSeq = 0;

  const pad2 = (n) => String(n).padStart(2, '0');
  const fmtRemain = (ms) => {
    const sec = Math.max(0, Math.ceil(ms / 1000));
    return `${pad2(Math.floor(sec / 60))}:${pad2(sec % 60)}`;
  };
  const esc = (value) => String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));

  function loadJson(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (err) {
      return fallback;
    }
  }

  function saveJson(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch (err) {
      /* localStorage 不可用时退回内存态 */
    }
  }

  const state = {
    config: null,
    session: null,
    active: 'dew.email',
    inbox: null,
    detail: null,
    detailLoaded: false,
    slotInfos: {},
    history: (Array.isArray(loadJson(HISTORY_KEY, [])) ? loadJson(HISTORY_KEY, []) : []),
    rawOpen: false,
    booted: false,
    bootError: null,
    routeError: null,
    route: { view: 'inbox' },
  };

  /* ---------- 会话辅助 ---------- */

  const domainList = () => ((state.config && state.config.domains) ? state.config.domains : []);
  const isShared = () => !!state.session && state.session.mode === 'shared';
  const slotKey = () => (isShared() ? '__shared' : state.active);

  function activeSlot() {
    if (!state.session || !state.session.slots) return null;
    return state.session.slots[slotKey()] || null;
  }

  function slotForDomain(domain) {
    if (!state.session || !state.session.slots) return null;
    return state.session.slots[isShared() ? '__shared' : domain] || null;
  }

  function slotAlive(slot) {
    return !!slot && !!slot.token && Number(slot.expiresAt) > Date.now();
  }

  function addressFor(domain) {
    const slot = slotForDomain(domain);
    return slot && slot.local ? `${slot.local}@${domain}` : null;
  }

  function currentAddress() {
    return addressFor(state.active);
  }

  function saveSession() {
    if (!state.session) return;
    state.session.active = state.active;
    saveJson(SESSION_KEY, state.session);
  }

  /* ---------- API ---------- */

  async function api(path, options) {
    const opts = Object.assign({}, options || {});
    opts.headers = Object.assign({ Accept: 'application/json' }, opts.headers || {});
    if (opts.body !== undefined && typeof opts.body !== 'string') {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(opts.body);
    }
    let res;
    try {
      res = await fetch(path, opts);
    } catch (err) {
      const e = new Error('network');
      e.status = 0;
      e.code = 'network';
      throw e;
    }
    let data = null;
    try {
      data = await res.json();
    } catch (err) {
      data = null;
    }
    if (!res.ok) {
      const e = new Error((data && data.error) || `http_${res.status}`);
      e.status = res.status;
      e.code = (data && data.error) || `http_${res.status}`;
      throw e;
    }
    return data;
  }

  function describeError(err) {
    if (!err) return '未知错误';
    if (err.status === 0 || err.code === 'network') return '无法连接服务，请检查网络后重试';
    if (err.status === 404) return '邮箱已过期或不存在';
    if (err.status === 409) return '这个地址前缀刚被占用，请重试';
    if (err.status === 503) return '服务暂时不可用';
    return `请求失败（${err.code || err.status || '未知'}）`;
  }

  async function postMailbox(payload) {
    const mb = await api('/api/mailboxes', { method: 'POST', body: payload });
    return { token: mb.token, local: mb.local, expiresAt: mb.expiresAt };
  }

  async function createSession(mode) {
    const slots = {};
    if (mode === 'shared') {
      slots.__shared = await postMailbox({ mode: 'shared' });
    } else {
      const names = domainList().map((d) => d.name);
      const created = await Promise.all(names.map((name) => postMailbox({ mode: 'separate', domain: name })));
      names.forEach((name, i) => { slots[name] = created[i]; });
    }
    state.session = { mode, slots };
    saveSession();
  }

  async function ensureSlots() {
    const s = state.session;
    if (!s || !s.slots) return;
    if (s.mode === 'shared') {
      if (!s.slots.__shared) s.slots.__shared = await postMailbox({ mode: 'shared' });
    } else {
      for (const d of domainList()) {
        if (!s.slots[d.name]) s.slots[d.name] = await postMailbox({ mode: 'separate', domain: d.name });
      }
    }
  }

  /* ---------- Toast / 剪贴板 ---------- */

  function showToast(message) {
    $toast.textContent = message;
    $toast.classList.add('is-show');
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => $toast.classList.remove('is-show'), 2200);
  }

  function closeManualCopy() {
    const dialog = document.getElementById('copy-dialog');
    if (dialog) dialog.remove();
  }

  function showManualCopy(text) {
    closeManualCopy();
    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';
    backdrop.id = 'copy-dialog';
    backdrop.innerHTML = `
      <div class="modal" role="dialog" aria-modal="true" aria-labelledby="copy-dialog-title">
        <h2 id="copy-dialog-title">手动复制</h2>
        <p>当前环境不允许写入剪贴板，请长按或双击选中下方文本复制。</p>
        <input class="modal-input" type="text" readonly value="${esc(text)}" aria-label="待复制文本">
        <div class="modal-actions">
          <button class="btn btn-primary btn-mini" type="button" data-action="close-dialog">关闭</button>
        </div>
      </div>`;
    document.body.appendChild(backdrop);
    const input = backdrop.querySelector('input');
    input.focus();
    input.select();
    backdrop.addEventListener('click', (event) => {
      if (event.target === backdrop) closeManualCopy();
    });
    document.addEventListener('keydown', function onKey(event) {
      if (event.key === 'Escape') {
        closeManualCopy();
        document.removeEventListener('keydown', onKey);
      }
    });
  }

  async function copyText(text, okMessage) {
    let ok = false;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        ok = true;
      }
    } catch (err) {
      ok = false;
    }
    if (!ok) {
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      try { ok = document.execCommand('copy'); } catch (err) { ok = false; }
      area.remove();
    }
    if (ok) showToast(okMessage);
    else showManualCopy(text);
  }

  /* ---------- 路由与时间 ---------- */

  const VIEW_TITLES = { inbox: '收件台', history: '历史地址', domains: '域名', settings: '设置' };

  function parseHash() {
    const raw = location.hash.replace(/^#\/?/, '');
    if (raw.startsWith('mail/')) return { view: 'mail', id: decodeURIComponent(raw.slice(5)) };
    if (Object.prototype.hasOwnProperty.call(VIEW_TITLES, raw)) return { view: raw };
    return { view: 'inbox' };
  }

  function syncNav(activeKey) {
    document.querySelectorAll('[data-nav]').forEach((el) => {
      const active = el.dataset.nav === activeKey;
      el.classList.toggle('is-active', active);
      if (active) el.setAttribute('aria-current', 'page');
      else el.removeAttribute('aria-current');
    });
  }

  function relTime(ms) {
    const diff = Date.now() - Number(ms || 0);
    if (diff < 60000) return '刚刚';
    if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`;
    if (diff < 86400000) return `${Math.floor(diff / 3600000)} 小时前`;
    const d = new Date(Number(ms));
    return `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
  }

  function updateCountdowns() {
    const slot = activeSlot();
    if (!slotAlive(slot)) return;
    const text = fmtRemain(slot.expiresAt - Date.now());
    document.querySelectorAll('[data-countdown]').forEach((el) => { el.textContent = text; });
  }

  /* ---------- 数据加载 ---------- */

  async function boot() {
    state.bootError = null;
    state.booted = false;
    try {
      state.config = await api('/api/config');
    } catch (err) {
      state.bootError = describeError(err);
      render();
      return;
    }
    const domains = domainList();
    if (!domains.length) {
      state.bootError = '域名池为空，请先到运营后台启用至少一个域名。';
      render();
      return;
    }
    const names = domains.map((d) => d.name);
    if (!names.includes(state.active)) state.active = names[0];

    const saved = loadJson(SESSION_KEY, null);
    if (saved && (saved.mode === 'separate' || saved.mode === 'shared') && saved.slots && typeof saved.slots === 'object') {
      state.session = saved;
      if (saved.active && names.includes(saved.active)) state.active = saved.active;
    } else {
      state.session = null;
    }

    try {
      if (!state.session) await createSession('separate');
      else await ensureSlots();
    } catch (err) {
      state.session = null;
      state.bootError = '初始化邮箱失败：' + describeError(err);
      render();
      return;
    }
    saveSession();
    state.booted = true;
    await refresh();
  }

  async function refresh() {
    const seq = ++refreshSeq;
    const route = parseHash();
    state.route = route;
    if (!state.booted) {
      render();
      return;
    }
    try {
      if (route.view === 'inbox') {
        state.routeError = null;
        await loadInbox();
      } else if (route.view === 'mail') {
        state.routeError = null;
        await loadInbox();
        state.detail = null;
        state.detailLoaded = false;
        const slot = activeSlot();
        if (slotAlive(slot)) {
          try {
            state.detail = await api(`/api/mailboxes/${encodeURIComponent(slot.token)}/messages/${encodeURIComponent(route.id)}`);
          } catch (err) {
            if (err.status === 404) {
              showToast('邮件不存在或已销毁');
              if (seq === refreshSeq) location.hash = '#/inbox';
              return;
            }
            throw err;
          }
        }
        state.detailLoaded = true;
      } else if (route.view === 'domains' || route.view === 'history') {
        state.routeError = null;
        await loadSlotInfos();
      } else {
        state.routeError = null;
      }
      if (seq !== refreshSeq) return;
      render();
    } catch (err) {
      if (seq !== refreshSeq) return;
      state.routeError = describeError(err);
      render();
    }
  }

  async function loadInbox() {
    const slot = activeSlot();
    if (!slotAlive(slot)) {
      state.inbox = null;
      return;
    }
    try {
      const data = await api(`/api/mailboxes/${encodeURIComponent(slot.token)}`);
      slot.local = data.local;
      slot.expiresAt = data.expiresAt;
      saveSession();
      state.inbox = data;
    } catch (err) {
      if (err.status === 404) {
        slot.token = null;
        saveSession();
        state.inbox = null;
      } else {
        throw err;
      }
    }
  }

  async function loadSlotInfos() {
    const infos = {};
    const names = domainList().map((d) => d.name);
    if (isShared()) {
      const slot = state.session.slots.__shared;
      let alive = slotAlive(slot);
      if (alive) {
        try {
          const data = await api(`/api/mailboxes/${encodeURIComponent(slot.token)}`);
          slot.local = data.local;
          slot.expiresAt = data.expiresAt;
          const unread = (data.messages || []).filter((m) => !m.read).length;
          names.forEach((n) => { infos[n] = { alive: true, unread }; });
        } catch (err) {
          if (err.status === 404) { slot.token = null; alive = false; }
          else throw err;
        }
      }
      if (!alive) names.forEach((n) => { infos[n] = { alive: false, unread: 0 }; });
    } else {
      await Promise.all(names.map(async (name) => {
        const slot = state.session.slots[name];
        if (!slotAlive(slot)) { infos[name] = { alive: false, unread: 0 }; return; }
        try {
          const data = await api(`/api/mailboxes/${encodeURIComponent(slot.token)}`);
          slot.local = data.local;
          slot.expiresAt = data.expiresAt;
          infos[name] = { alive: true, unread: (data.messages || []).filter((m) => !m.read).length };
        } catch (err) {
          if (err.status === 404) { slot.token = null; infos[name] = { alive: false, unread: 0 }; }
          else throw err;
        }
      }));
    }
    saveSession();
    state.slotInfos = infos;
  }

  /* ---------- 视图 ---------- */

  function errorCardHTML(message) {
    return `<section class="empty-card">
      <h2>加载失败</h2>
      <p>${esc(message)}</p>
      <button class="btn btn-primary" type="button" data-action="retry">重试</button>
    </section>`;
  }

  function errorCardPage(message) {
    return `<div class="main-inner"><section class="empty-card">
      <h2>无法打开露水信箱</h2>
      <p>${esc(message)}</p>
      <button class="btn btn-primary" type="button" data-action="retry">重试</button>
    </section></div>`;
  }

  function expiredCardHTML(shared) {
    const text = shared
      ? '共享收件箱的临时前缀和邮件已一起销毁；取一个新前缀就能继续收信。'
      : `@${esc(state.active)} 的临时地址和邮件已一起销毁；换一个新地址就能继续收信。`;
    return `<section class="empty-card" aria-live="polite">
      <h2>地址已过期，邮件已销毁</h2>
      <p>${text}</p>
      <button class="btn btn-primary" type="button" data-action="new-address">${shared ? '再取一个新前缀' : '再取一个地址'}</button>
    </section>`;
  }

  function inboxHTML() {
    if (state.routeError) {
      return `<div class="main-inner">${errorCardHTML(state.routeError)}</div>`;
    }
    const domains = domainList();
    const shared = isShared();
    const slot = activeSlot();
    const alive = slotAlive(slot);
    const address = currentAddress();

    const chips = domains.map((d) => {
      const active = d.name === state.active;
      const info = state.slotInfos && state.slotInfos[d.name];
      const unread = !shared && info ? info.unread : 0;
      const label = unread ? `${d.name}（${unread} 封未读）` : d.name;
      return `<button class="chip${active ? ' is-active' : ''}${unread ? ' has-unread' : ''}" type="button" data-action="set-domain" data-domain="${esc(d.name)}" aria-pressed="${active}" aria-label="${esc(label)}">${esc(d.name)}</button>`;
    }).join('');

    let body;
    if (!alive) {
      body = expiredCardHTML(shared);
    } else if (!state.inbox) {
      body = '<div class="loading-card">正在加载收件箱…</div>';
    } else {
      const messages = state.inbox.messages || [];
      if (!messages.length) {
        const demo = state.config.demo
          ? '<button class="btn btn-ghost" type="button" data-action="demo-send">收一封演示邮件</button>'
          : '';
        body = `<section class="empty-card">
          <h2>收件箱还是空的</h2>
          <p>把上面的地址填到注册页，收到的新邮件会出现在这里。</p>
          ${demo}
        </section>`;
      } else {
        const rows = messages.map((m) => `
          <li>
            <a class="mail-row" href="#/mail/${encodeURIComponent(m.id)}">
              <span class="m-dot${m.read ? '' : ' is-unread'}" aria-hidden="true"></span>
              <span class="m-sender">${esc(m.senderName || m.senderAddr || '未知发件人')}</span>
              <span class="m-subject">${esc(m.subject)}${shared && m.toDomain ? `<span class="m-domain">@${esc(m.toDomain)}</span>` : ''}</span>
              <span class="m-time">${esc(relTime(m.receivedAt))}</span>
            </a>
          </li>`).join('');
        body = `<section aria-label="收件列表"><ul class="mail-list">${rows}</ul><p class="live-note"><span class="pulse" aria-hidden="true"></span>收件箱实时刷新中</p></section>`;
      }
    }

    let chipRow = '';
    if (domains.length > 1) {
      const hint = shared
        ? `<p class="card-hint">共享收件箱（catch-all）：同一前缀在 ${domains.length} 个域名上都能收信，统一进这个收件箱。</p>`
        : '<p class="card-hint">每个域名各有一个独立地址，点域名即可切换收件箱。</p>';
      chipRow = `<div class="domain-chips" role="group" aria-label="选择域名">${chips}</div>${hint}`;
    }

    const countdown = alive
      ? `<span class="countdown">剩余 <span data-countdown>${fmtRemain(slot.expiresAt - Date.now())}</span></span>`
      : '<span class="countdown">已过期</span>';

    return `
      <div class="main-inner">
        <header class="page-head">
          <h1 class="page-title">收件台</h1>
          ${countdown}
        </header>
        <section class="addr-card" aria-label="当前临时地址">
          <div class="addr-row">
            <p class="addr">${esc(address || '—')}</p>
            <div class="addr-actions">
              <button class="btn btn-primary" type="button" data-action="copy-address" ${address && alive ? '' : 'disabled'}>复制地址</button>
              <button class="btn btn-ghost" type="button" data-action="new-address">${alive ? '换一个' : '再取一个地址'}</button>
            </div>
          </div>
          ${chipRow}
        </section>
        ${body}
      </div>`;
  }

  function bodyHTML(mail) {
    const text = String(mail.bodyText || '').trim();
    const blocks = text ? text.split(/\n{2,}/).map((b) => b.trim()).filter(Boolean).slice(0, 40) : [];
    const paras = blocks.map((b) => `<p>${esc(b).replace(/\n/g, '<br>')}</p>`).join('');
    if (mail.code) {
      const plain = String(mail.code).replace(/\s+/g, '');
      return `
        <div class="code-box" aria-label="验证码 ${esc(mail.code)}">${esc(mail.code)}</div>
        <div class="code-actions"><button class="btn btn-primary" type="button" data-action="copy-code" data-code="${esc(plain)}">复制验证码</button></div>
        ${paras}`;
    }
    return paras || '<p class="mail-note">（这封邮件没有正文）</p>';
  }

  function rawText(mail) {
    if (mail.raw && String(mail.raw).trim()) return mail.raw;
    const slot = activeSlot();
    const to = mail.toDomain && slot ? `${slot.local}@${mail.toDomain}` : (currentAddress() || '');
    const from = mail.senderAddr
      ? (mail.senderName ? `${mail.senderName} <${mail.senderAddr}>` : mail.senderAddr)
      : '';
    return [
      `From: ${from}`,
      `To: ${to}`,
      `Subject: ${mail.subject}`,
      `Date: ${new Date(Number(mail.receivedAt)).toUTCString()}`,
      '',
      mail.bodyText || '',
    ].join('\n');
  }

  function detailHTML() {
    const shared = isShared();
    const slot = activeSlot();
    const alive = slotAlive(slot);
    const mail = state.detail;
    const baseAddr = currentAddress();
    const shownAddress = (shared && mail && mail.toDomain && slot && slot.local)
      ? `${slot.local}@${mail.toDomain}`
      : baseAddr;

    let content;
    if (state.routeError) {
      content = errorCardHTML(state.routeError);
    } else if (!alive) {
      content = `<section class="empty-card" aria-live="polite">
        <h2>地址已过期，邮件已销毁</h2>
        <p>这封邮件已随临时地址一起销毁；取一个新地址就能继续收信。</p>
        <a class="btn btn-primary" href="#/inbox">返回收件台</a>
      </section>`;
    } else if (!state.detailLoaded || !mail) {
      content = '<div class="loading-card">正在加载邮件…</div>';
    } else {
      const toMeta = shared && mail.toDomain ? `<span class="d-domain">发至 @${esc(mail.toDomain)}</span>` : '';
      content = `
        <article class="mail-card">
          <h1 class="d-subject">${esc(mail.subject)}</h1>
          <div class="d-meta">
            <span class="d-sender">${esc(mail.senderName || mail.senderAddr || '未知发件人')}</span>
            ${mail.senderAddr ? `<span class="d-email">&lt;${esc(mail.senderAddr)}&gt;</span>` : ''}
            ${toMeta}
            <span class="d-time">${esc(relTime(mail.receivedAt))}</span>
          </div>
          <div class="mail-body">${bodyHTML(mail)}</div>
        </article>
        <button class="link-btn" type="button" data-action="toggle-raw" aria-expanded="${state.rawOpen}">${state.rawOpen ? '收起原始邮件' : '查看原始邮件'}</button>
        ${state.rawOpen ? `<pre class="raw-mail" tabindex="0">${esc(rawText(mail))}</pre>` : ''}`;
    }

    return `
      <div class="main-inner detail-inner">
        <a class="back-link" href="#/inbox">← 返回收件台</a>
        <div class="detail-top">
          <p class="detail-addr">${esc(shownAddress || '—')}</p>
          <div class="detail-addr-side">
            <button class="btn btn-primary btn-mini" type="button" data-action="copy-address" data-address="${esc(shownAddress || '')}" ${shownAddress && alive ? '' : 'disabled'}>复制</button>
            ${alive ? `<span class="countdown" data-countdown>${fmtRemain(slot.expiresAt - Date.now())}</span>` : '<span class="countdown">已过期</span>'}
          </div>
        </div>
        ${content}
      </div>`;
  }

  function historyHTML() {
    if (state.routeError) {
      return `<div class="main-inner">${errorCardHTML(state.routeError)}</div>`;
    }
    const domains = domainList();
    const infos = state.slotInfos || {};
    const rows = domains.map((d) => {
      const slot = slotForDomain(d.name);
      const alive = slotAlive(slot);
      const addr = addressFor(d.name);
      const status = alive ? `剩余 ${fmtRemain(slot.expiresAt - Date.now())}` : '已过期';
      const unread = !isShared() && infos[d.name] ? infos[d.name].unread : 0;
      return `<li class="plain-row">
        <span class="mono">${esc(addr || '—')}</span>
        <span class="plain-meta"><span class="muted">${status}${unread ? ` · ${unread} 未读` : ''}</span>${addr ? `<button class="btn btn-mini btn-ghost" type="button" data-action="copy-text" data-text="${esc(addr)}">复制</button>` : ''}</span>
      </li>`;
    }).join('');

    const past = state.history.map((h) => `<li class="plain-row">
      <span class="mono">${esc(h.addr)}</span>
      <span class="plain-meta"><span class="muted">${esc(h.time)}</span><button class="btn btn-mini btn-ghost" type="button" data-action="copy-text" data-text="${esc(h.addr)}">复制</button></span>
    </li>`).join('');

    const sub = isShared()
      ? `共享收件箱：同一前缀在 ${domains.length} 个域名上同时有效；换下来的旧前缀记在下方，仅本次会话有效。`
      : (domains.length > 1
        ? `${domains.length} 个域名各保留 1 个当前地址；换下来的旧地址记在下方，仅本次会话有效。`
        : '当前地址与换下来的旧地址；旧地址仅本次会话有效。');

    return `
      <div class="main-inner">
        <header class="page-head"><h1 class="page-title">历史地址</h1></header>
        <p class="page-sub">${sub}</p>
        <h2 class="section-title">当前地址</h2>
        <ul class="plain-list">${rows}</ul>
        <h2 class="section-title">已换下</h2>
        ${past ? `<ul class="plain-list">${past}</ul>` : '<p class="empty-hint">还没有换下过地址。在收件台点「换一个」试试。</p>'}
      </div>`;
  }

  function domainsHTML() {
    if (state.routeError) {
      return `<div class="main-inner">${errorCardHTML(state.routeError)}</div>`;
    }
    const domains = domainList();
    const shared = isShared();
    const infos = state.slotInfos || {};
    const rows = domains.map((d) => {
      const slot = slotForDomain(d.name);
      const alive = slotAlive(slot);
      const addr = addressFor(d.name);
      const active = d.name === state.active;
      const tagCls = d.role === '观察中' ? ' tag-orange' : (d.role === '主力' ? ' tag-green' : '');
      const status = alive ? `剩余 ${fmtRemain(slot.expiresAt - Date.now())}` : '已过期';
      const unread = !shared && infos[d.name] ? infos[d.name].unread : 0;
      const action = active
        ? '<span class="tag tag-green">当前</span>'
        : `<button class="btn btn-mini btn-ghost" type="button" data-action="use-domain" data-domain="${esc(d.name)}">使用</button>`;
      return `<li class="plain-row">
        <span class="domain-main">
          <span class="domain-line"><span class="mono">${esc(d.name)}</span><span class="tag${tagCls}">${esc(d.role)}</span></span>
          <span class="domain-sub">${esc(addr || '—')}</span>
        </span>
        <span class="plain-meta">
          <span class="muted">${status}${unread ? ` · ${unread} 未读` : ''}</span>
          ${action}
        </span>
      </li>`;
    }).join('');
    const sub = (shared && domains.length > 1)
      ? `共享收件箱（catch-all）：同一前缀在 ${domains.length} 个域名上同时有效，邮件统一进一个收件箱。`
      : (domains.length > 1
        ? `${domains.length} 个域名并行收件，每个域名各保留 1 个当前地址，到期时间互相独立。`
        : '当前收信域名与它的临时地址。');
    return `
      <div class="main-inner">
        <header class="page-head"><h1 class="page-title">域名</h1></header>
        <p class="page-sub">${sub}</p>
        <ul class="plain-list">${rows}</ul>
      </div>`;
  }

  function settingsHTML() {
    const shared = isShared();
    const domains = domainList();
    const modeRow = domains.length > 1 ? `
      <div class="setting-row">
        <dt>收信模式</dt>
        <dd>
          <div class="seg" role="group" aria-label="收信模式">
            <button class="seg-btn${shared ? '' : ' is-on'}" type="button" data-action="set-mode" data-mode="separate" aria-pressed="${!shared}">独立地址</button>
            <button class="seg-btn${shared ? ' is-on' : ''}" type="button" data-action="set-mode" data-mode="shared" aria-pressed="${shared}">共享收件箱</button>
          </div>
        </dd>
      </div>` : '';
    const ttl = Number(state.config.defaultTtl || 600);
    const ttlText = ttl % 60 === 0 ? `${ttl / 60} 分钟` : `${ttl} 秒`;
    const rows = [
      ['默认有效期', ttlText],
      ['域名池', shared && domains.length > 1 ? `${domains.length} 个域名共用 1 个前缀` : (domains.length > 1 ? `${domains.length} 个域名，各 1 个地址` : '1 个域名，1 个地址')],
      ['到期处理', '地址与邮件一起销毁'],
      ['收信方式', '网页实时刷新 · 每 4 秒'],
    ].map(([k, v]) => `<div class="setting-row"><dt>${k}</dt><dd>${v}</dd></div>`).join('');
    return `
      <div class="main-inner">
        <header class="page-head"><h1 class="page-title">设置</h1></header>
        <p class="page-sub">本实例运行在 Cloudflare Workers + D1 上，收信走 Email Routing。</p>
        <dl class="plain-list">${modeRow}${rows}</dl>
      </div>`;
  }

  function render() {
    const route = parseHash();
    document.body.dataset.view = route.view;
    if (!state.booted) {
      if (state.bootError) {
        $main.innerHTML = errorCardPage(state.bootError);
        syncNav('');
        document.title = '连接失败 · 露水信箱';
      } else {
        $main.innerHTML = '<div class="main-inner"><div class="loading-card">正在连接露水信箱…</div></div>';
      }
      return;
    }
    let html;
    if (route.view === 'mail') html = detailHTML();
    else if (route.view === 'inbox') html = inboxHTML();
    else if (route.view === 'history') html = historyHTML();
    else if (route.view === 'domains') html = domainsHTML();
    else html = settingsHTML();
    $main.innerHTML = html;
    syncNav(route.view === 'mail' ? 'inbox' : route.view);
    updateCountdowns();
    document.title = `${route.view === 'mail' ? (state.detail ? state.detail.subject : '邮件') : VIEW_TITLES[route.view]} · 露水信箱`;
  }

  /* ---------- 动作 ---------- */

  function pushHistory(addr) {
    if (!addr) return;
    state.history.unshift({ addr, time: new Date().toLocaleTimeString('zh-CN', { hour12: false }) });
    state.history = state.history.slice(0, 12);
    saveJson(HISTORY_KEY, state.history);
  }

  async function rotateActive() {
    const slot = activeSlot();
    if (!slot) return;
    const oldAddr = currentAddress();
    try {
      let mb = null;
      if (slotAlive(slot)) {
        try {
          mb = await api(`/api/mailboxes/${encodeURIComponent(slot.token)}/rotate`, { method: 'POST', body: {} });
        } catch (err) {
          if (err.status !== 404) throw err;
        }
      }
      if (!mb) {
        mb = await postMailbox(isShared() ? { mode: 'shared' } : { mode: 'separate', domain: state.active });
      }
      if (oldAddr) pushHistory(oldAddr);
      state.session.slots[slotKey()] = { token: mb.token, local: mb.local, expiresAt: mb.expiresAt };
      saveSession();
      state.inbox = null;
      state.detail = null;
      state.rawOpen = false;
      showToast(isShared() ? `已换新前缀 · ${domainList().length} 个域名生效` : `已换新地址 · @${state.active}`);
      if (parseHash().view === 'mail') location.hash = '#/inbox';
      else await refresh();
    } catch (err) {
      showToast('换地址失败：' + describeError(err));
    }
  }

  async function switchDomain(name, goInbox) {
    if (name === state.active || !domainList().some((d) => d.name === name)) {
      if (goInbox) location.hash = '#/inbox';
      return;
    }
    state.active = name;
    state.inbox = null;
    state.detail = null;
    state.rawOpen = false;
    saveSession();
    showToast(`已切换到 @${name}`);
    if (goInbox) location.hash = '#/inbox';
    else await refresh();
  }

  async function switchMode(mode) {
    if (!state.session || state.session.mode === mode) return;
    if (mode !== 'shared' && mode !== 'separate') return;
    const oldTokens = Object.values(state.session.slots || {}).map((s) => s && s.token).filter(Boolean);
    try {
      await createSession(mode);
      state.inbox = null;
      state.detail = null;
      showToast(mode === 'shared' ? '已切换到共享收件箱（新建地址）' : '已切换到独立地址模式（新建地址）');
      await refresh();
      oldTokens.forEach((t) => {
        fetch(`/api/mailboxes/${encodeURIComponent(t)}`, { method: 'DELETE' }).catch(() => {});
      });
    } catch (err) {
      showToast('切换失败：' + describeError(err));
    }
  }

  async function demoSend() {
    const addr = currentAddress();
    if (!addr) return;
    try {
      await api('/api/demo/send', { method: 'POST', body: { to: addr } });
      showToast('演示邮件已送达');
      await refresh();
    } catch (err) {
      showToast('发送失败：' + describeError(err));
    }
  }

  async function retry() {
    if (!state.booted) {
      await boot();
      return;
    }
    await refresh();
  }

  document.addEventListener('click', (event) => {
    const target = event.target.closest('[data-action]');
    if (!target) return;
    const action = target.dataset.action;
    if (action === 'copy-address') {
      const addr = target.dataset.address || currentAddress();
      if (addr) copyText(addr, '已复制，去注册吧');
    } else if (action === 'new-address') rotateActive();
    else if (action === 'set-domain') switchDomain(target.dataset.domain, false);
    else if (action === 'use-domain') switchDomain(target.dataset.domain, true);
    else if (action === 'set-mode') switchMode(target.dataset.mode);
    else if (action === 'copy-code') copyText(target.dataset.code, '验证码已复制');
    else if (action === 'toggle-raw') { state.rawOpen = !state.rawOpen; render(); }
    else if (action === 'copy-text') copyText(target.dataset.text, '已复制');
    else if (action === 'toast') showToast(target.dataset.message || '演示');
    else if (action === 'close-dialog') closeManualCopy();
    else if (action === 'demo-send') demoSend();
    else if (action === 'retry') retry();
  });

  /* ---------- 事件与定时器 ---------- */

  let lastAlive = true;

  window.addEventListener('hashchange', () => {
    window.scrollTo(0, 0);
    refresh();
  });

  document.getElementById('mobile-back').addEventListener('click', () => {
    location.hash = '#/inbox';
  });

  // 倒计时（每秒用 expiresAt 重算）
  window.setInterval(() => {
    if (!state.booted) return;
    const slot = activeSlot();
    const alive = slotAlive(slot);
    if (alive) {
      updateCountdowns();
      lastAlive = true;
    } else if (lastAlive) {
      lastAlive = false;
      state.inbox = null;
      render();
    }
  }, 1000);

  // 收件箱轮询（每 4 秒）
  window.setInterval(async () => {
    if (document.hidden || !state.booted || !state.session) return;
    if (parseHash().view !== 'inbox') return;
    const slot = activeSlot();
    if (!slotAlive(slot)) return;
    try {
      const data = await api(`/api/mailboxes/${encodeURIComponent(slot.token)}`);
      const oldSig = state.inbox ? JSON.stringify((state.inbox.messages || []).map((m) => [m.id, m.read])) : '';
      const newSig = JSON.stringify((data.messages || []).map((m) => [m.id, m.read]));
      slot.local = data.local;
      slot.expiresAt = data.expiresAt;
      state.inbox = data;
      if (oldSig !== newSig && parseHash().view === 'inbox') render();
    } catch (err) {
      if (err.status === 404) {
        slot.token = null;
        saveSession();
        state.inbox = null;
        render();
      }
    }
  }, POLL_MS);

  /* ---------- 启动 ---------- */

  if (!location.hash) history.replaceState(null, '', '#/inbox');
  render();
  boot();
})();
