/* 露水信箱 DewMail · 运营台前端 */
(() => {
  'use strict';

  const TOKEN_KEY = 'dewmail.adminToken';
  const $main = document.getElementById('a-main');
  const $login = document.getElementById('login');
  const $loginForm = document.getElementById('login-form');
  const $loginToken = document.getElementById('login-token');
  const $loginError = document.getElementById('login-error');
  const $toast = document.getElementById('a-toast');

  let token = sessionStorage.getItem(TOKEN_KEY) || '';
  let toastTimer = 0;

  const pad2 = (n) => String(n).padStart(2, '0');
  const esc = (value) => String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));

  const fmtNum = (n) => Number(n || 0).toLocaleString('en-US');

  function fmtTime(ms) {
    const d = new Date(Number(ms));
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  function dateLabel() {
    const d = new Date();
    return `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
  }

  function showToast(message) {
    $toast.textContent = message;
    $toast.classList.add('is-show');
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => $toast.classList.remove('is-show'), 2200);
  }

  function showLogin(message) {
    $login.hidden = false;
    $loginError.textContent = message || '';
    $loginToken.focus();
  }

  function hideLogin() {
    $login.hidden = true;
    $loginError.textContent = '';
  }

  async function adminApi(path, options) {
    const opts = Object.assign({}, options || {});
    opts.headers = Object.assign({ Accept: 'application/json', 'X-Admin-Token': token }, opts.headers || {});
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
    try { data = await res.json(); } catch (err) { data = null; }
    if (!res.ok) {
      const e = new Error((data && data.error) || `http_${res.status}`);
      e.status = res.status;
      e.code = (data && data.error) || '';
      throw e;
    }
    return data;
  }

  /* ---------- 路由 ---------- */

  function currentView() {
    const raw = location.hash.replace(/^#\/?/, '');
    return raw === 'domains' ? 'domains' : 'overview';
  }

  function syncNav(view) {
    document.querySelectorAll('[data-nav]').forEach((el) => {
      const active = el.dataset.nav === view;
      el.classList.toggle('is-active', active);
      if (active) el.setAttribute('aria-current', 'page');
      else el.removeAttribute('aria-current');
    });
  }

  async function load() {
    const view = currentView();
    syncNav(view);
    if (!token) {
      showLogin();
      return;
    }
    $main.innerHTML = '<div class="a-inner"><div class="a-loading">加载中…</div></div>';
    try {
      if (view === 'domains') {
        const data = await adminApi('/api/admin/domains');
        renderDomains(data.domains || []);
      } else {
        const data = await adminApi('/api/admin/overview');
        renderOverview(data);
      }
      hideLogin();
    } catch (err) {
      if (err.status === 401) {
        token = '';
        sessionStorage.removeItem(TOKEN_KEY);
        showLogin('令牌不正确，请重新输入');
        return;
      }
      if (err.status === 503) {
        showLogin('Worker 尚未配置 ADMIN_TOKEN 密钥');
        return;
      }
      $main.innerHTML = `<div class="a-inner"><div class="a-card a-error">
        <span>加载失败：${esc(err.code === 'network' ? '网络错误' : (err.code || err.status))}</span>
        <button class="a-btn" type="button" data-a="refresh">重试</button>
      </div></div>`;
    }
  }

  /* ---------- 总览 ---------- */

  function chartSVG(counts) {
    const w = 640;
    const h = 170;
    const padX = 6;
    const padTop = 12;
    const padBottom = 12;
    const list = (counts && counts.length) ? counts : new Array(24).fill(0);
    const max = Math.max(1, ...list);
    const stepX = (w - padX * 2) / Math.max(1, list.length - 1);
    const pts = list.map((c, i) => [
      padX + i * stepX,
      h - padBottom - (c / max) * (h - padTop - padBottom),
    ]);
    const line = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ');
    const area = `${line} L${pts[pts.length - 1][0].toFixed(1)},${h - padBottom} L${pts[0][0].toFixed(1)},${h - padBottom} Z`;
    return `<svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" role="img" aria-label="近 24 小时每小时收信量">
      <defs>
        <linearGradient id="dewArea" x1="0" x2="0" y1="0" y2="1">
          <stop offset="0" stop-color="#0E9F76" stop-opacity="0.26"></stop>
          <stop offset="1" stop-color="#0E9F76" stop-opacity="0.02"></stop>
        </linearGradient>
      </defs>
      <path d="${area}" fill="url(#dewArea)"></path>
      <path d="${line}" fill="none" stroke="#0E9F76" stroke-width="2" vector-effect="non-scaling-stroke" stroke-linejoin="round" stroke-linecap="round"></path>
    </svg>`;
  }

  function axisLabels(hourly) {
    const start = Number((hourly && hourly.start) || Date.now());
    const step = Number((hourly && hourly.stepMs) || 3600000);
    const labels = [0, 6, 12, 18].map((i) => `${pad2(new Date(start + i * step).getHours())}:00`);
    labels.push(`${pad2(new Date(start + 24 * step).getHours())}:00`);
    return labels;
  }

  function renderOverview(data) {
    const t = data.totals || {};
    const hourly = data.hourly || { counts: [] };
    const labels = axisLabels(hourly);

    const domainRows = (data.domains || []).map((d) => {
      const dot = d.status === '正常' ? 'dot-normal' : (d.status === '观察' ? 'dot-watch' : 'dot-off');
      return `<li class="drow">
        <span class="dname">${esc(d.name)}</span>
        <span class="dstat"><i class="dot ${dot}"></i>${esc(d.status)}</span>
        <span class="dnum">${fmtNum(d.inbound24h)}</span>
      </li>`;
    }).join('');

    const eventRows = (data.events || []).map((e) => `<tr>
      <td class="mono">${fmtTime(e.createdAt)}</td>
      <td class="mono">${esc(e.domain || '—')}</td>
      <td>${esc(e.detail)}</td>
    </tr>`).join('');

    $main.innerHTML = `
      <div class="a-inner">
        <header class="a-head">
          <div>
            <h1>运营总览</h1>
            <p class="a-sub">${dateLabel()} · 实时数据</p>
          </div>
          <div class="a-head-actions">
            <span class="a-chip">最近 24 小时</span>
            <button class="a-btn" type="button" data-a="refresh">刷新</button>
          </div>
        </header>

        <section class="kpis">
          <article class="kpi"><span>活跃邮箱</span><strong>${fmtNum(t.activeMailboxes)}</strong><em>当前未过期</em></article>
          <article class="kpi"><span>24h 收信</span><strong>${fmtNum(t.messages24h)}</strong><em>近 24 小时</em></article>
          <article class="kpi"><span>现存邮件</span><strong>${fmtNum(t.messagesTotal)}</strong><em>所有邮箱中</em></article>
          <article class="kpi"><span>启用域名</span><strong>${fmtNum(t.domainsEnabled)}<small> / ${fmtNum(t.domains)}</small></strong><em>域名池</em></article>
        </section>

        <section class="a-grid">
          <article class="a-card">
            <header class="a-card-head"><h2>收信量趋势</h2><span>每小时</span></header>
            <div class="chart">${chartSVG(hourly.counts || [])}</div>
            <div class="chart-axis">${labels.map((l) => `<span>${l}</span>`).join('')}</div>
          </article>
          <article class="a-card">
            <header class="a-card-head"><h2>域名池状态</h2><span>${(data.domains || []).length} 个域名</span></header>
            <ul class="dlist">${domainRows || '<li class="drow"><span class="dname muted">暂无域名</span></li>'}</ul>
          </article>
        </section>

        <section class="a-card">
          <header class="a-card-head"><h2>最近事件</h2><span>最新 8 条</span></header>
          ${eventRows
            ? `<div class="table-wrap"><table class="a-table"><thead><tr><th>时间</th><th>域名</th><th>详情</th></tr></thead><tbody>${eventRows}</tbody></table></div>`
            : '<p class="a-empty">暂无事件。收到邮件或改动域名后会显示在这里。</p>'}
        </section>
      </div>`;
  }

  /* ---------- 域名池 ---------- */

  function renderDomains(domains) {
    const rows = domains.map((d) => {
      const flag = (v) => (v
        ? '<span class="flag flag-ok" aria-label="已配置">✓</span>'
        : '<span class="flag flag-no" aria-label="待验证">!</span>');
      const statusCls = d.status === '正常' ? 's-normal' : (d.status === '观察' ? 's-watch' : 's-off');
      const toggle = `<button class="a-btn a-btn-small" type="button" data-a="toggle" data-name="${esc(d.name)}" data-enabled="${d.enabled ? '1' : '0'}">${d.enabled ? '停用' : '启用'}</button>`;
      const del = `<button class="a-btn a-btn-small a-btn-danger" type="button" data-a="delete" data-name="${esc(d.name)}">删除</button>`;
      return `<tr>
        <td>${esc(d.name)}<span class="role-tag">${esc(d.role)}</span></td>
        <td>${flag(d.mx)}</td>
        <td>${flag(d.spf)}</td>
        <td>${flag(d.dkim)}</td>
        <td>${flag(d.dmarc)}</td>
        <td class="num">${fmtNum(d.inbound24h)}</td>
        <td><span class="status-pill ${statusCls}">${esc(d.status)}</span></td>
        <td class="ops">${toggle}${del}</td>
      </tr>`;
    }).join('');

    $main.innerHTML = `
      <div class="a-inner">
        <header class="a-head">
          <div>
            <h1>域名池</h1>
            <p class="a-sub">管理临时邮箱域名：启用、停用、添加或删除。</p>
          </div>
          <div class="a-head-actions">
            <button class="a-btn" type="button" data-a="refresh">刷新</button>
          </div>
        </header>

        <form class="add-form" id="add-domain-form">
          <input name="name" type="text" placeholder="新域名，如 pool.example.com" autocomplete="off" spellcheck="false" required>
          <select name="role" aria-label="域名角色">
            <option value="主力">主力</option>
            <option value="备用" selected>备用</option>
            <option value="观察中">观察中</option>
          </select>
          <button class="a-btn a-btn-primary" type="submit">添加域名</button>
        </form>

        <div class="a-card table-card">
          <div class="table-wrap">
            <table class="a-table domain-table">
              <thead><tr>
                <th>域名</th><th>MX</th><th>SPF</th><th>DKIM</th><th>DMARC</th>
                <th class="num">24h 收信</th><th>状态</th><th>操作</th>
              </tr></thead>
              <tbody>${rows || '<tr><td colspan="8" class="a-empty">域名池为空，请先添加一个域名。</td></tr>'}</tbody>
            </table>
          </div>
        </div>
      </div>`;
  }

  /* ---------- 事件 ---------- */

  document.addEventListener('click', async (event) => {
    const el = event.target.closest('[data-a]');
    if (!el) return;
    const act = el.dataset.a;
    if (act === 'refresh') {
      await load();
    } else if (act === 'toggle') {
      const name = el.dataset.name;
      const enabled = el.dataset.enabled === '1';
      try {
        await adminApi(`/api/admin/domains/${encodeURIComponent(name)}`, { method: 'PATCH', body: { enabled: !enabled } });
        showToast(enabled ? `已停用 ${name}` : `已启用 ${name}`);
        await load();
      } catch (err) {
        showToast(`操作失败：${err.code || err.status}`);
      }
    } else if (act === 'delete') {
      const name = el.dataset.name;
      if (!window.confirm(`删除域名 ${name}？该域名下的独立邮箱和邮件会一并删除。`)) return;
      try {
        await adminApi(`/api/admin/domains/${encodeURIComponent(name)}`, { method: 'DELETE' });
        showToast(`已删除 ${name}`);
        await load();
      } catch (err) {
        showToast(`删除失败：${err.code || err.status}`);
      }
    }
  });

  document.addEventListener('submit', async (event) => {
    if (event.target.id !== 'add-domain-form') return;
    event.preventDefault();
    const form = event.target;
    const nameInput = form.querySelector('input[name="name"]');
    const roleInput = form.querySelector('select[name="role"]');
    const name = nameInput.value.trim().toLowerCase();
    if (!name) return;
    try {
      await adminApi('/api/admin/domains', { method: 'POST', body: { name, role: roleInput.value } });
      showToast(`已添加 ${name}`);
      await load();
    } catch (err) {
      const map = { exists: '这个域名已经在池里了', bad_domain: '域名格式不正确', bad_role: '角色不正确' };
      showToast(map[err.code] || `添加失败：${err.code || err.status}`);
    }
  });

  $loginForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const value = $loginToken.value.trim();
    if (!value) return;
    token = value;
    sessionStorage.setItem(TOKEN_KEY, token);
    $loginToken.value = '';
    load();
  });

  window.addEventListener('hashchange', load);

  if (!location.hash) history.replaceState(null, '', '#/overview');
  load();
})();
