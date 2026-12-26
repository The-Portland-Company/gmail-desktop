// Claude chat widget — a floating Prime Agent button (bottom-right) that expands
// into a chat panel driven by the LOCAL claude CLI (via window.gmailClaude).
// Shows a live task list with checkboxes and red/green/orange status icons.
// Chat history persists in localStorage as switchable sessions; each session
// maps to a claude session-id uuid so `--resume` carries memory across restarts.
(function () {
  if (window.__gmailClaudeWidget) return;
  window.__gmailClaudeWidget = true;
  if (!window.gmailClaude) { console.warn('gmailClaude bridge missing'); return; }

  var ICON = window.__PRIME_AGENT_ICON || '';

  /* ------------------------------------------------ session persistence --- */
  var LS_SESSIONS = 'prime-agent.sessions';
  var LS_ACTIVE = 'prime-agent.activeSession';
  var LS_MODEL = 'prime-agent.model';
  var LS_EFFORT = 'prime-agent.effort';
  function uuid() {
    try { return crypto.randomUUID(); }
    catch (e) { return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      var r = Math.random() * 16 | 0, v = c === 'x' ? r : (r & 0x3 | 0x8); return v.toString(16); }); }
  }
  function loadSessions() {
    try { var a = JSON.parse(localStorage.getItem(LS_SESSIONS) || '[]'); return Array.isArray(a) ? a : []; }
    catch (e) { return []; }
  }
  function saveSessions() { try { localStorage.setItem(LS_SESSIONS, JSON.stringify(sessions)); } catch (e) {} }
  function setActiveId(id) { try { localStorage.setItem(LS_ACTIVE, id); } catch (e) {} }
  function getActiveId() { try { return localStorage.getItem(LS_ACTIVE) || ''; } catch (e) { return ''; } }

  var sessions = loadSessions();
  var activeId = getActiveId();

  function active() {
    var s = sessions.filter(function (x) { return x.id === activeId; })[0];
    if (!s) s = newSession(false);
    return s;
  }
  function newSession(makeActive) {
    var s = { id: uuid(), title: 'New chat', started: false, created: Date.now(), updated: Date.now(), messages: [], todos: [], done: [], blockers: [], blockersDone: [] };
    sessions.unshift(s);
    if (makeActive !== false) { activeId = s.id; setActiveId(activeId); }
    saveSessions();
    return s;
  }
  function touch(s) { s.updated = Date.now(); sessions.sort(function (a, b) { return b.updated - a.updated; }); saveSessions(); }

  /* -------------------------------------------------------------- shell --- */
  var host = document.createElement('div');
  host.id = 'prime-agent-claude-host';
  host.setAttribute('data-darkreader-ignore', '');
  host.style.cssText = 'all:initial;position:fixed;z-index:2147483647;';
  document.documentElement.appendChild(host);
  var root = host.attachShadow({ mode: 'open' });

  // Keep Dark Reader out of our shadow DOM. It walks shadow roots and injects
  // adoptedStyleSheets that drew a stray hairline between every bubble. We theme
  // ourselves, so block its sheets and strip any <style> it adds here.
  try {
    Object.defineProperty(root, 'adoptedStyleSheets', {
      configurable: true, get: function () { return []; }, set: function () {},
    });
  } catch (e) {}
  try {
    new MutationObserver(function () {
      root.querySelectorAll('style[class*="darkreader"]').forEach(function (n) { n.remove(); });
    }).observe(root, { childList: true });
  } catch (e) {}

  root.innerHTML = `
  <style>
    :host { all: initial; }
    * { box-sizing: border-box; font-family: -apple-system, 'Segoe UI', Roboto, sans-serif; }
    .fab {
      position: fixed; right: 28px; bottom: 28px; width: 58px; height: 58px;
      border-radius: 50%; cursor: pointer; border: none; padding: 0;
      background: #1b1c1f; box-shadow: 0 6px 20px rgba(0,0,0,.45);
      display: flex; align-items: center; justify-content: center;
      transition: transform .15s ease;
    }
    .fab:hover { transform: scale(1.06); }
    .fab img { width: 34px; height: 34px; border-radius: 8px; pointer-events: none; }
    .fab .dot {
      position: absolute; right: 2px; top: 2px; width: 14px; height: 14px;
      border-radius: 50%; border: 2px solid #1b1c1f; background: #6b7280;
    }
    .dot.idle { background: #6b7280; }
    .dot.working { background: #f59e0b; animation: pulse 1s infinite; }
    .dot.success { background: #22c55e; }
    .dot.error { background: #ef4444; }
    @keyframes pulse { 0%,100%{opacity:1} 50%{opacity:.35} }

    .panel {
      position: fixed; right: 28px; bottom: 28px; width: 390px; height: 580px;
      max-height: calc(100vh - 56px); background: #202124; color: #e8eaed;
      border: 1px solid #3c4043; border-radius: 16px; overflow: hidden;
      box-shadow: 0 16px 48px rgba(0,0,0,.55); display: none; flex-direction: column;
    }
    .panel.open { display: flex; }
    .hidden { display: none !important; }

    .head { display:flex; align-items:center; gap:8px; padding:12px 14px;
      background:#17181b; border-bottom:1px solid #3c4043; }
    .head img { width:26px; height:26px; border-radius:6px; }
    .head .title { font-weight:600; font-size:14px; flex:1; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
    .head button { background:none; border:none; color:#9aa0a6; cursor:pointer; font-size:15px; padding:4px 7px; border-radius:6px; line-height:1; }
    .head button:hover { background:#2a2b2f; color:#e8eaed; }

    /* sessions drawer */
    .drawer { position:absolute; inset:0; background:#202124; display:none; flex-direction:column; z-index:5; }
    .drawer.open { display:flex; }
    .drawer .dhead { display:flex; align-items:center; gap:8px; padding:12px 14px; background:#17181b; border-bottom:1px solid #3c4043; }
    .drawer .dhead .title { flex:1; font-weight:600; font-size:14px; }
    .slist { flex:1; overflow:auto; padding:6px; }
    .sitem { display:flex; align-items:center; gap:8px; padding:9px 10px; border-radius:10px; cursor:pointer; }
    .sitem:hover { background:#2a2b2f; }
    .sitem.active { background:#2f3b52; }
    .sitem .st { flex:1; min-width:0; }
    .sitem .sn { font-size:13px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
    .sitem .sd { font-size:11px; color:#80868b; margin-top:2px; }
    .sitem .del { opacity:0; color:#9aa0a6; font-size:13px; padding:2px 6px; border-radius:6px; }
    .sitem:hover .del { opacity:.8; } .sitem .del:hover { background:#3a1e1e; color:#f7b4b4; }
    .newbtn { margin:8px; padding:9px; text-align:center; background:#3b82f6; color:#fff; border-radius:10px; cursor:pointer; font-size:13px; font-weight:600; }
    .newbtn:hover { background:#2f6fd6; }

    .tasks { border-bottom:1px solid #3c4043; padding:8px 10px; max-height:160px; overflow:auto; }
    .tasks .lbl { font-size:10px; text-transform:uppercase; letter-spacing:.06em; color:#80868b; margin:2px 4px 6px; }
    .task { display:flex; align-items:center; gap:8px; padding:4px 4px; font-size:13px; }
    .task .box { width:15px; height:15px; border-radius:4px; border:1.5px solid #5f6368; flex:none;
      display:flex; align-items:center; justify-content:center; font-size:11px; }
    .task.completed .box { background:#22c55e; border-color:#22c55e; color:#0b1f12; }
    .task.in_progress .box { border-color:#f59e0b; }
    .task.stopped .box { border-color:#ef4444; }
    .task .ic { font-size:12px; flex:none; width:14px; text-align:center; }
    .task.completed .ic { color:#22c55e; } .task.in_progress .ic { color:#f59e0b; }
    .task.stopped .ic { color:#ef4444; } .task.pending .ic { color:#6b7280; }
    .task .txt { flex:1; color:#e8eaed; }
    .task.completed .txt { color:#9aa0a6; text-decoration:line-through; }

    .log { flex:1; overflow:auto; padding:12px; display:flex; flex-direction:column; gap:10px; }
    .msg { max-width:88%; padding:8px 11px; border-radius:12px; font-size:13px; line-height:1.45; white-space:pre-wrap; word-wrap:break-word; }
    .msg.user { align-self:flex-end; background:#394457; }
    .msg.assistant { align-self:flex-start; background:#2a2b2f; }
    .msg.tool { align-self:flex-start; background:transparent; color:#80868b; font-size:11px; padding:2px 4px; font-style:italic; }
    .msg.err { align-self:flex-start; background:#3a1e1e; color:#f7b4b4; }

    /* in-chat working indicator */
    .thinking { padding:4px 12px 10px; }
    .thinking.hidden { display:none; }
    .thinking .trow { display:flex; align-items:center; gap:8px; margin-bottom:7px; }
    .thinking .tlabel { font-size:12px; color:#9aa0a6; }
    .thinking .tdots { display:inline-flex; gap:4px; }
    .thinking .tdots i { width:6px; height:6px; border-radius:50%; background:#f59e0b; display:inline-block;
      animation:tbounce 1.2s infinite ease-in-out both; }
    .thinking .tdots i:nth-child(1){ animation-delay:-.24s; }
    .thinking .tdots i:nth-child(2){ animation-delay:-.12s; }
    @keyframes tbounce { 0%,80%,100%{ transform:scale(.5); opacity:.4; } 40%{ transform:scale(1); opacity:1; } }
    .thinking .tbar { height:3px; border-radius:3px; background:#2a2b2f; overflow:hidden; position:relative; }
    .thinking .tbar span { position:absolute; left:0; top:0; height:100%; width:40%; border-radius:3px;
      background:linear-gradient(90deg,#f59e0b,#fbbf24); animation:tslide 1.3s infinite ease-in-out; }
    @keyframes tslide { 0%{ left:-40%; } 100%{ left:100%; } }

    .footwrap { border-top:1px solid #3c4043; background:#17181b; }
    .opts { display:flex; gap:8px; padding:8px 10px 0; }
    .opts label { flex:1; display:flex; flex-direction:column; gap:3px; font-size:10px;
      text-transform:uppercase; letter-spacing:.05em; color:#80868b; }
    .opts select { background:#202124; color:#e8eaed; border:1px solid #3c4043; border-radius:8px;
      padding:6px 8px; font-size:12px; outline:none; cursor:pointer; }
    .opts select:focus { border-color:#5f6368; }
    .foot { display:flex; gap:8px; padding:10px; }
    .foot textarea { flex:1; resize:none; height:38px; max-height:120px; background:#202124; color:#e8eaed;
      border:1px solid #3c4043; border-radius:10px; padding:9px 11px; font-size:13px; outline:none; }
    .foot textarea:focus { border-color:#5f6368; }
    .foot button { border:none; border-radius:10px; padding:0 14px; font-size:13px; font-weight:600; cursor:pointer; }
    .send { background:#3b82f6; color:#fff; } .send:hover { background:#2f6fd6; }
    .stop { background:#ef4444; color:#fff; } .stop:hover { background:#d63d3d; }

    /* rich (markdown) rendering inside assistant bubbles */
    .msg.rich { white-space: normal; }
    .msg.rich strong { font-weight:700; color:#fff; }
    .msg.rich em { font-style:italic; }
    .msg.rich code { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; background:#17181b; padding:1px 5px; border-radius:5px; font-size:12px; }
    .msg.rich pre { background:#17181b; padding:8px 10px; border-radius:8px; overflow:auto; margin:6px 0; }
    .msg.rich pre code { background:none; padding:0; }
    .msg.rich a { color:#8ab4f8; text-decoration:none; } .msg.rich a:hover { text-decoration:underline; }
    .msg.rich ul { margin:4px 0; padding-left:18px; } .msg.rich li { margin:2px 0; }
    .msg.rich h1,.msg.rich h2,.msg.rich h3 { font-size:13px; font-weight:700; margin:6px 0 2px; color:#fff; }
    .msg.rich p { margin:4px 0; } .msg.rich p:first-child { margin-top:0; } .msg.rich p:last-child { margin-bottom:0; }
    .badge { display:inline-flex; align-items:center; gap:4px; padding:1px 7px; border-radius:999px; font-size:11px; font-weight:600; vertical-align:middle; }
    .badge.ok { background:#14321f; color:#4ade80; } .badge.warn { background:#3a2e12; color:#fbbf24; }
    .badge.err { background:#3a1e1e; color:#f87171; } .badge.info { background:#1e2a3a; color:#60a5fa; }

    /* collapsed "Thinking" accordion for non-actionable steps */
    .think { align-self:stretch; background:#1b1c1f; border:1px solid #2f3134; border-radius:10px; overflow:hidden; }
    .think .th { display:flex; align-items:center; gap:8px; padding:7px 10px; cursor:pointer; font-size:12px; color:#9aa0a6; user-select:none; }
    .think .th:hover { background:#232427; }
    .think .th .sp { width:7px; height:7px; border-radius:50%; background:#f59e0b; animation:pulse 1s infinite; flex:none; }
    .think.done .th .sp { background:#5f6368; animation:none; }
    .think .th .cz { margin-left:auto; transition:transform .15s ease; font-size:10px; color:#80868b; }
    .think.open .th .cz { transform:rotate(90deg); }
    .think .tb { display:none; padding:2px 12px 8px 28px; border-top:1px solid #2f3134; }
    .think.open .tb { display:block; }
    .think .ti { font-size:11px; color:#80868b; padding:3px 0; font-style:italic; }

    /* HITL decision card — Claude-Code-style question/answer */
    .decision { align-self:stretch; background:#1a2436; border:1px solid #2f4468; border-radius:12px; padding:12px; display:flex; flex-direction:column; gap:12px; }
    .decision .dblk { display:flex; flex-direction:column; gap:8px; }
    .decision .dh { font-size:10px; text-transform:uppercase; letter-spacing:.06em; color:#7f9bc9; }
    .decision .dq { font-size:13px; font-weight:600; color:#e8eaed; }
    .decision .dopts { display:flex; flex-direction:column; gap:6px; }
    .decision .dopt { text-align:left; background:#202b40; border:1px solid #33446b; color:#e8eaed; border-radius:9px; padding:8px 10px; cursor:pointer; font-size:12px; }
    .decision .dopt:hover { background:#263455; border-color:#4a69a8; }
    .decision .dopt .ol { font-weight:600; } .decision .dopt .od { color:#9aa0a6; font-size:11px; margin-top:2px; }
    .decision.answered .dopt { opacity:.45; cursor:default; pointer-events:none; }
    .decision.answered .dopt.chosen { opacity:1; border-color:#4ade80; background:#1c3326; }
    .decision .dother { display:flex; gap:6px; }
    .decision .dother input { flex:1; background:#202b40; border:1px solid #33446b; color:#e8eaed; border-radius:8px; padding:7px 9px; font-size:12px; outline:none; }
    .decision .dother input:focus { border-color:#4a69a8; }
    .decision .dother button { background:#3b82f6; color:#fff; border:none; border-radius:8px; padding:0 12px; font-size:12px; font-weight:600; cursor:pointer; }
    .decision.answered .dother { display:none; }
    /* prose-question card: a reply box per ask + one send button */
    .qcard .dother input { width:100%; }
    .qcard .qfoot, .multi .qfoot { display:flex; justify-content:flex-end; }
    .qcard .qsend, .multi .qsend { background:#3b82f6; color:#fff; border:none; border-radius:9px; padding:8px 14px; font-size:12px; font-weight:600; cursor:pointer; }
    .multi .dother button { display:none; }
    .qcard .qsend:hover, .multi .qsend:hover { background:#2f6fd6; }
    .multi.answered .qfoot, .qcard.answered .qfoot, .qcard.answered .dother { display:none; }
  </style>

  <button class="fab" title="Prime Agent · Claude Code">
    <img src="${ICON}" alt="Prime Agent"/>
    <span class="dot idle"></span>
  </button>

  <section class="panel">
    <div class="head">
      <img src="${ICON}" alt=""/>
      <span class="title">Prime Agent</span>
      <button class="sessions" title="Chats">☰</button>
      <button class="new" title="New chat">+</button>
      <button class="min" title="Collapse">—</button>
    </div>

    <div class="drawer">
      <div class="dhead"><span class="title">Chats</span><button class="dclose" title="Back">✕</button></div>
      <div class="newbtn">+ New chat</div>
      <div class="slist"></div>
    </div>

    <div class="tasks hidden"><div class="lbl">Tasks</div><div class="tasklist"></div></div>
    <div class="log"></div>
    <div class="thinking hidden">
      <div class="trow"><span class="tdots"><i></i><i></i><i></i></span><span class="tlabel">Prime Agent is thinking…</span></div>
      <div class="tbar"><span></span></div>
    </div>
    <div class="footwrap">
      <div class="opts">
        <label>Model
          <select class="model">
            <option value="claude-opus-4-8">Opus 4.8</option>
            <option value="claude-sonnet-5-5">Sonnet 5.5</option>
            <option value="claude-haiku-5-5">Haiku 5.5</option>
            <option value="claude-fable-5-2">Fable 5.2</option>
          </select>
        </label>
        <label>Effort
          <select class="effort">
            <option value="">Default</option>
            <option value="low">Low</option>
            <option value="medium">Medium</option>
            <option value="high">High</option>
            <option value="xhigh">Xhigh</option>
            <option value="max">Max</option>
          </select>
        </label>
      </div>
      <div class="foot">
        <textarea class="input" placeholder="Ask Prime Agent to clean things up…"></textarea>
        <button class="send">Send</button>
        <button class="stop hidden">Stop</button>
      </div>
    </div>
  </section>`;

  var $ = function (s) { return root.querySelector(s); };
  var fab = $('.fab'), dot = $('.dot'), panel = $('.panel');
  var titleEl = $('.head .title'), thinkingEl = $('.thinking');
  var logEl = $('.log'), tasksBox = $('.tasks'), taskList = $('.tasklist');
  var input = $('.input'), sendBtn = $('.send'), stopBtn = $('.stop'), minBtn = $('.min');
  var modelSel = $('.model'), effortSel = $('.effort');

  // Restore + persist model/effort selection (defaults: Opus 4.8, CLI-default effort).
  try { modelSel.value = localStorage.getItem(LS_MODEL) || 'claude-opus-4-8'; } catch (e) {}
  if (!modelSel.value) modelSel.value = 'claude-opus-4-8';
  try { effortSel.value = localStorage.getItem(LS_EFFORT) || ''; } catch (e) {}
  modelSel.addEventListener('change', function () { try { localStorage.setItem(LS_MODEL, modelSel.value); } catch (e) {} });
  effortSel.addEventListener('change', function () { try { localStorage.setItem(LS_EFFORT, effortSel.value); } catch (e) {} });
  var sessionsBtn = $('.sessions'), newBtn = $('.new'), drawer = $('.drawer'), dcloseBtn = $('.dclose'),
      newInDrawer = $('.newbtn'), slist = $('.slist');

  var running = false;                 // the active chat has a run in flight
  var runs = {};                       // session id -> true while its run is in flight

  function setState(s) { // idle | working | success | error
    dot.className = 'dot ' + s;
    running = (s === 'working');
    thinkingEl.classList.toggle('hidden', !running);
    if (running) logEl.scrollTop = logEl.scrollHeight;
    stopBtn.classList.toggle('hidden', !running);
    sendBtn.classList.toggle('hidden', running);
  }

  /* ------------------------------------------------- safe markdown render --- */
  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  // Status words at the start of a line become colored badges with an icon.
  var BADGE = [
    [/^(done|completed?|complete|success|shipped|fixed|verified)\b/i, 'ok', '✅'],
    [/^(blocked|failed|error|cannot|can['’]t)\b/i, 'err', '⛔'],
    [/^(warning|caution|pending|waiting|heads up|note)\b/i, 'warn', '⚠️'],
  ];
  function badgeLine(line) {
    for (var i = 0; i < BADGE.length; i++) {
      var m = line.match(BADGE[i][0]);
      if (m) return '<span class="badge ' + BADGE[i][1] + '">' + BADGE[i][2] + ' ' + esc(m[0]) + '</span>' + esc(line.slice(m[0].length));
    }
    return esc(line);
  }
  // Inline spans on already-escaped text: code, bold, italic, links.
  function inline(s) {
    s = s.replace(/`([^`]+)`/g, function (_, c) { return '<code>' + c + '</code>'; });
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>').replace(/__([^_]+)__/g, '<strong>$1</strong>');
    s = s.replace(/(^|[\s(])\*([^*\n]+)\*/g, '$1<em>$2</em>').replace(/(^|[\s(])_([^_\n]+)_/g, '$1<em>$2</em>');
    s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, function (_, t, u) {
      return '<a href="' + u.replace(/"/g, '%22') + '" target="_blank" rel="noopener">' + t + '</a>';
    });
    return s;
  }
  // Convert a plain/markdown reply into CSP-safe HTML (escaped first, whitelist only).
  function mdHTML(raw) {
    var text = String(raw == null ? '' : raw).replace(/\r\n/g, '\n');
    var codes = [];
    text = text.replace(/```[\s\S]*?```/g, function (blk) {
      var body = blk.replace(/^```[^\n]*\n?/, '').replace(/```$/, '');
      codes.push('<pre><code>' + esc(body) + '</code></pre>');
      return '\u0000' + (codes.length - 1) + '\u0000';
    });
    var lines = text.split('\n'), out = [], list = null, para = [];
    function flushPara() { if (para.length) { out.push('<p>' + para.join('<br>') + '</p>'); para = []; } }
    function flushList() { if (list) { out.push('<ul>' + list.join('') + '</ul>'); list = null; } }
    for (var i = 0; i < lines.length; i++) {
      var ln = lines[i];
      var ph = ln.match(/^\u0000(\d+)\u0000$/);
      if (ph) { flushPara(); flushList(); out.push(codes[+ph[1]]); continue; }
      var h = ln.match(/^(#{1,3})\s+(.*)$/);
      var bul = ln.match(/^\s*[-*•]\s+(.*)$/);
      if (h) { flushPara(); flushList(); out.push('<h3>' + inline(esc(h[2])) + '</h3>'); }
      else if (bul) { flushPara(); if (!list) list = []; list.push('<li>' + inline(badgeLine(bul[1])) + '</li>'); }
      else if (!ln.trim()) { flushPara(); flushList(); }
      else { flushList(); para.push(inline(badgeLine(ln))); }
    }
    flushPara(); flushList();
    return out.join('');
  }

  function addBubble(cls, text) {
    var d = document.createElement('div');
    if (cls === 'assistant' || cls === 'err') {
      d.className = 'msg ' + cls + ' rich';
      d.innerHTML = mdHTML(text);
    } else {
      d.className = 'msg ' + cls;
      d.textContent = text;
    }
    logEl.appendChild(d);
    logEl.scrollTop = logEl.scrollHeight;
    return d;
  }
  // Add to the view AND persist to the given session (defaults to active).
  // A real message closes any open "Thinking" group; tool chatter isn't saved.
  function addMsg(cls, text, sess) {
    var s = sess || active();
    if (cls !== 'tool' && s.id === activeId) closeThinking();
    if (s.id === activeId) addBubble(cls, text);
    if (cls !== 'tool') {
      s.messages.push({ cls: cls, text: text });
      if (s.title === 'New chat' && cls === 'user') s.title = text.slice(0, 48);
      touch(s);
    }
  }

  /* --------------------------------------------- "Thinking" accordion --- */
  // Consecutive non-actionable steps (tool calls, reasoning) collapse into one
  // accordion, collapsed by default, with a live step count + spinner. A real
  // reply (or a decision) closes the group via closeThinking().
  var thinkEl = null, thinkCount = 0;
  function thinkStep(label) {
    if (!thinkEl) {
      thinkCount = 0;
      var el = thinkEl = document.createElement('div');
      thinkEl.className = 'think';
      thinkEl.innerHTML = '<div class="th"><span class="sp"></span><span class="tl">Thinking…</span>'
        + '<span class="cz">▶</span></div><div class="tb"></div>';
      thinkEl.querySelector('.th').addEventListener('click', function () { el.classList.toggle('open'); });
      logEl.appendChild(thinkEl);
    }
    var row = document.createElement('div'); row.className = 'ti'; row.textContent = label;
    thinkEl.querySelector('.tb').appendChild(row);
    thinkCount++;
    thinkEl.querySelector('.tl').textContent = 'Thinking · ' + thinkCount + ' step' + (thinkCount > 1 ? 's' : '');
    logEl.scrollTop = logEl.scrollHeight;
  }
  function closeThinking() {
    if (!thinkEl) return;
    thinkEl.classList.add('done');
    thinkEl.querySelector('.tl').textContent = 'Thought · ' + thinkCount + ' step' + (thinkCount > 1 ? 's' : '');
    thinkEl = null;
  }
  // Promote the turn's last narration line to a persisted summary bubble (which
  // also closes the Thinking accordion); harvest completed items into the session
  // log and surface any questions/flags as an interactive card; else just close.
  function flushSummary(s, isActive) {
    if (s && s._pending) {
      var txt = s._pending; s._pending = '';
      addMsg('assistant', txt, s);
      harvestDone(s, txt);
      harvestBlockers(s, txt);
      var qs = extractQuestions(txt);
      if (qs.length) {
        var qc = { cls: 'qcard', questions: qs.map(function (q) { return { q: q, answer: '' }; }), answered: false };
        s.messages.push(qc); touch(s);
        if (isActive) { closeThinking(); renderQuestionCard(s, qc); }
      }
      agentUpdated();
    } else if (isActive) closeThinking();
  }

  // Pull "done/completed/fixed/verified" lines (and ✅ lines) into the session log.
  function harvestDone(s, text) {
    s.done = s.done || [];
    String(text).split('\n').forEach(function (ln) {
      var t = ln.trim().replace(/^[-*•]\s+/, '').replace(/^\d+\.\s+/, '');
      var body = t.replace(/^✅\s*/, '');
      if ((/^✅/.test(t) || BADGE[0][0].test(body)) && body) {
        body = body.replace(/\*\*/g, '').trim();
        if (body.length > 2 && body.length < 180 && s.done.indexOf(body) < 0) s.done.push(body);
      }
    });
  }

  // Pull blockers the agent flagged — things stalled on a human/credential/billing
  // action — so the Tasks drawer can surface and manage them. We take lines under a
  // "Blockers / blocked on" heading, plus any standalone 🔴/🟡 flag line (not table rows).
  var BSEC = /^(#{1,3}\s*)?\**\s*(🔴|🟡)?\s*\**\s*(blockers?|blocked\s+on)\b/i;
  var BFLAG = /^(🔴|🟡)/;
  function harvestBlockers(s, text) {
    s.blockers = s.blockers || []; s.blockersDone = s.blockersDone || [];
    var lines = String(text).split('\n'), inSec = false;
    function push(q) {
      q = q.replace(/^[-*•]\s+/, '').replace(/^\d+\.\s+/, '').replace(/\*\*/g, '')
           .replace(/^(🔴|🟡)\s*/, '').replace(/\s*\(#[\d,\s#]+\)\.?\s*$/, '').trim();
      var k = q.toLowerCase().slice(0, 100);
      if (q.length < 6 || q.length > 300) return;
      if (s.blockers.some(function (b) { return b.toLowerCase().slice(0, 100) === k; })) return;
      if (s.blockersDone.indexOf(k) >= 0) return;
      s.blockers.push(q);
    }
    for (var i = 0; i < lines.length; i++) {
      var ln = lines[i].trim();
      if (!ln || /^\|/.test(ln)) continue;            // skip table rows (noisy)
      if (BSEC.test(ln)) { inSec = true; continue; }
      if (inSec && QEND.test(ln)) { inSec = false; }
      if (BFLAG.test(ln)) { push(ln); continue; }
      if (inSec) push(ln);
    }
  }

  // Heuristic: find lines the agent is asking the human to decide/act on, even
  // when it wrote prose instead of calling AskUserQuestion. We take lines under a
  // "Needs you / flags / questions / action required" heading that read as asks,
  // plus any standalone line that ends in a question mark.
  var QSEC = /^(#{1,3}\s*)?\**\s*(needs?\s+(you|your\s+input)|action\s+required|flags?|questions?|decisions?|for\s+you|awaiting|to\s+decide|your\s+call|blockers?)\b/i;
  var QEND = /^(#{1,3}\s*)?\**\s*(done|completed|summary|bonus|notes?|fyi|context|last\s+agent)\b/i;
  var QASK = /\?|\b(merge|deploy|confirm|approve|choose|pick|decide|tell\s+me|let\s+me\s+know|which|should\s+i|do\s+you|please|review|verify|send|pay|transfer|unsubscribe|log\s*in|your\s+call|need\s+you)\b/i;
  function extractQuestions(text) {
    var lines = String(text).split('\n'), inSec = false, out = [], seen = {};
    function push(q) {
      q = q.replace(/^[-*•]\s+/, '').replace(/^\d+\.\s+/, '').replace(/\*\*/g, '').trim();
      var k = q.toLowerCase().slice(0, 90);
      if (q.length > 4 && q.length < 320 && !seen[k]) { seen[k] = 1; out.push(q); }
    }
    for (var i = 0; i < lines.length; i++) {
      var ln = lines[i].trim();
      if (!ln) continue;
      if (QSEC.test(ln)) { inSec = true; var after = ln.replace(QSEC, '').replace(/^[:\s-]+/, '').trim(); if (after && QASK.test(after)) push(after); continue; }
      if (inSec && QEND.test(ln)) { inSec = false; }
      if (inSec) { if (QASK.test(ln)) push(ln); }
      else if (/\?\s*$/.test(ln) && ln.length < 320) push(ln);
    }
    return out.slice(0, 8);
  }

  function agentUpdated() { try { window.dispatchEvent(new CustomEvent('prime-agent-update')); } catch (e) {} }
  function openQuestionCount(s) {
    return ((s && s.messages) || []).reduce(function (a, m) { return a + (m.cls === 'qcard' && !m.answered && m.questions ? m.questions.length : 0); }, 0);
  }
  // Read-only view of the active session for the left Tasks drawer's Agent tab.
  window.__primeAgent = {
    active: function () {
      var s = active();
      return {
        id: s.id, title: s.title || 'Prime Agent', done: (s.done || []).slice(),
        blockers: (s.blockers || []).slice(), open: openQuestionCount(s), running: running
      };
    }
  };
  // Dismiss a blocker the user has handled (so it won't resurface), or tell the
  // agent it's cleared and let it continue.
  window.__primeAgentResolveBlocker = function (text, tellAgent) {
    var s = active(); s.blockers = s.blockers || []; s.blockersDone = s.blockersDone || [];
    var k = String(text).toLowerCase().slice(0, 100);
    s.blockers = s.blockers.filter(function (b) { return b.toLowerCase().slice(0, 100) !== k; });
    if (s.blockersDone.indexOf(k) < 0) s.blockersDone.push(k);
    saveSessions(); agentUpdated();
    if (tellAgent) {
      window.__primeAgentOpenChat();
      deliver(s, 'Unblocked — you can proceed: ' + text, function () {
        s.blockersDone = s.blockersDone.filter(function (b) { return b !== k; });
        s.blockers.push(text);
      });
    }
  };

  // An interactive question card for prose questions: each gets a reply box; one
  // button sends all answered replies back to this session as the next turn.
  function renderQuestionCard(s, qc) {
    var card = document.createElement('div');
    card.className = 'decision qcard' + (qc.answered ? ' answered' : '');
    var inputs = [];
    qc.questions.forEach(function (it, i) {
      var blk = document.createElement('div'); blk.className = 'dblk';
      var h = document.createElement('div'); h.className = 'dh'; h.textContent = 'Needs you'; blk.appendChild(h);
      var qq = document.createElement('div'); qq.className = 'dq'; qq.textContent = it.q; blk.appendChild(qq);
      var ot = document.createElement('div'); ot.className = 'dother';
      var inp = document.createElement('input'); inp.type = 'text'; inp.placeholder = 'Your answer…'; inp.value = it.answer || '';
      inp.addEventListener('input', function () { it.answer = inp.value; });
      ot.appendChild(inp); blk.appendChild(ot); card.appendChild(blk);
      inputs.push(inp);
    });
    var foot = document.createElement('div'); foot.className = 'qfoot';
    var btn = document.createElement('button'); btn.className = 'qsend'; btn.textContent = 'Send responses';
    btn.addEventListener('click', function () {
      if (qc.answered) return;
      var parts = [];
      qc.questions.forEach(function (it) { var a = (it.answer || '').trim(); if (a) parts.push('• ' + it.q + '\n   → ' + a); });
      if (!parts.length) return;
      qc.answered = true; card.classList.add('answered'); touch(s); agentUpdated();
      var reply = 'My responses:\n' + parts.join('\n');
      deliver(s, reply, function () { qc.answered = false; });
    });
    foot.appendChild(btn); card.appendChild(foot);
    logEl.appendChild(card); logEl.scrollTop = logEl.scrollHeight;
    return card;
  }
  // Options for a turn whose message was just added to `s`. The prior messages go
  // along so main.js can rebuild context if the CLI no longer has the session.
  function sendOpts(s) {
    return { model: modelSel.value, effort: effortSel.value, history: s.messages.slice(0, -1) };
  }
  function setRunning(s, on) {
    if (on) runs[s.id] = true; else delete runs[s.id];
    if (s.id === activeId) setState(on ? 'working' : 'idle');
  }
  // Send `text` as the next turn of `s`. Only one run can be active at a time; if
  // the message can't be taken, it is withdrawn from the chat, `restore` puts the
  // caller's input or card back, and the user is told.
  function deliver(s, text, restore) {
    if (runs[s.id]) { undelivered(s, restore, 'this chat is still working'); return; }
    var title = s.title, started = !!s.started;
    addMsg('user', text, s);
    var msg = s.messages[s.messages.length - 1];
    setRunning(s, true);
    // resume once the session has had a turn; carry the chosen model + effort
    var sent = window.gmailClaude.send(text, s.id, started, sendOpts(s));
    s.started = true; saveSessions();
    function refused(why, stillRunning) {
      s.messages = s.messages.filter(function (m) { return m !== msg; });
      s.title = title; s.started = started;
      setRunning(s, stillRunning);
      undelivered(s, restore, why);
    }
    Promise.resolve(sent).then(function (r) {
      if (!r || r.ok !== false) return;
      var other = sessions.filter(function (x) { return x.id === r.busy && x !== s; })[0];
      refused(other ? 'Prime Agent is still working in “' + other.title + '”' : 'Prime Agent is still working', r.busy === s.id);
    }, function (e) { refused(String(e && e.message || e), false); });
  }
  function undelivered(s, restore, why) {
    restore();
    touch(s); agentUpdated();
    if (s.id !== activeId) return;
    renderSession(s);
    addBubble('tool', 'Not sent: ' + why + '. Wait for it to finish or stop it, then send again.');
  }
  function toolLabel(b) {
    var n = b.name || 'tool', inp = b.input || {};
    if (inp.file_path) return n + ' · ' + String(inp.file_path).split('/').pop();
    if (inp.command) return n + ' · ' + String(inp.command).split(/\s+/)[0];
    if (inp.pattern) return n + ' · ' + String(inp.pattern).slice(0, 30);
    if (inp.description) return n + ' · ' + String(inp.description).slice(0, 40);
    return 'using ' + n + '…';
  }

  /* ------------------------------------------------- HITL decision card --- */
  function normalizeQuestions(input) {
    if (!input) return [];
    if (Array.isArray(input.questions)) return input.questions;
    if (input.question) return [{ header: input.header, question: input.question, options: input.options || [], multiSelect: !!input.multiSelect }];
    return [];
  }
  // One question: picking an answer sends it. Several: each keeps its own pick in
  // dec.picks, and one button sends them together once all are answered.
  function renderDecisionCard(s, dec) {
    var card = document.createElement('div');
    var multi = (dec.questions || []).length > 1;
    dec.picks = dec.picks || [];
    card.className = 'decision' + (multi ? ' multi' : '') + (dec.answered || dec.held ? ' answered' : '');
    (dec.questions || []).forEach(function (q, i) {
      var buttons = [];
      function pick(v) {
        if (dec.answered || dec.held) return;
        dec.picks[i] = v;
        buttons.forEach(function (x) { x.b.classList.toggle('chosen', x.label === v); });
        if (!multi) answerDecision(s, card, dec);
      }
      var blk = document.createElement('div'); blk.className = 'dblk';
      var h = document.createElement('div'); h.className = 'dh'; h.textContent = q.header || 'Decision'; blk.appendChild(h);
      var qq = document.createElement('div'); qq.className = 'dq'; qq.textContent = q.question || ''; blk.appendChild(qq);
      var opts = document.createElement('div'); opts.className = 'dopts';
      (q.options || []).forEach(function (o) {
        var b = document.createElement('button'); b.className = 'dopt';
        if (dec.picks[i] === o.label) b.classList.add('chosen');
        buttons.push({ b: b, label: o.label });
        b.innerHTML = '<div class="ol"></div>' + (o.description ? '<div class="od"></div>' : '');
        b.querySelector('.ol').textContent = o.label;
        if (o.description) b.querySelector('.od').textContent = o.description;
        b.addEventListener('click', function () { inp.value = ''; pick(o.label); touch(s); });
        opts.appendChild(b);
      });
      blk.appendChild(opts);
      var other = document.createElement('div'); other.className = 'dother';
      var inp = document.createElement('input'); inp.type = 'text'; inp.placeholder = 'Other…';
      var sbtn = document.createElement('button'); sbtn.textContent = 'Send';
      function sendOther() { var v = inp.value.trim(); if (v) pick(v); }
      if (dec.picks[i] && !buttons.some(function (x) { return x.label === dec.picks[i]; })) inp.value = dec.picks[i];
      if (multi) inp.addEventListener('input', function () { pick(inp.value.trim()); });
      sbtn.addEventListener('click', sendOther);
      inp.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); sendOther(); } });
      other.appendChild(inp); other.appendChild(sbtn); blk.appendChild(other);
      card.appendChild(blk);
    });
    if (multi) {
      var foot = document.createElement('div'); foot.className = 'qfoot';
      var all = document.createElement('button'); all.className = 'qsend'; all.textContent = 'Send answers';
      all.addEventListener('click', function () {
        if (dec.questions.every(function (q, i) { return dec.picks[i]; })) answerDecision(s, card, dec);
        else addBubble('tool', 'Answer every question first.');
      });
      foot.appendChild(all); card.appendChild(foot);
    }
    logEl.appendChild(card);
    logEl.scrollTop = logEl.scrollHeight;
    return card;
  }
  function labelledAnswers(dec) {
    return dec.questions.map(function (q, i) { return '• ' + (q.question || 'Decision') + '\n   → ' + dec.picks[i]; }).join('\n');
  }
  // The agent asks mid-run, but its session can't take the answer until that run
  // ends, so it is held on the card (and saved) until then.
  function answerDecision(s, card, dec) {
    if (dec.answered || dec.held) return;
    card.classList.add('answered');
    dec.held = dec.questions.length > 1 ? labelledAnswers(dec) : dec.picks[0]; touch(s);
    if (runs[s.id]) addBubble('tool', 'Answer saved; it will be sent when this run finishes.');
    else releaseHeld(s, true);
  }
  // The run ended: send the held answers, or reopen their cards if it ended badly.
  function releaseHeld(s, send) {
    var held = s.messages.filter(function (m) { return m.cls === 'decision' && m.dec && m.dec.held; }).map(function (m) { return m.dec; });
    if (!held.length) return;
    var text = held.length === 1 ? held[0].held : held.map(labelledAnswers).join('\n');
    held.forEach(function (d) { d.answered = send; d.answer = send ? d.held : ''; delete d.held; });
    function reopen() { held.forEach(function (d) { d.answered = false; d.answer = ''; }); }
    if (send) deliver(s, text, reopen);
    else undelivered(s, reopen, 'the run ended before your answer could be used');
  }

  var TASK_IC = { completed: '✓', in_progress: '⟳', pending: '○', stopped: '■' };
  function renderTasks(todos) {
    if (!todos || !todos.length) { tasksBox.classList.add('hidden'); taskList.innerHTML = ''; return; }
    tasksBox.classList.remove('hidden');
    taskList.innerHTML = '';
    todos.forEach(function (t) {
      var st = t.status || 'pending';
      var row = document.createElement('div');
      row.className = 'task ' + st;
      row.innerHTML = (st === 'completed' ? '<span class="box">✓</span>' : '<span class="box"></span>')
        + '<span class="ic">' + (TASK_IC[st] || '○') + '</span><span class="txt"></span>';
      row.querySelector('.txt').textContent = t.content || t.activeForm || '';
      taskList.appendChild(row);
    });
  }

  // Rebuild the transcript + tasks view from a saved session.
  function renderSession(s) {
    logEl.innerHTML = '';
    thinkEl = null;
    (s.messages || []).forEach(function (m) {
      if (m.cls === 'decision' && m.dec) renderDecisionCard(s, m.dec);
      else if (m.cls === 'qcard' && m.questions) renderQuestionCard(s, m);
      else addBubble(m.cls, m.text);
    });
    renderTasks(s.todos || []);
    titleEl.textContent = s.title || 'Prime Agent';
    setState(runs[s.id] ? 'working' : 'idle');
  }

  function renderSessionList() {
    slist.innerHTML = '';
    sessions.forEach(function (s) {
      var it = document.createElement('div');
      it.className = 'sitem' + (s.id === activeId ? ' active' : '');
      var when = new Date(s.updated || s.created).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
      it.innerHTML = '<div class="st"><div class="sn"></div><div class="sd">' + when + '</div></div><span class="del" title="Delete">🗑</span>';
      it.querySelector('.sn').textContent = s.title || 'New chat';
      it.querySelector('.st').addEventListener('click', function () { switchTo(s.id); });
      it.querySelector('.del').addEventListener('click', function (e) { e.stopPropagation(); deleteSession(s.id); });
      slist.appendChild(it);
    });
  }

  function switchTo(id) {
    if (running) window.gmailClaude.stop(activeId);
    activeId = id; setActiveId(id);
    renderSession(active());
    drawer.classList.remove('open');
    agentUpdated();
  }
  function deleteSession(id) {
    if (runs[id]) { window.gmailClaude.stop(id); delete runs[id]; }   // nothing could show or stop it any more
    sessions = sessions.filter(function (x) { return x.id !== id; });
    if (activeId === id) { activeId = sessions[0] ? sessions[0].id : ''; setActiveId(activeId); }
    saveSessions();
    if (!sessions.length) newSession();
    renderSessionList();
    renderSession(active());
  }
  function startNew() {
    if (running) window.gmailClaude.stop(activeId);
    newSession();
    renderSession(active());
    drawer.classList.remove('open');
    input.focus();
  }

  // The chat an event belongs to; undefined once that chat has been deleted.
  function sessionFor(ev) {
    return sessions.filter(function (x) { return x.id === ev.__sessionId; })[0];
  }
  function handleEvent(ev) {
    if (!ev || !ev.type) return;
    var s = sessionFor(ev); if (!s) return;
    var isActive = (s.id === activeId);
    if (ev.type === 'system') { setRunning(s, true); return; }
    if (ev.type === 'assistant' && ev.message && Array.isArray(ev.message.content)) {
      ev.message.content.forEach(function (b) {
        if (b.type === 'text' && b.text && b.text.trim()) {
          // Narration folds into the Thinking accordion while the turn runs; the
          // LAST text block of the turn is promoted to a summary bubble at result.
          var t = b.text.trim();
          s._pending = t; saveSessions();     // main won't resend it if the app quits before the result
          if (isActive) thinkStep(t.length > 220 ? t.slice(0, 220) + '…' : t);
        }
        else if (b.type === 'thinking') { if (isActive) thinkStep('reasoning…'); }
        else if (b.type === 'tool_use') {
          if (b.name === 'TodoWrite' && b.input && b.input.todos) {
            s.todos = b.input.todos;
            s.done = s.done || [];
            s.todos.forEach(function (t) { if (t.status === 'completed') { var c = (t.content || t.activeForm || '').trim(); if (c && s.done.indexOf(c) < 0) s.done.push(c); } });
            touch(s); if (isActive) renderTasks(s.todos); agentUpdated();
          } else if (b.name === 'AskUserQuestion') {
            var dec = { questions: normalizeQuestions(b.input), answered: false, answer: '' };
            s.messages.push({ cls: 'decision', dec: dec }); touch(s);
            if (isActive) { closeThinking(); renderDecisionCard(s, dec); }
          } else if (isActive) {
            thinkStep(toolLabel(b));
          }
        }
      });
      return;
    }
    // The run stays active until `turn-closed`: more results can follow this one.
    if (ev.type === 'result') {
      var bad = ev.is_error || (ev.subtype && ev.subtype !== 'success');
      var detail = bad ? (ev.__detail || ev.subtype || 'unknown error') : '';
      if (bad && s._pending === detail) s._pending = '';   // same text; show it once, as the error
      // The result carries the turn's final text, so it is right even if the narration
      // was missed. With nothing pending, skip a text this turn already showed.
      var final = !bad && typeof ev.result === 'string' ? ev.result.trim() : '';
      if (final && (s._pending || !shownThisTurn(s, final))) s._pending = final;
      flushSummary(s, isActive);          // promote the turn's final text to a bubble
      if (bad && !ev.__stopped) addMsg('err', 'Stopped: ' + detail, s);
      return;
    }
    if (ev.type === 'session-recovered') {
      if (isActive) addBubble('tool', 'Saved session expired; continuing from this chat’s history…');
      return;
    }
    if (ev.type === 'bridge-error') {
      addMsg('err', ev.error || 'Bridge error', s);
      runEnded(s, 'error');
      return;
    }
    if (ev.type === 'turn-closed') {
      flushSummary(s, isActive);
      if (!ev.stopped && !ev.hadResult) addMsg('err', 'Claude exited (code ' + ev.code + ')' + (ev.stderr ? ': ' + ev.stderr : ''), s);
      runEnded(s, ev.stopped ? 'idle' : ev.status === 'done' ? 'success' : 'error');
    }
  }
  function shownThisTurn(s, text) {
    for (var i = s.messages.length - 1; i >= 0 && s.messages[i].cls !== 'user'; i--) {
      if (s.messages[i].cls === 'assistant' && s.messages[i].text === text) return true;
    }
    return false;
  }
  function runEnded(s, state) {
    setRunning(s, false);
    if (state !== 'success') markStopped(s);
    if (s.id === activeId) setState(state);
    agentUpdated();
    releaseHeld(s, state === 'success');
  }

  function markStopped(s) {
    var changed = false;
    s.todos = (s.todos || []).map(function (t) {
      if (t.status === 'in_progress' || t.status === 'pending') { changed = true; return Object.assign({}, t, { status: 'stopped' }); }
      return t;
    });
    if (changed) { touch(s); if (s.id === activeId) renderTasks(s.todos); }
  }

  window.gmailClaude.onEvent(handleEvent);

  // Recovery: if a run was still in flight when the app/browser was last quit,
  // main.js kept it alive and is re-streaming it (a run that finished meanwhile has
  // already been replayed and closed). Mark those chats as working; for the rest, show
  // any text still pending and reopen cards whose held answer has no run to wait for.
  (function recover() {
    if (!window.gmailClaude || !window.gmailClaude.activeRuns) return;
    try {
      window.gmailClaude.activeRuns().then(function (live) {
        sessions.slice().forEach(function (s) {
          if ((live || []).some(function (r) { return r.sessionId === s.id; })) setRunning(s, true);
          else if (!runs[s.id]) { flushSummary(s, s.id === activeId); releaseHeld(s, false); }
        });
      }).catch(function () {});
    } catch (e) {}
  })();

  function submit() {
    var text = input.value.trim();
    if (!text || running) return;
    input.value = ''; input.style.height = '38px';
    deliver(active(), text, function () { input.value = text + (input.value ? '\n' + input.value : ''); });
  }

  sendBtn.addEventListener('click', submit);
  stopBtn.addEventListener('click', function () { window.gmailClaude.stop(activeId); addBubble('tool', 'stop requested…'); });
  input.addEventListener('keydown', function (e) { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); } });
  input.addEventListener('input', function () { input.style.height = '38px'; input.style.height = Math.min(input.scrollHeight, 120) + 'px'; });

  sessionsBtn.addEventListener('click', function () { renderSessionList(); drawer.classList.add('open'); });
  dcloseBtn.addEventListener('click', function () { drawer.classList.remove('open'); });
  newBtn.addEventListener('click', startNew);
  newInDrawer.addEventListener('click', startNew);

  function open() { panel.classList.add('open'); fab.classList.add('hidden'); renderSession(active()); input.focus(); }
  function close() { panel.classList.remove('open'); fab.classList.remove('hidden'); }
  fab.addEventListener('click', open);
  minBtn.addEventListener('click', close);

  // Hook for the Tasks panel: start a NEW chat (never stops a running agent) and
  // prefill the composed task list. The user reviews and hits Send.
  window.__primeAgentOpenChat = function () { panel.classList.add('open'); fab.classList.add('hidden'); renderSession(active()); };
  window.__primeAgentCompose = function (text) {
    var s = newSession(true);        // new active session; does not call stop()
    renderSession(s);
    panel.classList.add('open'); fab.classList.add('hidden');
    input.value = text || '';
    input.dispatchEvent(new Event('input'));
    input.focus();
  };

  if (!sessions.length) newSession();
})();
