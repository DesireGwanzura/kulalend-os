// =============================================================================
// KulaLend OS v2.3 — Unified Multi-Tenant Auth, Projects, Joint Governance,
// Encrypted Storage & Conflict-Safe Cloud Sync Engine (Single Source of Truth)
// =============================================================================
(function () {
  'use strict';

  const isNativeApp = Boolean(window.Capacitor && typeof window.Capacitor.isNativePlatform === 'function' && window.Capacitor.isNativePlatform());
  const isLocalCapacitor = isNativeApp && window.location.hostname === 'localhost';

  if ('serviceWorker' in navigator) {
    if (isLocalCapacitor) {
      navigator.serviceWorker.getRegistrations().then(regs => regs.forEach(r => r.unregister())).catch(() => {});
    } else {
      window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
    }
  }

  const cfg = window.KULALEND_CONFIG || {};
  const hasCloud = Boolean(cfg.SUPABASE_URL && cfg.SUPABASE_ANON_KEY);
  const base = (cfg.SUPABASE_URL || '').replace(/\/$/, '');
  const apiKey = cfg.SUPABASE_ANON_KEY || '';
  const AUTH_STORAGE_KEY = 'kulalend_auth_session_v2';
  const ACTIVE_PROJ_KEY = 'kulalend_active_project_id_v2';

  // Single authoritative runtime state (no duplicate trackers across blocks)
  let authMode = 'signin';
  let session = null;
  let userProjects = [];
  let activeProject = null;
  let activeUserRole = 'owner'; // 'owner' | 'admin' | 'member'
  let lastSyncedAt = '';
  let recoveryAccessToken = '';
  let syncTimer = null;
  let mirrorTimer = null;
  let isPolling = false;

  // Expose minimal read-only helpers for debugging / tests
  window.KulaCloud = {
    getRole: () => activeUserRole,
    setRoleForTest: (r) => { activeUserRole = r; render(); },
    isAdmin: () => isAdminRole(),
    getActiveProject: () => activeProject
  };

  function isSavingsOnly() { return (state && state.projectMode) === 'savings'; }
  function isHybridMode() { return (state && state.projectMode) === 'hybrid'; }
  function isAdminRole() { return !hasCloud || activeUserRole === 'owner' || activeUserRole === 'admin'; }
  function modeLabel(mode) {
    if (mode === 'savings') return 'Joint Savings';
    if (mode === 'hybrid') return 'Hybrid Pool';
    return 'Lending Pool';
  }
  window.isSavingsOnly = isSavingsOnly;

  function getCurrentUser() {
    if (session && session.user) {
      const u = session.user;
      return {
        id: u.id,
        email: u.email || '',
        name: (u.user_metadata && u.user_metadata.full_name) || (u.email ? u.email.split('@')[0] : 'Member'),
        token: session.access_token || ''
      };
    }
    return {
      id: 'local-user',
      email: 'local@device',
      name: (state.owners && state.owners[0] && state.owners[0].name) || 'Admin',
      token: ''
    };
  }

  function ensureJointFields() {
    if (!Array.isArray(state.proposals)) state.proposals = [];
    if (!state.storagePaths || typeof state.storagePaths !== 'object') state.storagePaths = {};
    if (state.settings && typeof state.settings.approvalQuorumPct !== 'number') {
      state.settings.approvalQuorumPct = 51;
    }
  }

  window.buildFreshProjectState = function buildFreshProjectState(name, mode, ownerName, monthlyTargetCents, goalTargetCents, goalTitle, useDemo) {
    if (useDemo) {
      const s = getDefaultState();
      s.projectMode = mode;
      s.settings.businessName = name;
      s.savingsGoal = {
        title: goalTitle || 'Year-End Group Savings Goal',
        targetCents: goalTargetCents || 12000000,
        targetDate: '2027-12-15',
        payoutStyle: 'Shared Goal Distribution'
      };
      s.proposals = [];
      s.storagePaths = {};
      if (mode === 'savings') {
        s.loans = [];
        s.borrowers = [];
        s.settings.ncrNumber = 'STOKVEL-POOL';
      }
      return s;
    }
    const nowYM = new Date().toISOString().slice(0, 7);
    const today = new Date().toISOString().slice(0, 10);
    const me = getCurrentUser();
    return {
      projectMode: mode,
      savingsGoal: {
        title: goalTitle || 'Group Savings Goal',
        targetCents: goalTargetCents || 10000000,
        targetDate: '2027-12-15',
        payoutStyle: 'Shared Goal Distribution'
      },
      currentView: 'overview',
      portalRole: 'admin',
      activeOwnerPortalId: 'OWN-01',
      activeDebtorPortalId: '',
      currentCycle: nowYM,
      selectedMonth: nowYM,
      loanFilter: 'all',
      loanSearch: '',
      ledgerFilter: 'all',
      ledgerSearch: '',
      proposals: [],
      storagePaths: {},
      settings: {
        businessName: name,
        ncrNumber: mode === 'savings' ? 'STOKVEL-POOL' : 'NCRCP-PENDING',
        defaultMonthlyRatePct: 5,
        monthlyServiceFeeCents: 6900,
        repaymentFrequency: 'Monthly',
        gracePeriodDays: 3,
        approvalQuorumPct: 51,
        bankDetails: 'Add your bank / PayShap details in Settings',
        supabaseUrl: '',
        supabaseConnected: true
      },
      owners: [
        {
          id: 'OWN-01',
          userId: me.id !== 'local-user' ? me.id : '',
          email: me.email !== 'local@device' ? me.email : '',
          name: ownerName || me.name || 'Founder',
          role: mode === 'savings' ? 'Group Admin' : 'Managing Partner',
          monthlyTargetCents: monthlyTargetCents || 200000,
          joined: today,
          profitWithdrawnCents: 0,
          profitReinvestedCents: 0
        }
      ],
      contributions: [],
      payouts: [],
      reversals: [],
      unmatchedDeposits: [],
      borrowers: [],
      loans: []
    };
  };

  // ===========================================================================
  // 1. Supabase Auth & REST API Helpers (Single Token + Refresh Handler)
  // ===========================================================================
  function loadSession() {
    try { return JSON.parse(localStorage.getItem(AUTH_STORAGE_KEY) || 'null'); } catch (e) { return null; }
  }
  function persistSession(s) {
    session = s;
    if (s) localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify(s));
    else localStorage.removeItem(AUTH_STORAGE_KEY);
  }

  function showAuthAlert(msg, type) {
    const el = document.getElementById('authAlert');
    if (!el) return;
    el.textContent = msg;
    el.className = 'auth-alert ' + (type || 'error');
  }
  function clearAuthAlert() {
    const el = document.getElementById('authAlert');
    if (!el) return;
    el.textContent = '';
    el.className = 'auth-alert';
  }

  async function authRequest(path, payload, useBearer, method) {
    const headers = { 'apikey': apiKey, 'Content-Type': 'application/json' };
    if (useBearer && session && session.access_token) {
      headers['Authorization'] = 'Bearer ' + session.access_token;
    }
    const res = await fetch(base + path, {
      method: method || 'POST',
      headers,
      body: payload ? JSON.stringify(payload) : undefined
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error_description || data.msg || data.message || `Auth error (${res.status})`);
    }
    return data;
  }

  async function refreshAccessToken() {
    if (!session || !session.refresh_token) return false;
    try {
      const data = await authRequest('/auth/v1/token?grant_type=refresh_token', { refresh_token: session.refresh_token }, false);
      if (data && data.access_token) {
        persistSession({ ...session, ...data });
        return true;
      }
    } catch (e) {}
    return false;
  }

  async function dbFetch(path, opts, retry) {
    const options = opts || {};
    const allowRetry = retry !== false;
    if (!hasCloud || !session || !session.access_token) throw new Error('Not signed in');
    const headers = {
      'apikey': apiKey,
      'Authorization': 'Bearer ' + session.access_token,
      'Content-Type': 'application/json',
      ...(options.headers || {})
    };
    const res = await fetch(base + path, { ...options, headers });
    if (res.status === 401 && allowRetry) {
      const ok = await refreshAccessToken();
      if (ok) return dbFetch(path, options, false);
      persistSession(null);
      openAuthGate('Your session expired. Please sign in again.');
      throw new Error('Session expired');
    }
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch (e) {}
    if (!res.ok) {
      throw new Error((json && (json.message || json.details || json.hint)) || `Request failed (${res.status})`);
    }
    return json;
  }

  // ===========================================================================
  // 2. Encrypted Supabase Storage Uploads & Signed URL Viewer (POP & FICA)
  // ===========================================================================
  async function uploadToSupabaseStorage(file, category, recordId) {
    if (!hasCloud || !session || !session.access_token || !activeProject || !file) return '';
    const maxBytes = 10 * 1024 * 1024; // 10 MB safety limit
    if (file.size > maxBytes) {
      showToast('File exceeds 10 MB limit. Please upload a smaller image or PDF.');
      return '';
    }
    const safeName = String(file.name || 'document').replace(/[^a-zA-Z0-9._-]/g, '_');
    const path = `${activeProject.id}/${category}/${recordId}_${safeName}`;
    try {
      const res = await fetch(`${base}/storage/v1/object/kulalend-docs/${path}`, {
        method: 'POST',
        headers: {
          'apikey': apiKey,
          'Authorization': 'Bearer ' + session.access_token,
          'x-upsert': 'true',
          'Content-Type': file.type || 'application/octet-stream'
        },
        body: file
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.message || `Upload failed (${res.status})`);
      }
      showToast(`Uploaded ${file.name} to encrypted storage`);
      return path;
    } catch (e) {
      showToast('Cloud upload failed: ' + (e.message || 'Check Storage RLS policies'));
      return '';
    }
  }

  const _baseCaptureFilePreview = captureFilePreview;
  captureFilePreview = function (inputEl, key) {
    const name = _baseCaptureFilePreview(inputEl, key);
    if (name && inputEl && inputEl.files && inputEl.files[0] && hasCloud && activeProject) {
      const file = inputEl.files[0];
      const category = String(key).startsWith('BRW-') ? 'fica' : 'pop';
      uploadToSupabaseStorage(file, category, key).then(storagePath => {
        if (!storagePath) return;
        ensureJointFields();
        state.storagePaths[key] = storagePath;
        saveState();
      });
    }
    return name;
  };

  const _baseOpenDocPreview = openDocPreview;
  openDocPreview = async function (docName, key, subtitle) {
    ensureJointFields();
    const storagePath = state.storagePaths[key];
    if (storagePath && hasCloud && session && session.access_token) {
      document.getElementById('docModalTitle').textContent = docName || 'Encrypted Document';
      document.getElementById('docModalMeta').textContent = 'Generating secure 5-minute signed link...';
      document.getElementById('docModalBody').innerHTML = `<div class="soft-box" style="text-align:center;padding:24px;color:var(--muted);">Loading encrypted document...</div>`;
      openModal('docModal');
      try {
        const data = await dbFetch(`/storage/v1/object/sign/kulalend-docs/${storagePath}`, {
          method: 'POST',
          body: JSON.stringify({ expiresIn: 300 })
        });
        if (data && data.signedURL) {
          const fullUrl = data.signedURL.startsWith('http') ? data.signedURL : `${base}/storage/v1${data.signedURL}`;
          const isPdf = /\.pdf$/i.test(docName || storagePath);
          document.getElementById('docModalMeta').textContent = 'Private encrypted file (expires in 5 min)';
          document.getElementById('docModalBody').innerHTML = isPdf
            ? (isNativeApp
              ? `<div class="soft-box" style="display:flex;flex-direction:column;align-items:center;gap:12px;padding:24px;text-align:center;">
                  <div style="font-weight:700;font-size:14px;color:var(--text);">${escapeHtml(docName || 'Encrypted PDF Document')}</div>
                  <div style="font-size:12px;color:var(--muted);">Signed link ready. Tap below to view in your device PDF viewer.</div>
                  <a href="${fullUrl}" target="_blank" rel="noopener noreferrer" class="btn btn-primary btn-sm" style="text-decoration:none;">Open PDF Document</a>
                </div>`
              : `<div style="display:flex;flex-direction:column;gap:10px;">
                  <iframe src="${fullUrl}" style="width:100%;height:380px;border:1px solid var(--border);border-radius:10px;"></iframe>
                  <a href="${fullUrl}" target="_blank" rel="noopener noreferrer" class="btn btn-primary btn-sm" style="text-decoration:none;align-self:flex-end;">Open PDF in New Tab</a>
                </div>`)
            : `<div style="display:flex;flex-direction:column;gap:10px;">
                <img src="${fullUrl}" alt="${escapeHtml(docName)}" style="width:100%;max-height:420px;object-fit:contain;border-radius:10px;border:1px solid var(--border);" />
                <a href="${fullUrl}" target="_blank" rel="noopener noreferrer" class="btn btn-outline btn-sm" style="text-decoration:none;align-self:flex-end;">Download Original</a>
              </div>`;
          return;
        }
      } catch (e) {
        showToast('Could not load signed URL: ' + e.message);
      }
    }
    _baseOpenDocPreview(docName, key, subtitle);
  };

  // ===========================================================================
  // 3. Joint Savings Mode + Joint Approvals Views (Single Clean Render Pipeline)
  // ===========================================================================
  VIEW_META.approvals = {
    title: 'Joint Approvals & Group Voting',
    sub: 'Propose payouts or shared expenses and require group member sign-off before funds move'
  };

  const _baseRenderOverview = renderOverview;
  renderOverview = function (m) {
    if (!isSavingsOnly()) {
      const out = _baseRenderOverview(m);
      if (isHybridMode() && state.savingsGoal) {
        const g = state.savingsGoal;
        const gPct = g.targetCents > 0 ? Math.min(100, Math.round((m.totalEquityCapitalCents / g.targetCents) * 100)) : 0;
        return `<section class="goal-banner">
          <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
            <div><div style="font-size:11px;text-transform:uppercase;letter-spacing:0.06em;color:#34d399;font-weight:700;">Hybrid Savings Goal · ${escapeHtml(g.payoutStyle || 'Shared Goal')}</div><div style="font-size:17px;font-weight:800;margin-top:2px;">${escapeHtml(g.title)}</div></div>
            <div class="tabular" style="font-size:16px;font-weight:800;color:#34d399;">${formatZAR(m.totalEquityCapitalCents)} / ${formatZAR(g.targetCents)} (${gPct}%)</div>
          </div>
          <div class="goal-bar-bg"><div class="goal-bar-fill" style="width:${gPct}%;"></div></div>
        </section>` + out;
      }
      return out;
    }

    const g = state.savingsGoal || { title: 'Group Savings Goal', targetCents: 10000000, targetDate: '2027-12-15', payoutStyle: 'Shared Goal Distribution' };
    const totalPayoutsCents = (state.payouts || []).reduce((s, p) => s + p.amountCents, 0);
    const gPct = g.targetCents > 0 ? Math.min(100, Math.round((m.availableLiquidityCents / g.targetCents) * 100)) : 0;
    const recent = computeLedger().slice().reverse().slice(0, 6);

    return `
      <section class="goal-banner">
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;">
          <div>
            <div style="font-size:11px;text-transform:uppercase;letter-spacing:0.06em;color:#34d399;font-weight:700;">Joint Savings Mode · ${escapeHtml(g.payoutStyle || 'Shared Goal Distribution')}</div>
            <h2 style="margin:3px 0 2px;font-size:20px;font-weight:800;">${escapeHtml(g.title)}</h2>
            <div style="font-size:12px;color:#cbd5e1;">Target date: ${escapeHtml(g.targetDate || 'Flexible')} · Pure group savings pool (no lending)</div>
          </div>
          <div style="text-align:right;">
            <div class="tabular" style="font-size:22px;font-weight:800;color:#34d399;">${gPct}% Funded</div>
            <div class="tabular" style="font-size:12.5px;color:#cbd5e1;">${formatZAR(m.availableLiquidityCents)} of ${formatZAR(g.targetCents)}</div>
          </div>
        </div>
        <div class="goal-bar-bg"><div class="goal-bar-fill" style="width:${gPct}%;"></div></div>
      </section>

      <section class="grid-4">
        <div class="card card-pad"><div class="kpi-top"><span class="kpi-label">Net Savings Balance</span><span class="kpi-icon" style="background:var(--emerald-bg);color:var(--emerald);">R</span></div><div class="kpi-val tabular">${formatZAR(m.availableLiquidityCents)}</div><div class="kpi-foot">Held in group pool account</div></div>
        <div class="card card-pad"><div class="kpi-top"><span class="kpi-label">Total Deposited</span><span class="kpi-icon" style="background:var(--sky-bg);color:var(--sky);">+</span></div><div class="kpi-val tabular">${formatZAR(m.totalEquityCapitalCents)}</div><div class="kpi-foot">${state.owners.length} active saver(s)</div></div>
        <div class="card card-pad"><div class="kpi-top"><span class="kpi-label">${formatMonthLabel(state.selectedMonth)} Saved</span><span class="kpi-icon" style="background:var(--indigo-bg);color:var(--indigo);">&#10003;</span></div><div class="kpi-val tabular" style="color:var(--emerald);">${formatZAR(m.depositsThisMonthCents)}</div><div class="kpi-foot">Monthly check-in progress</div></div>
        <div class="card card-pad"><div class="kpi-top"><span class="kpi-label">Total Payouts Paid</span><span class="kpi-icon" style="background:var(--amber-bg);color:var(--amber);">&#8599;</span></div><div class="kpi-val tabular">${formatZAR(totalPayoutsCents)}</div><div class="kpi-foot">${(state.payouts || []).length} distribution(s) recorded</div></div>
      </section>

      <section class="grid-2-1">
        <div class="card card-pad">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">
            <div><h2 class="card-title">Monthly Savings Contributions</h2><p class="card-sub">Group deposits recorded by month</p></div>
            <span class="badge badge-emerald">Joint Savings</span>
          </div>
          ${buildCashFlowSvg()}
        </div>
        <div class="card card-pad"><h2 class="card-title">Member Savings Share</h2><p class="card-sub" style="margin-bottom:10px;">Each member's share of total deposits</p>${buildOwnerDonutSvg(m.ownerTotals)}</div>
      </section>

      <section class="grid-1-2">
        <div class="card card-pad">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:11px;">
            <div><h2 class="card-title">${formatMonthLabel(state.selectedMonth)} Member Check-In</h2><p class="card-sub">Monthly savings target tracker</p></div>
            <button type="button" data-goto="owners" class="btn btn-outline btn-sm">Manage</button>
          </div>
          <div style="display:flex;flex-direction:column;gap:9px;">
            ${m.ownerTotals.map(o => `
              <div style="display:flex;align-items:center;justify-content:space-between;padding:10px 12px;border-radius:11px;border:1px solid ${o.metMonthTarget ? 'var(--emerald-border)' : 'var(--border)'};background:${o.metMonthTarget ? 'var(--emerald-bg)' : '#f8fafc'};">
                <div><div style="font-size:13px;font-weight:700;">${escapeHtml(o.name)}</div><div style="font-size:11.5px;color:var(--muted);" class="tabular">${formatZAR(o.monthPaidCents)} / ${formatZAR(o.monthlyTargetCents)}</div></div>
                ${o.metMonthTarget ? `<span class="badge badge-emerald">Saved</span>` : `<button type="button" data-quick-deposit="${o.id}" class="btn btn-primary btn-sm">+ Deposit</button>`}
              </div>
            `).join('')}
          </div>
        </div>

        <div class="card card-pad">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
            <div><h2 class="card-title">Recent Savings Activity</h2><p class="card-sub">Deposits, payouts &amp; reversals</p></div>
            <button type="button" data-goto="ledger" class="btn btn-outline btn-sm">Full Ledger</button>
          </div>
          <div>
            ${recent.length === 0 ? `<div class="soft-box" style="text-align:center;color:var(--muted);padding:24px;">No deposits yet. Click <strong>+ Member Deposit</strong> to record your first contribution.</div>` : recent.map(item => `
              <div class="activity-item">
                <div class="act-left">
                  <div class="act-icon" style="background:${item.deltaCents >= 0 ? 'var(--emerald-bg)' : 'var(--rose-bg)'};color:${item.deltaCents >= 0 ? 'var(--emerald)' : 'var(--rose)'};">${item.deltaCents >= 0 ? '+' : '-'}</div>
                  <div>
                    <div class="act-title">${escapeHtml(item.party)} <span style="font-weight:400;color:var(--muted);">· ${escapeHtml(item.type)}</span></div>
                    <div class="act-sub">${item.date} · ${escapeHtml(item.note)}</div>
                  </div>
                </div>
                <div class="text-right">
                  <div class="tabular" style="font-weight:700;font-size:13px;color:${item.displayCents >= 0 ? 'var(--emerald)' : 'var(--rose)'};">${item.displayCents >= 0 ? '+' : ''}${formatZAR(item.displayCents)}</div>
                  <div class="tabular" style="font-size:11px;color:var(--muted);">Pool: ${formatZAR(item.runningBalanceCents)}</div>
                </div>
              </div>
            `).join('')}
          </div>
        </div>
      </section>
    `;
  };

  const _baseRenderOwners = renderOwners;
  renderOwners = function (m) {
    if (!isSavingsOnly()) return _baseRenderOwners(m);
    const targetTotal = state.owners.reduce((s, o) => s + o.monthlyTargetCents, 0);
    const pct = targetTotal > 0 ? Math.min(100, Math.round((m.depositsThisMonthCents / targetTotal) * 100)) : 0;
    const recentDeposits = state.contributions.slice().reverse();
    return `
      <section class="card card-pad" style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:14px;">
        <div style="display:flex;flex-wrap:wrap;align-items:center;gap:20px;">
          <div class="field" style="margin:0;"><label for="ownerMonthPicker">Savings Month</label><input id="ownerMonthPicker" type="month" value="${state.selectedMonth}" style="width:auto;padding:6px 10px;" /></div>
          <div><div class="kpi-label">Month Collected</div><div class="tabular" style="font-size:18px;font-weight:800;margin-top:2px;">${formatZAR(m.depositsThisMonthCents)} <span style="font-size:12px;color:var(--muted);font-weight:500;">/ ${formatZAR(targetTotal)} (${pct}%)</span></div></div>
          <div><div class="kpi-label">Net Pool Cash</div><div class="tabular" style="font-size:18px;font-weight:800;color:var(--emerald);margin-top:2px;">${formatZAR(m.availableLiquidityCents)}</div></div>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button id="openAddOwnerBtn" type="button" class="btn btn-outline">+ Add Member</button>
          <button id="ownersSavingsPayoutBtn" type="button" class="btn btn-dark">Record Payout</button>
          <button id="ownersDepositBtn" type="button" class="btn btn-primary">+ Log Deposit</button>
        </div>
      </section>

      <section class="grid-4">
        ${m.ownerTotals.map(o => {
          const mpct = o.monthlyTargetCents > 0 ? Math.min(100, Math.round((o.monthPaidCents / o.monthlyTargetCents) * 100)) : 100;
          const myPayouts = (state.payouts || []).filter(p => p.ownerId === o.id).reduce((s, p) => s + p.amountCents, 0);
          return `
            <div class="card card-pad" style="display:flex;flex-direction:column;justify-content:space-between;gap:13px;">
              <div>
                <div style="display:flex;justify-content:space-between;align-items:flex-start;">
                  <div><div style="font-weight:700;font-size:15px;">${escapeHtml(o.name)}</div><div style="font-size:12px;color:var(--muted);">${escapeHtml(o.role)}</div></div>
                  <span class="badge badge-slate tabular">${o.sharePct.toFixed(1)}%</span>
                </div>
                <div style="margin-top:12px;">
                  <div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:4px;"><span style="color:var(--muted);">${formatMonthLabel(state.selectedMonth)}</span><strong class="tabular" style="color:${o.metMonthTarget ? 'var(--emerald)' : 'var(--amber)'};">${mpct}%</strong></div>
                  <div class="prog-bg"><div class="prog-fill" style="width:${mpct}%;background:${o.metMonthTarget ? '#10b981' : '#f59e0b'};"></div></div>
                  <div style="display:flex;justify-content:space-between;font-size:11.5px;color:var(--muted);margin-top:4px;" class="tabular"><span>${formatZAR(o.monthPaidCents)}</span><span>Target ${formatZAR(o.monthlyTargetCents)}</span></div>
                </div>
                <div class="soft-box" style="margin-top:10px;padding:9px 11px;">
                  <div style="display:flex;justify-content:space-between;font-size:11.5px;margin-bottom:3px;"><span style="color:var(--muted);">Total Saved</span><strong class="tabular">${formatZAR(o.contributedCents)}</strong></div>
                  <div style="display:flex;justify-content:space-between;font-size:11.5px;"><span style="color:var(--muted);">Payouts Received</span><strong class="tabular">${formatZAR(myPayouts)}</strong></div>
                </div>
              </div>
              <div style="display:flex;gap:6px;">
                <button type="button" data-quick-deposit="${o.id}" class="btn btn-soft-emerald btn-sm" style="flex:1;">+ Deposit</button>
                <button type="button" data-savings-payout="${o.id}" class="btn btn-outline btn-sm" style="flex:1;">Payout</button>
              </div>
            </div>
          `;
        }).join('')}
      </section>

      <section class="card">
        <div class="card-header"><div><h2 class="card-title">Member Deposit &amp; POP History</h2><p class="card-sub">Verified monthly contributions and proof-of-payment slips</p></div><span class="badge badge-slate">${recentDeposits.length} entries</span></div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Date</th><th>Member</th><th>Cycle</th><th>Method &amp; POP</th><th class="text-right">Amount</th></tr></thead>
            <tbody>
              ${recentDeposits.length === 0 ? `<tr><td colspan="5" style="text-align:center;color:var(--muted);padding:26px;">No deposits yet.</td></tr>` : recentDeposits.map(c => {
                const own = state.owners.find(o => o.id === c.ownerId);
                return `<tr>
                  <td class="tabular">${c.date}</td>
                  <td style="font-weight:600;">${escapeHtml(own ? own.name : c.ownerId)}</td>
                  <td>${formatMonthLabel(c.month)}</td>
                  <td>${escapeHtml(c.method)} ${c.popName ? `<button type="button" data-view-doc="${escapeHtml(c.popName)}" data-doc-key="${c.id}" class="btn btn-soft-sky btn-sm" style="margin-left:6px;">View POP</button>` : ''}</td>
                  <td class="text-right tabular" style="font-weight:700;color:var(--emerald);">+${formatZAR(c.amountCents)}</td>
                </tr>`;
              }).join('')}
            </tbody>
          </table>
        </div>
      </section>
    `;
  };

  const _baseRenderSettings = renderSettings;
  renderSettings = function () {
    const baseHtml = _baseRenderSettings();
    if (!isSavingsOnly() && !isHybridMode()) return baseHtml;
    const g = state.savingsGoal || { title: 'Group Savings Goal', targetCents: 10000000, targetDate: '2027-12-15', payoutStyle: 'Shared Goal Distribution' };
    const goalCard = `
      <section class="card card-pad">
        <h2 class="card-title">Joint Savings Goal &amp; Stokvel Rules</h2>
        <p class="card-sub" style="margin-bottom:12px;">Configure your shared group target and payout distribution style</p>
        <form id="savingsGoalForm" class="form-row" style="gap:12px;">
          <div class="field"><label for="sgTitle">Goal Name</label><input id="sgTitle" type="text" value="${escapeHtml(g.title)}" required /></div>
          <div class="field"><label for="sgTarget">Target Amount (ZAR)</label><input id="sgTarget" type="number" min="100" step="100" value="${(g.targetCents / 100).toFixed(0)}" required /></div>
          <div class="field"><label for="sgDate">Target Date</label><input id="sgDate" type="date" value="${escapeHtml(g.targetDate || '2027-12-15')}" /></div>
          <div class="field"><label for="sgStyle">Payout Style</label>
            <select id="sgStyle">
              <option value="Shared Goal Distribution" ${g.payoutStyle === 'Shared Goal Distribution' ? 'selected' : ''}>Shared Goal Distribution (Year-End Split)</option>
              <option value="Rotating Stokvel Turn" ${g.payoutStyle === 'Rotating Stokvel Turn' ? 'selected' : ''}>Rotating Stokvel (Monthly Member Turn)</option>
              <option value="Emergency / Investment Pool" ${g.payoutStyle === 'Emergency / Investment Pool' ? 'selected' : ''}>Long-Term Investment / Emergency Fund</option>
            </select>
          </div>
          <div style="grid-column:1/-1;display:flex;justify-content:flex-end;">
            <button type="submit" class="btn btn-primary">Save Savings Goal</button>
          </div>
        </form>
      </section>`;
    return goalCard + baseHtml;
  };

  function renderApprovals() {
    ensureJointFields();
    const me = getCurrentUser();
    const totalVoters = Math.max(1, state.owners.length);
    const quorumNeeded = Math.max(1, Math.ceil((totalVoters * (state.settings.approvalQuorumPct || 51)) / 100));
    const pending = state.proposals.filter(p => p.status === 'Pending');
    const history = state.proposals.filter(p => p.status !== 'Pending');

    return `
      <section class="card card-pad" style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px;">
        <div>
          <h2 class="card-title">Joint Governance &amp; Payout Approvals</h2>
          <p class="card-sub">Current quorum: <strong>${quorumNeeded} of ${totalVoters} member(s)</strong> (${state.settings.approvalQuorumPct || 51}%) must approve before execution.</p>
        </div>
        <button id="openProposalModalBtn" type="button" class="btn btn-primary">+ New Group Proposal</button>
      </section>

      <section class="card card-pad">
        <h2 class="card-title" style="margin-bottom:10px;">Pending Votes (${pending.length})</h2>
        <div style="display:flex;flex-direction:column;gap:10px;">
          ${pending.length === 0 ? `<div class="soft-box" style="text-align:center;color:var(--muted);padding:22px;">No pending proposals. Click <strong>+ New Group Proposal</strong> to request a joint payout or group expense.</div>` : pending.map(p => {
            const approves = (p.votes || []).filter(v => v.choice === 'approve');
            const rejects = (p.votes || []).filter(v => v.choice === 'reject');
            const myVote = (p.votes || []).find(v => v.userId === me.id || (me.email && v.email === me.email));
            const readyToExecute = approves.length >= quorumNeeded;
            return `
              <div class="approval-card ${readyToExecute ? 'approved' : 'pending'}">
                <div style="flex:1;min-width:240px;">
                  <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                    <span class="badge ${readyToExecute ? 'badge-emerald' : 'badge-amber'}">${escapeHtml(p.type)}</span>
                    <strong style="font-size:14.5px;" class="tabular">${formatZAR(p.amountCents)}</strong>
                    <span style="font-size:12.5px;color:var(--text);">→ ${escapeHtml(p.recipientName)}</span>
                  </div>
                  <div style="font-size:12.5px;color:#334155;margin-top:5px;">${escapeHtml(p.reason)}</div>
                  <div style="font-size:11.5px;color:var(--muted);margin-top:4px;">
                    Proposed by <strong>${escapeHtml(p.proposedBy)}</strong> on ${p.date} ·
                    Votes: <strong style="color:var(--emerald);">${approves.length} Approve</strong> / <strong style="color:var(--rose);">${rejects.length} Reject</strong>
                    (Need ${quorumNeeded})
                  </div>
                </div>
                <div style="display:flex;gap:7px;flex-wrap:wrap;align-items:center;">
                  ${!myVote ? `
                    <button type="button" data-vote-id="${p.id}" data-vote-choice="approve" class="btn btn-primary btn-sm">Approve</button>
                    <button type="button" data-vote-id="${p.id}" data-vote-choice="reject" class="btn btn-outline btn-sm" style="color:var(--rose);border-color:#fecdd3;">Reject</button>
                  ` : `<span class="badge badge-slate">You voted: ${escapeHtml(myVote.choice)}</span>`}
                  ${readyToExecute && isAdminRole() ? `<button type="button" data-exec-proposal="${p.id}" class="btn btn-dark btn-sm">Execute Payout</button>` : ''}
                </div>
              </div>
            `;
          }).join('')}
        </div>
      </section>

      <section class="card">
        <div class="card-header"><div><h2 class="card-title">Completed &amp; Rejected Proposals</h2><p class="card-sub">Full audit history of group decisions</p></div></div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Date</th><th>Type &amp; Recipient</th><th>Reason &amp; Approvers</th><th class="text-right">Amount</th><th>Status</th></tr></thead>
            <tbody>
              ${history.length === 0 ? `<tr><td colspan="5" style="text-align:center;color:var(--muted);padding:24px;">No completed proposals yet.</td></tr>` : history.map(p => {
                const approvers = (p.votes || []).filter(v => v.choice === 'approve').map(v => v.name).join(', ') || '—';
                return `<tr>
                  <td class="tabular">${p.date}</td>
                  <td><div style="font-weight:700;">${escapeHtml(p.type)}</div><div style="font-size:11.5px;color:var(--muted);">${escapeHtml(p.recipientName)}</div></td>
                  <td><div>${escapeHtml(p.reason)}</div><div style="font-size:11px;color:var(--muted);">Approved by: ${escapeHtml(approvers)}</div></td>
                  <td class="text-right tabular" style="font-weight:700;">${formatZAR(p.amountCents)}</td>
                  <td><span class="badge ${p.status === 'Executed' ? 'badge-emerald' : 'badge-rose'}">${escapeHtml(p.status)}</span></td>
                </tr>`;
              }).join('')}
            </tbody>
          </table>
        </div>
      </section>
    `;
  }

  // Unified Mode + Role Enforcement (properly restores buttons when switching member -> owner!)
  function applyModeAndRoleUI() {
    const sav = isSavingsOnly();
    const admin = isAdminRole();

    document.querySelectorAll('[data-lending-only="true"]').forEach(el => {
      el.style.display = sav ? 'none' : '';
    });
    document.querySelectorAll('[data-savings-only="true"]').forEach(el => {
      el.style.display = (sav && admin) ? 'inline-flex' : 'none';
    });

    const navOwners = document.getElementById('navOwnersLabel');
    if (navOwners) navOwners.textContent = sav ? 'Members & Savings' : 'Owners & Profits';
    const roleOwner = document.getElementById('roleOwnerBtn');
    if (roleOwner) roleOwner.textContent = sav ? 'Member Portal' : 'Owner Portal';
    const depBtn = document.getElementById('openDepositModalBtn');
    if (depBtn) depBtn.textContent = sav ? '+ Member Deposit' : '+ Owner Deposit';

    if (sav && ['borrowers', 'loans', 'compliance'].includes(state.currentView)) state.currentView = 'overview';
    if (sav && state.portalRole === 'debtor') state.portalRole = 'admin';

    const modeBadge = document.getElementById('activeProjectModeBadge');
    if (modeBadge) modeBadge.textContent = modeLabel(state.projectMode);

    const roleBadge = document.getElementById('sidebarRoleBadge');
    if (roleBadge) {
      roleBadge.textContent = (activeUserRole || 'owner').toUpperCase();
      roleBadge.className = 'badge ' + (admin ? 'badge-emerald' : 'badge-sky');
    }

    // Properly hide OR restore admin-only static buttons
    ['openLoanModalBtn', 'openRepaymentModalBtn', 'runRolloverBtn'].forEach(id => {
      const el = document.getElementById(id);
      if (!el) return;
      el.style.display = (!sav && admin) ? '' : 'none';
    });
    const resetBtn = document.getElementById('resetDemoBtn');
    if (resetBtn) resetBtn.style.display = admin ? '' : 'none';

    // Admin-only dynamic buttons inside mainContent
    document.querySelectorAll('#mainContent [data-reverse-id], #mainContent [data-approve-kyc], #mainContent [data-activate-dc], #mainContent [data-assign-unmatched], #mainContent [data-savings-payout], #mainContent [data-profit-owner], #mainContent #openAddOwnerBtn, #mainContent #ownersSavingsPayoutBtn, #mainContent #openAddBorrowerBtn, #mainContent [data-issue-borrower]').forEach(el => {
      el.style.display = admin ? '' : 'none';
    });
    document.querySelectorAll('#mainContent #settingsForm button[type="submit"], #mainContent #savingsGoalForm button[type="submit"]').forEach(btn => {
      btn.disabled = !admin;
      if (!admin) btn.textContent = 'Admin Only';
    });
  }

  const _baseRender = render;
  render = function () {
    ensureJointFields();
    if (isSavingsOnly() && ['borrowers', 'loans', 'compliance'].includes(state.currentView)) state.currentView = 'overview';
    _baseRender();

    if (isSavingsOnly()) {
      document.getElementById('sidebarNcrLabel').innerHTML = `<span class="pulse-dot"></span>JOINT SAVINGS`;
    }
    const badge = document.getElementById('navApprovalsBadge');
    const pCount = state.proposals.filter(p => p.status === 'Pending').length;
    if (badge) { badge.textContent = pCount; badge.style.display = pCount > 0 ? 'inline-block' : 'none'; }

    if (state.portalRole === 'admin' && state.currentView === 'approvals') {
      document.getElementById('pageTitle').textContent = VIEW_META.approvals.title;
      document.getElementById('pageSubtitle').textContent = VIEW_META.approvals.sub;
      document.getElementById('mainContent').innerHTML = renderApprovals();
      bindApprovalEvents();
    }
    applyModeAndRoleUI();
  };

  function openSavingsPayoutModalFor(ownerId) {
    if (!isAdminRole()) { showToast('Only project admins can record payouts directly. Use Joint Approvals to propose one.'); return; }
    const sel = document.getElementById('spOwnerSelect');
    sel.innerHTML = state.owners.map(o => `<option value="${o.id}">${escapeHtml(o.name)} (${escapeHtml(o.role)})</option>`).join('');
    if (ownerId) sel.value = ownerId;
    document.getElementById('spDate').value = new Date().toISOString().slice(0, 10);
    document.getElementById('spAmount').value = '2000';
    document.getElementById('spRef').value = `PAY-${Math.floor(1000 + Math.random() * 9000)}`;
    openModal('savingsPayoutModal');
  }

  function bindApprovalEvents() {
    const btn = document.getElementById('openProposalModalBtn');
    if (btn) btn.addEventListener('click', () => {
      const sel = document.getElementById('propRecipient');
      sel.innerHTML = state.owners.map(o => `<option value="${o.id}">${escapeHtml(o.name)} (${escapeHtml(o.role)})</option>`).join('') +
        `<option value="__group__">External / Shared Group Expense</option>`;
      document.getElementById('propReason').value = '';
      openModal('proposalModal');
    });

    document.querySelectorAll('[data-vote-id]').forEach(b => b.addEventListener('click', () => {
      const prop = state.proposals.find(x => x.id === b.dataset.voteId);
      if (!prop) return;
      const me = getCurrentUser();
      prop.votes = prop.votes || [];
      if (prop.votes.some(v => v.userId === me.id || (me.email && v.email === me.email))) return;
      prop.votes.push({ userId: me.id, email: me.email, name: me.name, choice: b.dataset.voteChoice, at: new Date().toISOString() });
      const rejects = prop.votes.filter(v => v.choice === 'reject').length;
      if (rejects > Math.floor(state.owners.length / 2)) prop.status = 'Rejected';
      saveState(); render();
      showToast(`Recorded your "${b.dataset.voteChoice}" vote`);
    }));

    document.querySelectorAll('[data-exec-proposal]').forEach(b => b.addEventListener('click', () => {
      if (!isAdminRole()) { showToast('Only project admins can execute approved payouts'); return; }
      const prop = state.proposals.find(x => x.id === b.dataset.execProposal);
      if (!prop || prop.status !== 'Pending') return;
      const m = computeMetrics();
      if (prop.amountCents > 0 && prop.type !== 'Rule Change') {
        if (prop.amountCents > m.availableLiquidityCents) { showToast('Insufficient pool cash'); return; }
        const approvers = (prop.votes || []).filter(v => v.choice === 'approve').map(v => v.name).join(', ');
        state.payouts = state.payouts || [];
        state.payouts.push({
          id: `PAY-${state.payouts.length + 101}`,
          ownerId: prop.recipientId === '__group__' ? (state.owners[0] ? state.owners[0].id : 'OWN-01') : prop.recipientId,
          date: new Date().toISOString().slice(0, 10),
          amountCents: prop.amountCents,
          ref: `${prop.id} (Approved: ${approvers})`
        });
      }
      prop.status = 'Executed';
      saveState(); render();
      showToast(`Executed ${prop.type} (${formatZAR(prop.amountCents)}) & posted to ledger`);
    }));
  }

  const _baseBindDynamic = bindDynamicEvents;
  bindDynamicEvents = function () {
    _baseBindDynamic();
    document.querySelectorAll('[data-savings-payout]').forEach(btn => btn.addEventListener('click', () => openSavingsPayoutModalFor(btn.dataset.savingsPayout)));
    const osp = document.getElementById('ownersSavingsPayoutBtn');
    if (osp) osp.addEventListener('click', () => openSavingsPayoutModalFor());
    const sgf = document.getElementById('savingsGoalForm');
    if (sgf) sgf.addEventListener('submit', e => {
      e.preventDefault();
      if (!isAdminRole()) return;
      state.savingsGoal = {
        title: document.getElementById('sgTitle').value.trim() || 'Group Savings Goal',
        targetCents: Math.round((parseFloat(document.getElementById('sgTarget').value) || 100000) * 100),
        targetDate: document.getElementById('sgDate').value || '2027-12-15',
        payoutStyle: document.getElementById('sgStyle').value
      };
      saveState(); render(); showToast('Savings goal updated');
    });
  };

  // ===========================================================================
  // 4. Single Conflict-Safe Cloud Save + Normalized Ledger Mirror + Live Sync
  // ===========================================================================
  const _localSaveState = saveState;
  saveState = function () {
    _localSaveState();
    if (!hasCloud || !session || !activeProject) return;

    clearTimeout(syncTimer);
    syncTimer = setTimeout(async () => {
      const payload = {
        state_json: state,
        updated_at: new Date().toISOString()
      };
      if (isAdminRole()) {
        payload.name = (state.settings && state.settings.businessName) || activeProject.name;
      }
      activeProject.state_json = state;
      if (payload.name) activeProject.name = payload.name;
      updateProjectSwitcherUI();

      try {
        const lockClause = lastSyncedAt ? `&updated_at=eq.${encodeURIComponent(lastSyncedAt)}` : '';
        const rows = await dbFetch(`/rest/v1/projects?id=eq.${encodeURIComponent(activeProject.id)}${lockClause}`, {
          method: 'PATCH',
          headers: { 'Prefer': 'return=representation' },
          body: JSON.stringify(payload)
        });
        if (Array.isArray(rows) && rows[0] && rows[0].updated_at) {
          activeProject.updated_at = rows[0].updated_at;
          lastSyncedAt = rows[0].updated_at; // Keeps poller in exact sync — zero false-positive toasts!
        } else if (Array.isArray(rows) && rows.length === 0 && lockClause) {
          const latest = await dbFetch(`/rest/v1/projects?id=eq.${encodeURIComponent(activeProject.id)}&select=*`);
          if (Array.isArray(latest) && latest[0]) {
            selectProject(latest[0]);
            showToast('Synced newer change from another group member (conflict prevented)');
          }
        }
      } catch (e) {
        showToast('Cloud save error: ' + e.message);
      }
    }, 450);

    // Mirror recent ledger entries into normalized public.ledger_entries
    clearTimeout(mirrorTimer);
    mirrorTimer = setTimeout(() => {
      try {
        const entries = computeLedger().slice(-5);
        const rows = entries.map(e => ({
          project_id: activeProject.id,
          workspace_id: activeProject.id,
          external_id: `${activeProject.id}:${e.id}`,
          entry_type: e.type,
          party_name: e.party,
          amount_cents: e.displayCents,
          is_cash: Boolean(e.isCash),
          reference: e.ref || '',
          pop_storage_path: (state.storagePaths && state.storagePaths[e.id]) || '',
          notes: e.note || ''
        }));
        if (rows.length > 0) {
          dbFetch('/rest/v1/ledger_entries?on_conflict=external_id', {
            method: 'POST',
            headers: { 'Prefer': 'resolution=ignore-duplicates' },
            body: JSON.stringify(rows)
          }).catch(() => {});
        }
      } catch (e) {}
    }, 900);
  };

  // Mark cloud unmatched deposit as Matched when assigned
  const _origAssignSubmit = document.getElementById('assignForm');
  if (_origAssignSubmit) {
    _origAssignSubmit.addEventListener('submit', () => {
      const id = document.getElementById('assignDepositId').value;
      const u = (state.unmatchedDeposits || []).find(x => x.id === id);
      if (u && u.fromCloud && hasCloud && session) {
        dbFetch(`/rest/v1/unmatched_deposits?external_id=eq.${encodeURIComponent(u.id)}`, {
          method: 'PATCH',
          body: JSON.stringify({ status: 'Matched' })
        }).catch(() => {});
      }
    });
  }

  async function syncActiveProject(showFeedback) {
    if (!hasCloud || !session || !activeProject || isPolling) return;
    isPolling = true;
    const pill = document.getElementById('syncNowBtn');
    if (pill) { pill.classList.add('syncing'); pill.textContent = '↻ Syncing...'; }
    try {
      // A. Pull latest project state only if remote updated_at is newer than our lastSyncedAt
      const pRows = await dbFetch(`/rest/v1/projects?id=eq.${encodeURIComponent(activeProject.id)}&select=*`);
      if (Array.isArray(pRows) && pRows[0]) {
        const remote = pRows[0];
        if (remote.updated_at && remote.updated_at !== lastSyncedAt) {
          lastSyncedAt = remote.updated_at;
          activeProject = remote;
          if (remote.state_json && Array.isArray(remote.state_json.owners)) {
            state = remote.state_json;
            state.projectMode = remote.mode || state.projectMode;
            render();
            showToast('Synced latest update from your group');
          }
        }
      }

      // B. Sync project_members -> role + auto-add joined users into state.owners
      await loadProjectMembersAndSyncRoster();

      // C. Pull pending auto-detected bank deposits for this project
      const uRows = await dbFetch(`/rest/v1/unmatched_deposits?project_id=eq.${encodeURIComponent(activeProject.id)}&status=eq.Pending&order=created_at.desc`);
      if (Array.isArray(uRows) && uRows.length > 0) {
        state.unmatchedDeposits = state.unmatchedDeposits || [];
        const existingIds = new Set(state.unmatchedDeposits.map(x => x.id));
        let added = 0;
        uRows.forEach(r => {
          if (!existingIds.has(r.external_id)) {
            state.unmatchedDeposits.unshift({
              id: r.external_id,
              date: (r.created_at || new Date().toISOString()).slice(0, 10),
              bank: r.bank_sender || 'Bank Alert',
              amountCents: Number(r.amount_cents) || 0,
              rawRef: 'Auto-Detected',
              rawText: r.raw_text || '',
              status: 'Pending',
              fromCloud: true
            });
            added++;
          }
        });
        if (added > 0) {
          saveState();
          render();
          showToast(`Detected ${added} new bank deposit(s) automatically`);
        }
      }
      if (showFeedback) showToast('Workspace is up to date');
    } catch (e) {
      if (showFeedback) showToast('Sync error: ' + e.message);
    } finally {
      isPolling = false;
      if (pill) { pill.classList.remove('syncing'); pill.textContent = '↻ Live Sync'; }
    }
  }

  async function loadProjectMembersAndSyncRoster() {
    const box = document.getElementById('projectMembersContainer');
    if (!activeProject || !hasCloud || !session) {
      if (box) box.innerHTML = `<div class="soft-box" style="color:var(--muted);">Sign in with Supabase Cloud to manage multi-user project members.</div>`;
      return;
    }
    try {
      const members = await dbFetch(`/rest/v1/project_members?project_id=eq.${encodeURIComponent(activeProject.id)}&select=*&order=joined_at.asc`);
      if (!Array.isArray(members)) return;
      const me = getCurrentUser();
      const myRow = members.find(m => m.user_id === me.id);
      if (myRow && myRow.role) {
        activeUserRole = myRow.role;
      }

      // Auto-register joined members into state.owners
      let rosterChanged = false;
      const defaultTarget = (state.owners[0] && state.owners[0].monthlyTargetCents) || 200000;
      members.forEach(mem => {
        const memEmail = (mem.email || '').toLowerCase();
        const memName = mem.full_name || (mem.email ? mem.email.split('@')[0] : 'Member');
        const existing = state.owners.find(o =>
          (o.userId && o.userId === mem.user_id) ||
          (o.email && memEmail && o.email.toLowerCase() === memEmail) ||
          o.name.toLowerCase() === memName.toLowerCase()
        );
        if (!existing) {
          state.owners.push({
            id: `OWN-${String(state.owners.length + 1).padStart(2, '0')}`,
            userId: mem.user_id,
            email: mem.email || '',
            name: memName,
            role: mem.role === 'owner' ? 'Group Admin' : (mem.role === 'admin' ? 'Co-Admin' : 'Group Member'),
            monthlyTargetCents: defaultTarget,
            joined: (mem.joined_at || new Date().toISOString()).slice(0, 10),
            profitWithdrawnCents: 0,
            profitReinvestedCents: 0
          });
          rosterChanged = true;
        } else if (!existing.userId) {
          existing.userId = mem.user_id;
          existing.email = mem.email || existing.email || '';
          rosterChanged = true;
        }
      });

      const myOwner = state.owners.find(o => o.userId === me.id || (o.email && me.email && o.email.toLowerCase() === me.email.toLowerCase()));
      if (myOwner) state.activeOwnerPortalId = myOwner.id;

      if (rosterChanged) {
        saveState();
        render();
      } else {
        applyModeAndRoleUI();
      }

      if (box) {
        const admin = isAdminRole();
        box.innerHTML = members.map(r => {
          const isMe = r.user_id === me.id;
          const canManage = admin && r.role !== 'owner' && !isMe;
          const nextRole = r.role === 'admin' ? 'member' : 'admin';
          return `
            <div class="project-list-item">
              <div>
                <div style="font-weight:700;font-size:13px;">${escapeHtml(r.full_name || r.email || 'Member')} ${isMe ? '<span style="font-weight:500;color:var(--muted);">(You)</span>' : ''}</div>
                <div style="font-size:11.5px;color:var(--muted);">${escapeHtml(r.email || '')}</div>
              </div>
              <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                <span class="badge ${r.role === 'owner' ? 'badge-emerald' : r.role === 'admin' ? 'badge-sky' : 'badge-slate'}" style="text-transform:capitalize;">${escapeHtml(r.role)}</span>
                ${canManage ? `
                  <button type="button" data-set-role-id="${r.id}" data-next-role="${nextRole}" class="btn btn-outline btn-sm" style="padding:3px 7px;font-size:10.5px;">Make ${nextRole}</button>
                  <button type="button" data-remove-member-id="${r.id}" class="btn btn-outline btn-sm" style="padding:3px 7px;font-size:10.5px;color:var(--rose);border-color:#fecdd3;">Remove</button>
                ` : ''}
              </div>
            </div>
          `;
        }).join('');
        box.querySelectorAll('[data-set-role-id]').forEach(btn => btn.addEventListener('click', async () => {
          try {
            await dbFetch(`/rest/v1/project_members?id=eq.${encodeURIComponent(btn.dataset.setRoleId)}`, {
              method: 'PATCH', body: JSON.stringify({ role: btn.dataset.nextRole })
            });
            showToast(`Updated role to ${btn.dataset.nextRole}`);
            loadProjectMembersAndSyncRoster();
          } catch (e) { showToast(e.message); }
        }));
        box.querySelectorAll('[data-remove-member-id]').forEach(btn => btn.addEventListener('click', async () => {
          if (!window.confirm('Remove this member from the project?')) return;
          try {
            await dbFetch(`/rest/v1/project_members?id=eq.${encodeURIComponent(btn.dataset.removeMemberId)}`, { method: 'DELETE' });
            showToast('Member removed');
            loadProjectMembersAndSyncRoster();
          } catch (e) { showToast(e.message); }
        }));
      }
    } catch (e) {}
  }

  // ===========================================================================
  // 5. Project Switcher, Hub UI & Auth Event Handlers
  // ===========================================================================
  function updateUserUI() {
    const card = document.getElementById('sidebarUserCard');
    if (session && session.user) {
      const me = getCurrentUser();
      document.getElementById('sidebarUserName').textContent = me.name;
      document.getElementById('sidebarUserEmail').textContent = me.email;
      card.style.display = 'flex';
    } else {
      card.style.display = 'none';
    }
  }

  function updateProjectSwitcherUI() {
    const nameEl = document.getElementById('activeProjectName');
    const modeEl = document.getElementById('activeProjectModeBadge');
    const codeEl = document.getElementById('activeProjectJoinCode');
    const hubCopyBtn = document.getElementById('copyHubJoinCodeBtn');
    if (activeProject) {
      nameEl.textContent = activeProject.name;
      modeEl.textContent = modeLabel(activeProject.mode);
      codeEl.textContent = `Code: ${activeProject.join_code}`;
      if (hubCopyBtn) hubCopyBtn.textContent = `Copy Code: ${activeProject.join_code}`;
    } else {
      nameEl.textContent = (state.settings && state.settings.businessName) || 'Local Workspace';
      modeEl.textContent = modeLabel(state.projectMode || 'lending');
      codeEl.textContent = 'Local Mode';
      if (hubCopyBtn) hubCopyBtn.textContent = 'Local Mode';
    }
  }

  function selectProject(proj) {
    activeProject = proj;
    lastSyncedAt = proj.updated_at || '';
    localStorage.setItem(ACTIVE_PROJ_KEY, proj.id);
    if (proj.state_json && Array.isArray(proj.state_json.owners)) {
      state = proj.state_json;
      state.projectMode = proj.mode || state.projectMode || 'lending';
      if (!state.settings) state.settings = getDefaultState().settings;
      state.settings.businessName = proj.name;
    } else {
      state = window.buildFreshProjectState(proj.name, proj.mode || 'lending', getCurrentUser().name, 200000, 10000000, 'Group Savings Goal', false);
    }
    updateProjectSwitcherUI();
    render();
    loadProjectMembersAndSyncRoster();
  }

  function renderProjectList() {
    const box = document.getElementById('projectListContainer');
    if (!box) return;
    if (!userProjects.length) {
      box.innerHTML = `<div class="soft-box" style="text-align:center;padding:20px;">
        <div style="font-weight:700;margin-bottom:6px;">No projects yet</div>
        <div style="font-size:12px;color:var(--muted);margin-bottom:12px;">Create your first Joint Savings Club or Micro-Lending Pool, or join one with a code.</div>
        <button type="button" id="emptyCreateProjBtn" class="btn btn-primary btn-sm">+ Create Your First Project</button>
      </div>`;
      const btn = document.getElementById('emptyCreateProjBtn');
      if (btn) btn.addEventListener('click', () => switchHubTab('create'));
      return;
    }
    box.innerHTML = userProjects.map(p => {
      const isAct = activeProject && activeProject.id === p.id;
      return `
        <div class="project-list-item ${isAct ? 'active' : ''}">
          <div>
            <div style="font-weight:700;font-size:13.5px;">${escapeHtml(p.name)} <span class="badge badge-sky" style="margin-left:6px;">${modeLabel(p.mode)}</span></div>
            <div class="mono" style="font-size:11px;color:var(--muted);margin-top:2px;">Join Code: ${escapeHtml(p.join_code)}</div>
          </div>
          <div>${isAct ? `<span class="badge badge-emerald">Active</span>` : `<button type="button" data-open-proj="${p.id}" class="btn btn-dark btn-sm">Open</button>`}</div>
        </div>
      `;
    }).join('');
    box.querySelectorAll('[data-open-proj]').forEach(btn => btn.addEventListener('click', () => {
      const p = userProjects.find(x => x.id === btn.dataset.openProj);
      if (p) { selectProject(p); closeModal('projectHubModal'); showToast(`Switched to ${p.name}`); }
    }));
  }

  function switchHubTab(tab) {
    document.querySelectorAll('[data-hub-tab]').forEach(b => b.classList.toggle('active', b.dataset.hubTab === tab));
    document.getElementById('hubTabMy').style.display = tab === 'my' ? 'flex' : 'none';
    document.getElementById('createProjectForm').style.display = tab === 'create' ? 'flex' : 'none';
    document.getElementById('joinProjectForm').style.display = tab === 'join' ? 'flex' : 'none';
    document.getElementById('hubTabTeam').style.display = tab === 'team' ? 'flex' : 'none';
    if (tab === 'my') renderProjectList();
    if (tab === 'team') loadProjectMembersAndSyncRoster();
  }

  async function loadUserProjects() {
    try {
      const rows = await dbFetch('/rest/v1/projects?select=*&order=created_at.asc');
      userProjects = Array.isArray(rows) ? rows : [];
      renderProjectList();
      if (userProjects.length === 0) {
        activeProject = null;
        updateProjectSwitcherUI();
        openModal('projectHubModal');
        switchHubTab('create');
      } else {
        const savedId = localStorage.getItem(ACTIVE_PROJ_KEY);
        const match = userProjects.find(p => p.id === savedId) || userProjects[0];
        selectProject(match);
      }
    } catch (e) {
      showToast('Could not load projects: ' + e.message);
    }
  }

  function openAuthGate(msg, showRecoveryForm) {
    clearAuthAlert();
    if (msg) showAuthAlert(msg, 'error');
    const authCard = document.getElementById('authMainCard');
    const recCard = document.getElementById('authRecoveryCard');
    if (authCard && recCard) {
      authCard.style.display = showRecoveryForm ? 'none' : 'block';
      recCard.style.display = showRecoveryForm ? 'block' : 'none';
    }
    document.getElementById('authOverlay').classList.add('open');
  }
  function closeAuthGate() {
    document.getElementById('authOverlay').classList.remove('open');
  }

  // Hide offline sandbox button when Supabase Cloud is configured
  if (hasCloud) {
    const offWrap = document.getElementById('authOfflineWrap');
    if (offWrap) offWrap.style.display = 'none';
  }

  function setAuthMode(m) {
    authMode = m;
    clearAuthAlert();
    document.getElementById('authTabSignIn').classList.toggle('active', m === 'signin');
    document.getElementById('authTabSignUp').classList.toggle('active', m === 'signup');
    document.getElementById('authNameWrap').style.display = m === 'signup' ? 'block' : 'none';
    document.getElementById('authSubmitBtn').textContent = m === 'signup' ? 'Create Account' : 'Sign In to Workspace';
  }
  document.getElementById('authTabSignIn').addEventListener('click', () => setAuthMode('signin'));
  document.getElementById('authTabSignUp').addEventListener('click', () => setAuthMode('signup'));

  document.getElementById('authForm').addEventListener('submit', async e => {
    e.preventDefault();
    clearAuthAlert();
    const email = document.getElementById('authEmail').value.trim();
    const password = document.getElementById('authPassword').value;
    const fullName = document.getElementById('authFullName').value.trim();
    const btn = document.getElementById('authSubmitBtn');
    btn.disabled = true;
    try {
      if (authMode === 'signup') {
        const data = await authRequest('/auth/v1/signup', { email, password, data: { full_name: fullName || email.split('@')[0] } }, false);
        if (data && data.access_token) {
          persistSession(data);
          updateUserUI();
          closeAuthGate();
          await loadUserProjects();
        } else {
          showAuthAlert('Account created! Check your inbox to confirm your email, then sign in.', 'success');
          setAuthMode('signin');
        }
      } else {
        const data = await authRequest('/auth/v1/token?grant_type=password', { email, password }, false);
        persistSession(data);
        updateUserUI();
        closeAuthGate();
        await loadUserProjects();
      }
    } catch (err) {
      showAuthAlert(err.message || 'Authentication failed', 'error');
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('forgotPasswordBtn').addEventListener('click', async () => {
    const email = (document.getElementById('authEmail').value || '').trim();
    if (!email) { showAuthAlert('Enter your email address above first, then click Forgot password.', 'error'); return; }
    if (!hasCloud) { showAuthAlert('Password reset requires Supabase Cloud.', 'error'); return; }
    const btn = document.getElementById('forgotPasswordBtn');
    btn.disabled = true;
    try {
      const recoverPayload = isLocalCapacitor ? { email } : { email, redirect_to: window.location.origin };
      await authRequest('/auth/v1/recover', recoverPayload, false);
      showAuthAlert(`Password reset link sent to ${email}. Check your inbox.`, 'success');
    } catch (err) {
      showAuthAlert(err.message || 'Could not send reset email', 'error');
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('recoveryForm').addEventListener('submit', async e => {
    e.preventDefault();
    const pw1 = document.getElementById('recNewPassword').value;
    const pw2 = document.getElementById('recConfirmPassword').value;
    const alertEl = document.getElementById('recAlert');
    if (pw1.length < 6) { alertEl.textContent = 'Password must be at least 6 characters.'; alertEl.className = 'auth-alert error'; return; }
    if (pw1 !== pw2) { alertEl.textContent = 'Passwords do not match.'; alertEl.className = 'auth-alert error'; return; }
    const btn = document.getElementById('recSubmitBtn');
    btn.disabled = true;
    try {
      const res = await fetch(base + '/auth/v1/user', {
        method: 'PUT',
        headers: { 'apikey': apiKey, 'Authorization': 'Bearer ' + recoveryAccessToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: pw1 })
      });
      if (!res.ok) throw new Error('Reset link expired or invalid.');
      window.location.hash = '';
      recoveryAccessToken = '';
      openAuthGate(null, false);
      showAuthAlert('Password updated! Sign in with your new password.', 'success');
    } catch (err) {
      alertEl.textContent = err.message;
      alertEl.className = 'auth-alert error';
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('authLocalDemoBtn').addEventListener('click', () => {
    closeAuthGate();
    updateProjectSwitcherUI();
    render();
  });

  document.getElementById('signOutBtn').addEventListener('click', async () => {
    try { if (hasCloud && session) await authRequest('/auth/v1/logout', null, true); } catch (e) {}
    persistSession(null);
    activeProject = null;
    userProjects = [];
    lastSyncedAt = '';
    updateUserUI();
    openAuthGate();
  });

  // Hub, Payout, Proposal & Sync Buttons
  document.getElementById('openProjectHubBtn').addEventListener('click', () => { openModal('projectHubModal'); switchHubTab('my'); });
  document.querySelectorAll('[data-hub-tab]').forEach(b => b.addEventListener('click', () => switchHubTab(b.dataset.hubTab)));
  document.querySelectorAll('[data-select-mode]').forEach(card => card.addEventListener('click', () => {
    const mode = card.dataset.selectMode;
    document.getElementById('newProjMode').value = mode;
    document.querySelectorAll('[data-select-mode]').forEach(c => c.classList.toggle('active', c.dataset.selectMode === mode));
    const showGoal = mode === 'savings' || mode === 'hybrid';
    document.getElementById('newProjGoalWrap').style.display = showGoal ? 'block' : 'none';
    document.getElementById('newProjGoalTitleWrap').style.display = showGoal ? 'block' : 'none';
  }));

  document.getElementById('activeProjectJoinCode').addEventListener('click', () => { if (activeProject && activeProject.join_code) copyTextFallback(activeProject.join_code); });
  document.getElementById('copyHubJoinCodeBtn').addEventListener('click', () => { if (activeProject && activeProject.join_code) copyTextFallback(activeProject.join_code); });
  document.getElementById('syncNowBtn').addEventListener('click', () => syncActiveProject(true));
  document.getElementById('openSavingsPayoutTopBtn').addEventListener('click', () => openSavingsPayoutModalFor());

  document.getElementById('savingsPayoutForm').addEventListener('submit', e => {
    e.preventDefault();
    if (!isAdminRole()) return;
    const ownerId = document.getElementById('spOwnerSelect').value;
    const amtCents = Math.round((parseFloat(document.getElementById('spAmount').value) || 0) * 100);
    if (!ownerId || amtCents <= 0) return;
    if (amtCents > computeMetrics().availableLiquidityCents) { showToast('Amount exceeds available pool balance'); return; }
    state.payouts = state.payouts || [];
    state.payouts.push({
      id: `PAY-${state.payouts.length + 101}`,
      ownerId,
      date: document.getElementById('spDate').value || new Date().toISOString().slice(0, 10),
      amountCents: amtCents,
      ref: document.getElementById('spRef').value.trim() || document.getElementById('spType').value
    });
    saveState(); closeModal('savingsPayoutModal'); render();
    showToast(`Recorded ${formatZAR(amtCents)} member payout`);
  });

  document.getElementById('proposalForm').addEventListener('submit', e => {
    e.preventDefault();
    ensureJointFields();
    const me = getCurrentUser();
    const recId = document.getElementById('propRecipient').value;
    const recOwner = state.owners.find(o => o.id === recId);
    const amtCents = Math.round((parseFloat(document.getElementById('propAmount').value) || 0) * 100);
    const prop = {
      id: `PROP-${state.proposals.length + 101}`,
      date: new Date().toISOString().slice(0, 10),
      type: document.getElementById('propType').value,
      recipientId: recId,
      recipientName: recOwner ? recOwner.name : 'Shared Group Expense',
      amountCents: amtCents,
      reason: document.getElementById('propReason').value.trim(),
      proposedBy: me.name,
      status: 'Pending',
      votes: [{ userId: me.id, email: me.email, name: me.name, choice: 'approve', at: new Date().toISOString() }]
    };
    state.proposals.unshift(prop);
    saveState(); closeModal('proposalModal'); render();
    showToast(`Proposal ${prop.id} submitted for group vote`);
  });

  document.getElementById('createProjectForm').addEventListener('submit', async e => {
    e.preventDefault();
    const name = document.getElementById('newProjName').value.trim();
    const mode = document.getElementById('newProjMode').value;
    const monthlyTargetCents = Math.round((parseFloat(document.getElementById('newProjMonthlyTarget').value) || 2000) * 100);
    const goalTargetCents = Math.round((parseFloat(document.getElementById('newProjGoalTarget').value) || 100000) * 100);
    const goalTitle = document.getElementById('newProjGoalTitle').value.trim() || 'Group Savings Goal';
    const useDemo = document.getElementById('newProjStarter').value === 'demo';
    const me = getCurrentUser();
    const initialState = window.buildFreshProjectState(name, mode, me.name, monthlyTargetCents, goalTargetCents, goalTitle, useDemo);

    if (!hasCloud || !session) {
      state = initialState;
      activeProject = null;
      _localSaveState();
      updateProjectSwitcherUI();
      closeModal('projectHubModal');
      render();
      showToast(`Created local ${modeLabel(mode)} workspace`);
      return;
    }

    const btn = document.getElementById('createProjSubmitBtn');
    btn.disabled = true;
    try {
      const created = await dbFetch('/rest/v1/rpc/create_project_with_owner', {
        method: 'POST',
        body: JSON.stringify({ p_name: name, p_mode: mode, p_state: initialState, p_full_name: me.name })
      });
      if (created && created.id) {
        userProjects.push(created);
        selectProject(created);
        document.getElementById('createProjectForm').reset();
        closeModal('projectHubModal');
        showToast(`Created "${created.name}" (${modeLabel(created.mode)})`);
      }
    } catch (err) {
      showToast('Could not create project: ' + err.message);
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('joinProjectForm').addEventListener('submit', async e => {
    e.preventDefault();
    if (!hasCloud || !session) { showToast('Sign in to join a cloud project'); return; }
    const code = document.getElementById('joinCodeInput').value.trim().toUpperCase();
    const btn = document.getElementById('joinProjSubmitBtn');
    btn.disabled = true;
    try {
      const joined = await dbFetch('/rest/v1/rpc/join_project_by_code', {
        method: 'POST',
        body: JSON.stringify({ p_join_code: code, p_full_name: getCurrentUser().name })
      });
      if (joined && joined.id) {
        if (!userProjects.some(p => p.id === joined.id)) userProjects.push(joined);
        selectProject(joined);
        document.getElementById('joinProjectForm').reset();
        closeModal('projectHubModal');
        showToast(`Joined "${joined.name}"!`);
      }
    } catch (err) {
      showToast(err.message || 'Invalid join code');
    } finally {
      btn.disabled = false;
    }
  });

  // Boot Sequence + Background Polling
  window.addEventListener('load', async () => {
    // Check for Supabase Password Recovery redirect hash
    const hash = window.location.hash || '';
    if (hasCloud && hash.includes('type=recovery') && hash.includes('access_token=')) {
      const params = new URLSearchParams(hash.replace(/^#/, ''));
      recoveryAccessToken = params.get('access_token') || '';
      if (recoveryAccessToken) {
        openAuthGate(null, true);
        return;
      }
    }
    if (!hasCloud) {
      updateProjectSwitcherUI();
      applyModeAndRoleUI();
      return;
    }
    const saved = loadSession();
    if (saved && saved.access_token) {
      session = saved;
      updateUserUI();
      await loadUserProjects();
    } else {
      openAuthGate(null, false);
    }
  });

  setInterval(() => {
    if (document.visibilityState === 'visible') syncActiveProject(false);
  }, 15000);
})();
