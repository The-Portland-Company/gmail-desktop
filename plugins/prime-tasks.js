// Prime Agent — Tasks panel.
// A dockable side drawer (left or right) that turns the visible inbox into a task
// list: each email is one task with an action (Read / Act / Archive / Delete),
// grouped by Sender or Label, with search / sort / filter. Check a task to queue
// it for a sub-agent, edit its instruction, or archive/delete it outright. Queued
// tasks are handed to the Prime Agent chat as a NEW chat session (never interrupts
// a run already in flight). Runs in the page's main world (CSP-free) via preload.
(function () {
  if (window.__primeTasksWidget) return;
  window.__primeTasksWidget = true;

  /* ---------------------------------------------------------- persistence --- */
  var LS_META = 'prime-tasks.meta';      // { threadId: {action, queued, note} }
  var LS_SIDE = 'prime-tasks.side';      // left | right
  var LS_GROUP = 'prime-tasks.group';    // sender | label
  var LS_SORT = 'prime-tasks.sort';      // date | sender | unread
  var LS_FILTER = 'prime-tasks.filter';  // all | unread | queued
  function lget(k, d) { try { var v = localStorage.getItem(k); return v === null ? d : v; } catch (e) { return d; } }
  function lset(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }
  function loadMeta() { try { return JSON.parse(localStorage.getItem(LS_META) || '{}') || {}; } catch (e) { return {}; } }
  var meta = loadMeta();
  function saveMeta() { try { localStorage.setItem(LS_META, JSON.stringify(meta)); } catch (e) {} }
  function metaFor(id) { if (!meta[id]) meta[id] = { action: 'read', queued: false, note: '' }; return meta[id]; }

  var LS_MODE = 'prime-tasks.mode';      // inbox | agent
  var side = lget(LS_SIDE, 'left');
  var mode = lget(LS_MODE, 'inbox');
  var group = lget(LS_GROUP, 'sender');
  var sort = lget(LS_SORT, 'date');
  var filter = lget(LS_FILTER, 'all');

  /* ----------------------------------------------------------- read inbox --- */
  function txt(el) { return el ? (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim() : ''; }
  function cleanName(n, email) {
    n = String(n || '').replace(/\s+/g, ' ').trim();
    var via = n.match(/^(.+?):?\s+via\s+.+$/i); if (via) n = via[1];
    n = n.replace(/^['"]+|['"]+$/g, '').trim();
    if (!n || n.indexOf('@') > -1) {
      var h = String(email || '').split('@')[1];
      if (h) { var p = h.toLowerCase().split('.'); var b = p[Math.max(p.length - 2, 0)] || n; n = b.charAt(0).toUpperCase() + b.slice(1); }
    }
    return n || '(unknown sender)';
  }
  function scan() {
    var rows = [].slice.call(document.querySelectorAll('div[role=main] tr.zA'));
    var seen = {}, out = [];
    rows.forEach(function (r) {
      var el = r.querySelector('[data-legacy-thread-id]');
      var id = (el && el.getAttribute('data-legacy-thread-id')) || r.id || '';
      if (!id || seen[id]) return; seen[id] = 1;
      var sp = r.querySelector('span.yP[email], span[email]');
      var email = (sp && sp.getAttribute('email')) || '';
      out.push({
        id: id, threadId: (el && el.getAttribute('data-legacy-thread-id')) || '',
        from: cleanName(sp && (sp.getAttribute('name') || sp.innerText), email),
        email: email,
        subject: txt(r.querySelector('.bog')) || '(no subject)',
        snippet: txt(r.querySelector('.y2')).replace(/^[-–—]\s*/, ''),
        date: txt(r.querySelector('td.xW span[title]') || r.querySelector('td.xW')),
        unread: r.classList.contains('zE'),
        labels: [].slice.call(r.querySelectorAll('.av')).map(function (e) { return txt(e); }).filter(Boolean),
        idx: out.length
      });
    });
    return out;
  }
  // Acting on a row. Gmail reuses row elements, so the row is looked up by thread id
  // at click time (never a stored element) and re-checked before every event.
  // Returns false if it can't be sure.
  var ACTS = {
    archive: 'li[data-tooltip="Archive"], li.brq, [aria-label="Archive"]',
    delete: 'li[data-tooltip="Delete"], li.bru, [aria-label="Delete"]'
  };
  function rowIsThread(row, id) {
    var els = [].slice.call(row.querySelectorAll('[data-legacy-thread-id]'));
    return row.isConnected && els.length > 0 && els.every(function (x) { return x.getAttribute('data-legacy-thread-id') === id; });
  }
  function clickInRow(id, find) {
    try {
      var row = [].slice.call(document.querySelectorAll('div[role=main] tr.zA')).filter(function (r) { return rowIsThread(r, id); })[0];
      var el = row && find(row); if (!el) return false;
      return ['mouseover', 'mousedown', 'mouseup', 'click'].every(function (t) {
        if (!rowIsThread(row, id) || !row.contains(el)) return false;
        el.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, view: window }));
        return true;
      });
    } catch (e) { return false; }
  }
  // Archive / Delete through Gmail's own per-row controls.
  function rowAction(id, name) { return clickInRow(id, function (row) { return row.querySelector(ACTS[name]); }); }
  // Open the conversation by clicking the row's subject span (plain text, not a
  // link — so any URL inside the snippet/body isn't what gets followed).
  function openRow(id) { return clickInRow(id, function (row) { return row.querySelector('.bog') || row.querySelector('span.bqe, .y6') || row; }); }

  /* --------------------------------------------------------------- shell --- */
  var host = document.createElement('div');
  host.id = 'prime-tasks-host';
  host.setAttribute('data-darkreader-ignore', '');
  host.style.cssText = 'all:initial;position:fixed;z-index:2147483646;';
  document.documentElement.appendChild(host);
  var root = host.attachShadow({ mode: 'open' });
  // Keep Dark Reader out of our shadow DOM (it injects sheets that draw stray lines).
  try { Object.defineProperty(root, 'adoptedStyleSheets', { configurable: true, get: function () { return []; }, set: function () {} }); } catch (e) {}

  var ACTION = {
    read: { label: 'Read', ic: '👁', cls: 'a-read' },
    act: { label: 'Act', ic: '⚡', cls: 'a-act' },
    archive: { label: 'Archive', ic: '🗃', cls: 'a-arch' },
    delete: { label: 'Delete', ic: '🗑', cls: 'a-del' }
  };

  root.innerHTML = `
  <style>
    :host { all: initial; }
    * { box-sizing: border-box; font-family: -apple-system, 'Segoe UI', Roboto, sans-serif; }
    .tab {
      position: fixed; top: 50%; transform: translateY(-50%);
      width: 30px; height: 112px; cursor: pointer; border: none;
      background: #1b1c1f; color: #e8eaed; box-shadow: 0 6px 20px rgba(0,0,0,.45);
      display: flex; align-items: center; justify-content: center; font-size: 11px;
      letter-spacing: .04em; writing-mode: vertical-rl; text-orientation: mixed; z-index: 2;
    }
    .tab .cnt { position:absolute; top:6px; left:50%; transform:translateX(-50%); writing-mode:horizontal-tb;
      background:#3b82f6; color:#fff; border-radius:9px; font-size:10px; min-width:16px; height:16px; line-height:16px; text-align:center; display:none; }
    .tab.has .cnt { display:block; }
    .tab.left  { left: 0; border-radius: 0 10px 10px 0; }
    .tab.right { right: 0; border-radius: 10px 0 0 10px; }

    .drawer {
      position: fixed; top: 0; bottom: 0; width: 380px; max-width: 92vw;
      background: #202124; color: #e8eaed; border: 1px solid #3c4043;
      box-shadow: 0 0 48px rgba(0,0,0,.55); display: none; flex-direction: column;
    }
    .drawer.open { display: flex; }
    .drawer.left  { left: 0;  border-width: 0 1px 0 0; }
    .drawer.right { right: 0; border-width: 0 0 0 1px; }

    .hd { display:flex; align-items:center; gap:8px; padding:12px 14px; background:#17181b; border-bottom:1px solid #3c4043; }
    .hd .ttl { font-weight:600; font-size:14px; flex:1; }
    .hd button { background:none; border:none; color:#9aa0a6; cursor:pointer; font-size:15px; padding:4px 7px; border-radius:6px; line-height:1; }
    .hd button:hover { background:#2a2b2f; color:#e8eaed; }

    .modes { display:flex; gap:6px; padding:8px 12px 0; background:#1b1c1f; }
    .modes .m { flex:1; text-align:center; background:#202124; border:1px solid #3c4043; color:#9aa0a6; border-radius:9px; padding:7px 0; font-size:12px; font-weight:600; cursor:pointer; }
    .modes .m.on { background:#2f3b52; color:#e8eaed; border-color:#3f5f93; }
    .drawer.agent .ctl, .drawer.agent .ft, .drawer.agent .list { display:none; }
    .drawer.inbox .agentview { display:none; }
    .agentview { flex:1; overflow:auto; padding:10px 12px; }
    .agentview .sess { font:600 13px/18px "Google Sans",sans-serif; color:#e8eaed; margin-bottom:2px; }
    .agentview .sub { font-size:11px; color:#80868b; margin-bottom:10px; }
    .agentview .open { background:#1a2436; border:1px solid #2f4468; border-radius:10px; padding:9px 11px; font-size:12px; color:#9cc0ff; margin-bottom:12px; cursor:pointer; }
    .agentview .open b { color:#e8eaed; }
    .agentview .seclbl { font:600 10px/16px "Google Sans",sans-serif; text-transform:uppercase; letter-spacing:.06em; color:#80868b; margin:6px 0; }
    .agentview .seclbl.blk { color:#f0a0a0; }
    .agentview .bk { background:#2a1618; border:1px solid #512a2d; border-radius:10px; padding:9px 11px; margin-bottom:8px; }
    .agentview .bk .bktx { font-size:12px; line-height:17px; color:#f1d6d6; margin-bottom:8px; }
    .agentview .bk .bkacts { display:flex; gap:6px; }
    .agentview .bk button { font:500 11px/1 "Google Sans",sans-serif; border:none; border-radius:7px; padding:6px 9px; cursor:pointer; }
    .agentview .bk .bkdone { background:#2f3133; color:#cdd1d6; }
    .agentview .bk .bkdone:hover { background:#3a3d40; }
    .agentview .bk .bktell { background:#b3261e; color:#fff; }
    .agentview .bk .bktell:hover { background:#c8352c; }
    .agentview .d { display:flex; gap:8px; align-items:flex-start; padding:5px 2px; font-size:12px; color:#cdd1d6; border-bottom:1px solid #26272b; }
    .agentview .d .ck { color:#22c55e; flex:none; }
    .agentview .empty { color:#80868b; font-size:12px; padding:24px 4px; text-align:center; }
    .ctl { padding:8px 12px; display:flex; flex-direction:column; gap:8px; border-bottom:1px solid #3c4043; background:#1b1c1f; }
    .ctl .srch { background:#202124; color:#e8eaed; border:1px solid #3c4043; border-radius:9px; padding:8px 10px; font-size:13px; outline:none; }
    .ctl .srch:focus { border-color:#5f6368; }
    .ctl .rowc { display:flex; gap:8px; }
    .ctl select { flex:1; background:#202124; color:#e8eaed; border:1px solid #3c4043; border-radius:8px; padding:6px 8px; font-size:12px; outline:none; cursor:pointer; }
    .chips { display:flex; gap:6px; }
    .chip { flex:1; text-align:center; background:#202124; border:1px solid #3c4043; color:#9aa0a6; border-radius:14px; padding:4px 0; font-size:11px; cursor:pointer; }
    .chip.on { background:#8ab4f8; color:#202124; border-color:#8ab4f8; font-weight:600; }

    .list { flex:1; overflow:auto; padding:6px; }
    .grp { font:600 11px/18px "Google Sans",sans-serif; text-transform:uppercase; letter-spacing:.05em; color:#80868b;
      padding:10px 8px 4px; display:flex; align-items:center; gap:6px; position:sticky; top:0; background:#202124; z-index:1; }
    .grp .gc { opacity:.6; font-weight:400; }
    .t { display:flex; gap:8px; padding:8px; border-radius:10px; align-items:flex-start; }
    .t:hover { background:#26272b; }
    .t.q { background:#15251c; } .t.q:hover { background:#1a2e23; }
    .t .cb { width:16px; height:16px; margin-top:2px; flex:none; accent-color:#22c55e; cursor:pointer; }
    .t .mid { flex:1; min-width:0; }
    .t .top { display:flex; gap:6px; align-items:baseline; }
    .t .fr { font-size:11px; color:#9aa0a6; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; max-width:60%; }
    .t .dt { font-size:10px; color:#5f6368; margin-left:auto; white-space:nowrap; }
    .t.unread .fr { color:#e8eaed; font-weight:600; }
    .t .sub { font-size:13px; color:#e8eaed; margin-top:1px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .t.unread .sub { font-weight:600; }
    .t .note { font-size:11px; color:#8ab4f8; margin-top:3px; font-style:italic; white-space:normal; }
    .t .lbls { display:flex; gap:4px; margin-top:4px; flex-wrap:wrap; }
    .t .lbls span { font-size:9px; background:rgba(255,255,255,.1); border-radius:4px; padding:0 5px; color:#bcc0c4; }
    .t .acts { display:flex; gap:4px; margin-top:5px; align-items:center; }
    .t .pill { font-size:10px; border-radius:12px; padding:2px 8px; cursor:pointer; border:1px solid transparent; user-select:none; }
    .pill.a-read { background:#20314a; color:#8ab4f8; } .pill.a-act { background:#3a2e12; color:#fbbf24; }
    .pill.a-arch { background:#2a2c30; color:#bcc0c4; } .pill.a-del { background:#3a1e1e; color:#f87171; }
    .t .ib { margin-left:auto; display:flex; gap:2px; }
    .t .ib button { background:none; border:none; color:#80868b; cursor:pointer; font-size:12px; padding:2px 5px; border-radius:6px; }
    .t .ib button:hover { background:#34363b; color:#e8eaed; }
    .t .edit { width:100%; margin-top:5px; display:none; }
    .t .edit.on { display:flex; gap:6px; }
    .t .edit textarea { flex:1; background:#202124; color:#e8eaed; border:1px solid #3c4043; border-radius:8px; padding:6px 8px; font-size:12px; resize:vertical; min-height:34px; outline:none; }
    .t .edit button { background:#3b82f6; color:#fff; border:none; border-radius:8px; padding:0 10px; font-size:12px; cursor:pointer; }
    .empty { text-align:center; color:#80868b; font-size:12px; padding:30px 12px; }

    .ft { border-top:1px solid #3c4043; background:#17181b; padding:10px 12px; display:flex; align-items:center; gap:10px; }
    .ft .n { font-size:12px; color:#9aa0a6; flex:1; }
    .ft .send { background:#3b82f6; color:#fff; border:none; border-radius:10px; padding:9px 14px; font-size:13px; font-weight:600; cursor:pointer; }
    .ft .send:disabled { opacity:.4; cursor:default; }
    .ft .send:not(:disabled):hover { background:#2f6fd6; }
  </style>

  <button class="tab ${side}"><span class="cnt">0</span>Tasks ▸</button>
  <section class="drawer ${side}">
    <div class="hd">
      <span class="ttl">Prime Agent · Tasks</span>
      <button class="dock" title="Dock other side">⇄</button>
      <button class="refresh" title="Rescan inbox">⟳</button>
      <button class="close" title="Close">✕</button>
    </div>
    <div class="modes">
      <div class="m" data-m="inbox">📥 Inbox</div>
      <div class="m" data-m="agent">🤖 Agent log</div>
    </div>
    <div class="ctl">
      <input class="srch" type="text" placeholder="Search sender, subject, text…"/>
      <div class="rowc">
        <select class="grp-sel">
          <option value="sender">Group: Sender</option>
          <option value="label">Group: Label</option>
        </select>
        <select class="sort-sel">
          <option value="date">Sort: Order</option>
          <option value="sender">Sort: Sender</option>
          <option value="unread">Sort: Unread first</option>
        </select>
      </div>
      <div class="chips">
        <div class="chip" data-f="all">All</div>
        <div class="chip" data-f="unread">Unread</div>
        <div class="chip" data-f="queued">Queued</div>
      </div>
    </div>
    <div class="list"></div>
    <div class="agentview"></div>
    <div class="ft">
      <span class="n">0 queued</span>
      <button class="send" disabled>Send to Prime Agent</button>
    </div>
  </section>`;

  var $ = function (s) { return root.querySelector(s); };
  var tab = $('.tab'), drawer = $('.drawer'), listEl = $('.list');
  var srch = $('.srch'), grpSel = $('.grp-sel'), sortSel = $('.sort-sel');
  var sendBtn = $('.send'), nLbl = $('.ft .n'), cntEl = $('.tab .cnt'), agentEl = $('.agentview');
  grpSel.value = group; sortSel.value = sort;
  $$('.chip').forEach(function (c) { c.classList.toggle('on', c.dataset.f === filter); });
  function $$(s) { return [].slice.call(root.querySelectorAll(s)); }

  var emails = [], query = '';

  function groupKey(e) { return group === 'label' ? (e.labels[0] || '(no label)') : e.from; }
  function matches(e) {
    if (query) {
      var q = query.toLowerCase();
      if ((e.from + ' ' + e.subject + ' ' + e.snippet + ' ' + e.labels.join(' ')).toLowerCase().indexOf(q) < 0) return false;
    }
    if (filter === 'unread' && !e.unread) return false;
    if (filter === 'queued' && !metaFor(e.id).queued) return false;
    return true;
  }
  function sortList(arr) {
    var a = arr.slice();
    if (sort === 'sender') a.sort(function (x, y) { return x.from.localeCompare(y.from) || x.idx - y.idx; });
    else if (sort === 'unread') a.sort(function (x, y) { return (y.unread - x.unread) || x.idx - y.idx; });
    else a.sort(function (x, y) { return x.idx - y.idx; });
    return a;
  }

  function queuedCount() { return emails.filter(function (e) { return metaFor(e.id).queued; }).length; }
  function updateCounts() {
    var n = queuedCount();
    nLbl.textContent = n + ' queued';
    sendBtn.disabled = n === 0;
    cntEl.textContent = String(n);
    tab.classList.toggle('has', n > 0);
  }

  function makeTask(e) {
    var m = metaFor(e.id);
    var t = document.createElement('div');
    t.className = 't' + (e.unread ? ' unread' : '') + (m.queued ? ' q' : '');
    var cb = document.createElement('input'); cb.type = 'checkbox'; cb.className = 'cb'; cb.checked = !!m.queued;
    cb.title = 'Queue for a sub-agent to complete';
    cb.addEventListener('change', function () { m.queued = cb.checked; saveMeta(); t.classList.toggle('q', m.queued); updateCounts(); });
    t.appendChild(cb);

    var mid = document.createElement('div'); mid.className = 'mid';
    var top = document.createElement('div'); top.className = 'top';
    var fr = document.createElement('span'); fr.className = 'fr'; fr.textContent = e.from;
    var dt = document.createElement('span'); dt.className = 'dt'; dt.textContent = e.date;
    top.appendChild(fr); top.appendChild(dt); mid.appendChild(top);
    var sub = document.createElement('div'); sub.className = 'sub'; sub.textContent = e.subject; sub.title = 'Open this email'; mid.appendChild(sub);
    function openEmail() { if (openRow(e.id)) closeDrawer(); else refuse('opened'); }
    function refuse(what) {
      note.textContent = 'Not ' + what + ': this email could not be verified in the list. Rescan and try again.';
      note.style.display = '';
    }
    top.style.cursor = 'pointer'; sub.style.cursor = 'pointer';
    top.addEventListener('click', openEmail); sub.addEventListener('click', openEmail);
    var note = document.createElement('div'); note.className = 'note'; note.textContent = m.note || ''; if (!m.note) note.style.display = 'none'; mid.appendChild(note);
    if (e.labels.length) {
      var lb = document.createElement('div'); lb.className = 'lbls';
      e.labels.slice(0, 4).forEach(function (l) { var s = document.createElement('span'); s.textContent = l; lb.appendChild(s); });
      mid.appendChild(lb);
    }

    var acts = document.createElement('div'); acts.className = 'acts';
    var pill = document.createElement('span');
    function paintPill() { var a = ACTION[m.action] || ACTION.read; pill.className = 'pill ' + a.cls; pill.textContent = a.ic + ' ' + a.label; }
    paintPill();
    pill.title = 'Click to change the action';
    var ORDER = ['read', 'act', 'archive', 'delete'];
    pill.addEventListener('click', function () { m.action = ORDER[(ORDER.indexOf(m.action) + 1) % ORDER.length]; saveMeta(); paintPill(); });
    acts.appendChild(pill);

    var ib = document.createElement('div'); ib.className = 'ib';
    var edit = document.createElement('div'); edit.className = 'edit';
    var ta = document.createElement('textarea'); ta.placeholder = 'Reword this task…'; ta.value = m.note || '';
    var save = document.createElement('button'); save.textContent = 'Save';
    function commit() { m.note = ta.value.trim(); saveMeta(); note.textContent = m.note; note.style.display = m.note ? '' : 'none'; edit.classList.remove('on'); }
    save.addEventListener('click', commit);
    ta.addEventListener('keydown', function (ev) { if (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey)) { ev.preventDefault(); commit(); } });
    edit.appendChild(ta); edit.appendChild(save);

    var bEdit = document.createElement('button'); bEdit.textContent = '✎'; bEdit.title = 'Edit the task';
    bEdit.addEventListener('click', function () { edit.classList.toggle('on'); if (edit.classList.contains('on')) ta.focus(); });
    function actNow(name) {
      if (rowAction(e.id, name)) { t.remove(); delete meta[e.id]; saveMeta(); setTimeout(render, 400); return; }
      refuse(name + 'd');
    }
    var bArch = document.createElement('button'); bArch.textContent = '🗃'; bArch.title = 'Archive now';
    bArch.addEventListener('click', function () { actNow('archive'); });
    var bDel = document.createElement('button'); bDel.textContent = '🗑'; bDel.title = 'Delete now';
    bDel.addEventListener('click', function () { actNow('delete'); });
    ib.appendChild(bEdit); ib.appendChild(bArch); ib.appendChild(bDel);
    acts.appendChild(ib); mid.appendChild(acts); mid.appendChild(edit);

    t.appendChild(mid);
    return t;
  }

  function renderAgent() {
    agentEl.innerHTML = '';
    var a = null; try { a = window.__primeAgent && window.__primeAgent.active(); } catch (e) {}
    if (!a) { var e0 = document.createElement('div'); e0.className = 'empty'; e0.textContent = 'No active Prime Agent session.'; agentEl.appendChild(e0); return; }
    var sess = document.createElement('div'); sess.className = 'sess'; sess.textContent = a.title; agentEl.appendChild(sess);
    var sub = document.createElement('div'); sub.className = 'sub'; sub.textContent = (a.running ? 'Running' : 'Idle') + ' · ' + a.done.length + ' completed'; agentEl.appendChild(sub);
    if (a.open > 0) {
      var ob = document.createElement('div'); ob.className = 'open';
      ob.innerHTML = '<b>' + a.open + '</b> question' + (a.open > 1 ? 's' : '') + ' waiting for you — answer in the chat →';
      ob.addEventListener('click', function () { try { if (typeof window.__primeAgentOpenChat === 'function') window.__primeAgentOpenChat(); } catch (e) {} });
      agentEl.appendChild(ob);
    }
    var blk = (a.blockers || []);
    if (blk.length) {
      var bl = document.createElement('div'); bl.className = 'seclbl blk'; bl.textContent = '🔴 Blocking — needs you (' + blk.length + ')'; agentEl.appendChild(bl);
      blk.forEach(function (b) {
        var row = document.createElement('div'); row.className = 'bk';
        var tx = document.createElement('div'); tx.className = 'bktx'; tx.textContent = b; row.appendChild(tx);
        var acts = document.createElement('div'); acts.className = 'bkacts';
        var done = document.createElement('button'); done.className = 'bkdone'; done.textContent = '✓ I handled it';
        done.addEventListener('click', function () { try { window.__primeAgentResolveBlocker(b, false); } catch (e) {} });
        var tell = document.createElement('button'); tell.className = 'bktell'; tell.textContent = 'Tell agent →';
        tell.title = 'Mark cleared and let the agent continue';
        tell.addEventListener('click', function () { try { window.__primeAgentResolveBlocker(b, true); closeDrawer(); } catch (e) {} });
        acts.appendChild(done); acts.appendChild(tell); row.appendChild(acts);
        agentEl.appendChild(row);
      });
    }
    var lbl = document.createElement('div'); lbl.className = 'seclbl'; lbl.textContent = 'Completed'; agentEl.appendChild(lbl);
    if (!a.done.length) { var e1 = document.createElement('div'); e1.className = 'empty'; e1.textContent = 'Nothing completed yet this session.'; agentEl.appendChild(e1); return; }
    a.done.forEach(function (d) {
      var row = document.createElement('div'); row.className = 'd';
      var ck = document.createElement('span'); ck.className = 'ck'; ck.textContent = '✓';
      var tx = document.createElement('span'); tx.textContent = d;
      row.appendChild(ck); row.appendChild(tx); agentEl.appendChild(row);
    });
  }

  function render() {
    if (mode === 'agent') { renderAgent(); return; }
    var kept = emails.filter(matches);
    listEl.innerHTML = '';
    if (!kept.length) { var em = document.createElement('div'); em.className = 'empty'; em.textContent = emails.length ? 'No tasks match.' : 'Open an inbox to load tasks.'; listEl.appendChild(em); updateCounts(); return; }
    var groups = {}, order = [];
    kept.forEach(function (e) { var k = groupKey(e); if (!groups[k]) { groups[k] = []; order.push(k); } groups[k].push(e); });
    if (sort === 'sender') order.sort(function (a, b) { return a.localeCompare(b); });
    order.forEach(function (k) {
      var h = document.createElement('div'); h.className = 'grp';
      h.appendChild(document.createTextNode(k));
      var c = document.createElement('span'); c.className = 'gc'; c.textContent = groups[k].length; h.appendChild(c);
      listEl.appendChild(h);
      sortList(groups[k]).forEach(function (e) { listEl.appendChild(makeTask(e)); });
    });
    updateCounts();
  }

  function refresh() { emails = scan(); render(); }

  /* ----------------------------------------------------- send to the agent --- */
  function buildPrompt() {
    var q = emails.filter(function (e) { return metaFor(e.id).queued; });
    if (!q.length) return '';
    var lines = ['Work these inbox tasks. For each: do the action, then archive or delete the email when the job is done.',
      'Identify each email by its Gmail thread ID, never by sender or subject alone: others can look the same. If you cannot match the ID, leave the email alone and say so.', ''];
    q.forEach(function (e, i) {
      var m = metaFor(e.id);
      var a = (ACTION[m.action] || ACTION.read).label;
      var line = (i + 1) + '. [' + a + '] From "' + e.from + '" — ' + e.subject + ' (Gmail thread ID: ' + (e.threadId || 'unknown') + ')';
      if (m.note) line += '\n    → ' + m.note;
      lines.push(line);
    });
    return lines.join('\n');
  }
  sendBtn.addEventListener('click', function () {
    var text = buildPrompt(); if (!text) return;
    if (typeof window.__primeAgentCompose === 'function') window.__primeAgentCompose(text);
    else { try { navigator.clipboard.writeText(text); } catch (e) {} }
    closeDrawer();
  });

  /* --------------------------------------------------------------- wiring --- */
  function applySide() {
    tab.classList.remove('left', 'right'); tab.classList.add(side);
    drawer.classList.remove('left', 'right'); drawer.classList.add(side);
  }
  function applyMode() {
    drawer.classList.toggle('agent', mode === 'agent');
    drawer.classList.toggle('inbox', mode !== 'agent');
    $$('.modes .m').forEach(function (m) { m.classList.toggle('on', m.dataset.m === mode); });
  }
  function openDrawer() { refresh(); drawer.classList.add('open'); tab.style.display = 'none'; }
  function closeDrawer() { drawer.classList.remove('open'); tab.style.display = ''; }
  tab.addEventListener('click', openDrawer);
  $('.close').addEventListener('click', closeDrawer);
  $('.refresh').addEventListener('click', refresh);
  $('.dock').addEventListener('click', function () { side = side === 'left' ? 'right' : 'left'; lset(LS_SIDE, side); applySide(); });
  srch.addEventListener('input', function () { query = srch.value.trim(); render(); });
  grpSel.addEventListener('change', function () { group = grpSel.value; lset(LS_GROUP, group); render(); });
  sortSel.addEventListener('change', function () { sort = sortSel.value; lset(LS_SORT, sort); render(); });
  $$('.chip').forEach(function (c) {
    c.addEventListener('click', function () { filter = c.dataset.f; lset(LS_FILTER, filter); $$('.chip').forEach(function (x) { x.classList.toggle('on', x === c); }); render(); });
  });
  $$('.modes .m').forEach(function (m) {
    m.addEventListener('click', function () { mode = m.dataset.m; lset(LS_MODE, mode); applyMode(); render(); });
  });
  // When the agent reports progress/questions, refresh the Agent log live.
  window.addEventListener('prime-agent-update', function () { if (drawer.classList.contains('open') && mode === 'agent') renderAgent(); });
  applySide();
  applyMode();

  // Keep the badge count fresh while the drawer is closed; re-scan while open.
  setInterval(function () { if (drawer.classList.contains('open')) { emails = scan(); updateCounts(); } else { emails = scan(); updateCounts(); } }, 4000);
  // first count
  emails = scan(); updateCounts();
})();
