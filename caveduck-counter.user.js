// ==UserScript==
// @name         케이브덕 채팅 계산기
// @namespace    caveduck-chat-counter
// @version      1.1.0
// @description  케이브덕 채팅방의 채팅 횟수·날개·깃털(분기 복사분 제외/포함)과 캐릭터별 전체 채팅 횟수를 계산합니다.
// @match        https://caveduck.io/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

// OrangeMonkey(SaveFrom.net 계열)에서는 실행하지 않음 — Tampermonkey로 설치해야 동작
if (typeof GM_info !== "undefined" && /orange/i.test(String((GM_info && GM_info.scriptHandler) || ""))) {
  const warn = () => {
    if (!document.body || document.getElementById("__mgr_warn")) return;
    const d = document.createElement("div");
    d.id = "__mgr_warn";
    d.textContent = "케이브덕 채팅 계산기는 OrangeMonkey에서 작동하지 않게 막아 뒀어요. OrangeMonkey를 지우고 Tampermonkey로 설치해 주세요.";
    d.style.cssText = "position:fixed;right:14px;bottom:130px;z-index:2147483647;max-width:280px;padding:10px 12px;border-radius:10px;background:#7f1d1d;color:#fff;font:13px/1.5 system-ui,sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.3);cursor:pointer";
    d.onclick = () => d.remove();
    document.body.appendChild(d);
  };
  document.readyState === "loading" ? document.addEventListener("DOMContentLoaded", warn) : warn();
} else {
(() => {
  if (window.__caveduckCounter) return;
  window.__caveduckCounter = true;

  const COPY_GAP_MS = 2000; // 분기로 복사된 채팅은 원래 시각을 그대로 가져서 방이 생긴 시각보다 이름
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ── API (같은 사이트 주소라 로그인 쿠키로 바로 호출) ───────────────
  async function api(path, query) {
    const qs = query ? "?" + new URLSearchParams(query).toString() : "";
    for (let attempt = 0; ; attempt++) {
      let res;
      try { res = await fetch("/api/" + path + qs, { credentials: "include" }); }
      catch (e) { if (attempt >= 5) throw e; await sleep(1000 * 2 ** attempt); continue; }
      if (res.status === 401 || res.status === 403) throw new Error("NO_AUTH");
      if ((res.status === 429 || res.status >= 500) && attempt < 5) { await sleep(1000 * 2 ** attempt); continue; }
      if (!res.ok) throw new Error("HTTP_" + res.status);
      return res.json();
    }
  }

  const toMs = (t) => Date.parse(t);
  const isCopied = (c, room) => toMs(c.created_at) < toMs(room.created_at) - COPY_GAP_MS;

  // 방의 채팅을 최신부터 거슬러 올라가며 불러옴. stopAtCopied면 복사분을 만나면 멈춤(복사분은 항상 가장 오래된 쪽)
  async function fetchChats(room, stopAtCopied, onPage) {
    const out = [];
    let cursor = null;
    for (let i = 0; i < 1000; i++) {
      const q = { page_size: 100 };
      if (cursor != null) { q.chat_id = cursor; q.direction = "older"; }
      const d = await api(`chat/sessions/${encodeURIComponent(room.uuid)}/chats`, q);
      const cs = d.chats || [];
      for (const c of cs) {
        if (stopAtCopied && isCopied(c, room)) return out;
        out.push(c);
      }
      if (onPage) onPage(out.length);
      if (!d.has_next || !cs.length) break;
      cursor = cs[cs.length - 1].id;
    }
    return out;
  }

  // 사용 내역: 날개(유료) = history-nonfree, 깃털(무료) = history-free. 채팅 차감은 "chat:채팅ID:답변ID"
  async function fetchLogs(kind, sinceMs, onProgress) {
    const path = kind === "wing" ? "point/history-nonfree" : "point/history-free";
    const logs = [];
    for (let page = 0; page < 2000; page++) {
      const d = await api(path, { page, type: "spend", numPerPage: 100 });
      const items = d.items || [];
      for (const it of items) {
        const m = /^chat:(\d+):(\d+)/.exec(it.description || "");
        if (m) logs.push({ chatId: m[1], contentId: m[2], amount: Math.abs(Number(it.amount) || 0) });
      }
      if (onProgress) onProgress(kind, logs.length);
      if (items.length < 100) break;
      const last = items[items.length - 1];
      if (sinceMs && toMs(last.created_at) < sinceMs - 10 * 60 * 1000) break;
    }
    return logs;
  }

  function indexLogs(logs) {
    const m = new Map();
    for (const l of logs) { if (!m.has(l.chatId)) m.set(l.chatId, []); m.get(l.chatId).push(l); }
    return m;
  }

  // 방 목록: 최근 대화 목록에서 캐릭터를 모으고, 캐릭터별 방 목록을 불러옴
  async function fetchCharacters() {
    const chars = new Map();
    for (let page = 0; page < 50; page++) {
      const d = await api("chat/recent-chats", { page });
      const items = d.items || [];
      for (const it of items) if (!chars.has(it.character_uuid)) chars.set(it.character_uuid, it);
      if (!items.length || chars.size >= (d.total || 0)) break;
    }
    return [...chars.keys()];
  }
  async function fetchRooms(charUuid) {
    const rooms = [];
    for (let page = 0; page < 100; page++) {
      const d = await api(`chat/chat-session-list/${encodeURIComponent(charUuid)}`, { num_per_page: 100, page, count_limit: 1 });
      const rows = d.rows || [];
      for (const r of rows) rooms.push({ ...r, character_uuid: charUuid });
      if (rows.length < 100) break;
    }
    return rooms.filter((r) => !r.removed_at);
  }
  const charCache = new Map(); // 방 uuid → 캐릭터 uuid
  async function findCharacterOf(roomUuid, onStatus) {
    if (charCache.has(roomUuid)) return charCache.get(roomUuid);
    const chars = await fetchCharacters();
    let i = 0;
    for (const ch of chars) {
      onStatus && onStatus(`캐릭터 찾는 중… (${++i}/${chars.length})`);
      const rooms = await fetchRooms(ch);
      for (const r of rooms) charCache.set(r.uuid, ch);
      if (charCache.has(roomUuid)) return ch;
    }
    return null;
  }

  // ── 계산 ────────────────────────────────────────────────────────
  const blank = () => ({ turns: 0, rerolls: 0, wing: 0, feather: 0, rWing: 0, rFeather: 0, models: {} });
  const modelOf = (c) => (c.content && c.content.data && c.content.data.model) || "알 수 없음";
  function addChat(acc, c, wingIdx, featherIdx) {
    acc.turns++;
    acc.rerolls += Math.max(0, (Number(c.num_content) || 1) - 1);
    const sel = String(c.selected_chat_content_id);
    const name = modelOf(c);
    const m = acc.models[name] || (acc.models[name] = { n: 0, wing: 0, feather: 0 });
    m.n++;
    for (const [idx, key, rkey] of [[wingIdx, "wing", "rWing"], [featherIdx, "feather", "rFeather"]]) {
      for (const l of idx.get(String(c.id)) || []) {
        if (l.contentId === sel) acc[key] += l.amount; else acc[rkey] += l.amount;
        m[key] += l.amount;
      }
    }
  }

  async function computeRoom(room, onStatus) {
    const chats = await fetchChats(room, false, (n) => onStatus(`채팅 불러오는 중… (${n}개)`));
    const oldest = chats.reduce((m, c) => Math.min(m, toMs(c.created_at)), toMs(room.created_at));
    const [wingLogs, featherLogs] = await Promise.all([
      fetchLogs("wing", oldest, (k, n) => onStatus(`날개 사용 내역 확인 중… (${n}건)`)),
      fetchLogs("feather", oldest),
    ]);
    const wi = indexLogs(wingLogs), fi = indexLogs(featherLogs);
    const own = blank(), copied = blank();
    for (const c of chats) addChat(isCopied(c, room) ? copied : own, c, wi, fi);
    return { own, copied };
  }

  async function computeCharacter(charUuid, onStatus) {
    const rooms = await fetchRooms(charUuid);
    const logsP = Promise.all([fetchLogs("wing", 0), fetchLogs("feather", 0)]);
    const ownChats = [];
    let done = 0;
    const q = rooms.slice();
    const worker = async () => {
      while (q.length) {
        const room = q.shift();
        ownChats.push(...(await fetchChats(room, true)));
        onStatus(`방별 채팅 세는 중… (${++done}/${rooms.length})`);
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    onStatus("날개·깃털 사용 내역 확인 중…");
    const [wingLogs, featherLogs] = await logsP;
    const wi = indexLogs(wingLogs), fi = indexLogs(featherLogs);
    const tot = blank();
    for (const c of ownChats) addChat(tot, c, wi, fi);
    tot.rooms = rooms.length;
    return tot;
  }

  // ── 화면 ────────────────────────────────────────────────────────
  const esc = (t) => String(t).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const fmt = (n) => Math.round(n).toLocaleString("ko-KR");
  const roomIdFromUrl = () => { const m = location.pathname.match(/^\/(?:[a-z]{2}(?:-[A-Za-z]+)?\/)?talk\/([0-9a-f-]{36})/i); return m ? m[1] : null; };

  let host, root, btn, panel, body;
  function buildUI() {
    host = document.createElement("div");
    host.id = "caveduck-chat-counter";
    root = host.attachShadow({ mode: "open" });
    root.innerHTML = `
      <style>
        .btn{position:fixed;right:14px;bottom:130px;z-index:2147483646;width:40px;height:40px;border-radius:50%;
          border:none;background:#0f9b8e;color:#fff;font-size:19px;cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.3)}
        .btn:hover{background:#0b7f74}
        .panel{position:fixed;right:14px;bottom:180px;z-index:2147483647;width:280px;padding:14px;border-radius:12px;
          background:#fff;color:#111;font:13px/1.6 system-ui,-apple-system,"Malgun Gothic",sans-serif;
          box-shadow:0 4px 20px rgba(0,0,0,.25);display:none;max-height:calc(100vh - 200px);overflow:auto}
        .panel.open{display:block}
        .head{display:flex;justify-content:space-between;align-items:center;font-weight:700;margin-bottom:8px}
        .x{border:none;background:none;font-size:16px;cursor:pointer;color:#888}
        .sec{font-size:12px;font-weight:700;color:#0f9b8e;margin-top:2px}
        .total{display:flex;justify-content:space-between;align-items:baseline;padding-bottom:6px;margin-bottom:6px;border-bottom:1px solid #e5e7eb}
        .total b{font-size:20px;color:#0f9b8e}
        .row{display:flex;justify-content:space-between}
        .row span small{color:#888}
        .gap{height:12px}
        .muted{color:#888;font-size:12px;margin-top:8px;line-height:1.5}
        .err{color:#dc2626}
        .mhead{font-size:12px;font-weight:700;color:#888;margin-top:8px}
        .mrow span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;margin-right:8px}
        .mrow b{white-space:nowrap;font-weight:600}
        .box{margin-top:14px;padding-top:12px;border-top:1px dashed #d1d5db}
        .actions{display:flex;gap:6px;margin-top:10px}
        .actions button{flex:1;padding:6px;border:1px solid #d1d5db;border-radius:8px;background:#f9fafb;color:inherit;cursor:pointer;font:inherit}
        @media (prefers-color-scheme:dark){.panel{background:#1f2937;color:#f3f4f6}.total{border-color:#374151}
          .actions button{background:#374151;border-color:#4b5563}}
      </style>
      <button class="btn" title="이 방 채팅 계산">🪶</button>
      <div class="panel"><div class="head"><span>채팅 계산기</span><button class="x" title="닫기">✕</button></div>
        <div class="body"></div></div>`;
    btn = root.querySelector(".btn");
    panel = root.querySelector(".panel");
    body = root.querySelector(".body");
    btn.onclick = () => { if (panel.classList.toggle("open")) run(); };
    root.querySelector(".x").onclick = () => panel.classList.remove("open");
    document.documentElement.appendChild(host);
  }

  const errMsg = (e) => e.message === "NO_AUTH"
    ? "로그인 정보를 못 찾았어요. 로그인 상태에서 새로고침 후 다시 눌러 주세요."
    : "불러오기 실패 (" + e.message + "). 잠시 후 다시 시도해 주세요.";

  function block(title, v) {
    return `
      ${title ? `<div class="sec">${title}</div>` : ""}
      <div class="total"><span>채팅 횟수</span><b>${fmt(v.turns)}</b></div>
      <div class="row"><span>채팅에 쓴 날개 🪽</span><b>${fmt(v.wing)}</b></div>
      <div class="row"><span>채팅에 쓴 깃털 🪶</span><b>${fmt(v.feather)}</b></div>
      <div class="row"><span>리롤 <small>(${fmt(v.rerolls)}회)</small></span><b>🪽${fmt(v.rWing)} · 🪶${fmt(v.rFeather)}</b></div>
      ${modelsHtml(v.models)}`;
  }
  const line = (t, v) => `[${t}] 채팅 ${fmt(v.turns)}회 · 날개 ${fmt(v.wing)} · 깃털 ${fmt(v.feather)} · 리롤 ${fmt(v.rerolls)}회(날개 ${fmt(v.rWing)} · 깃털 ${fmt(v.rFeather)})` + (Object.keys(v.models || {}).length ? `\n  많이 쓴 모델: ${modelsText(v.models)}` : "");
  function mergeModels(a, b) { const o = {}; for (const src of [a, b]) for (const k in src) { o[k] = o[k] || { n: 0, wing: 0, feather: 0 }; o[k].n += src[k].n; o[k].wing += src[k].wing; o[k].feather += src[k].feather; } return o; }
  const sum = (a, b) => { const o = {}; for (const k of Object.keys(a)) o[k] = k === "models" ? mergeModels(a.models, b.models) : a[k] + (b[k] || 0); return o; };
  function modelsHtml(models) {
    const list = Object.entries(models || {}).sort((a, b) => b[1].n - a[1].n);
    if (!list.length) return "";
    return `<div class="mhead">많이 쓴 모델</div>` + list.slice(0, 5).map(([name, v], i) =>
      `<div class="row mrow"><span>${i + 1}. ${esc(name)}</span><b>${fmt(v.n)}회 <small>· 🪽${fmt(v.wing)} · 🪶${fmt(v.feather)}</small></b></div>`).join("")
      + (list.length > 5 ? `<div class="muted">외 ${list.length - 5}개 모델</div>` : "");
  }
  const modelsText = (models) => Object.entries(models || {}).sort((a, b) => b[1].n - a[1].n).slice(0, 5)
    .map(([name, v], i) => `${i + 1}. ${name} ${fmt(v.n)}회 (날개 ${fmt(v.wing)} · 깃털 ${fmt(v.feather)})`).join(" / ");

  let running = false, curRoom = null, curChar = null, charResult = null, charRunning = false, lastText = "";
  async function run() {
    const id = roomIdFromUrl();
    if (!id) { body.innerHTML = `<div class="err">채팅방 안에서 눌러 주세요.</div>`; return; }
    if (running) return;
    running = true;
    const st = (t) => (body.textContent = t);
    st("불러오는 중…");
    try {
      const room = await api(`chat/chat-session/${encodeURIComponent(id)}`);
      if (!room || !room.uuid) throw new Error("ROOM_NOT_FOUND");
      curRoom = room;
      const r = await computeRoom(room, st);
      const hasCopies = r.copied.turns > 0;
      const all = sum(r.own, r.copied);
      lastText = "케이브덕 채팅 계산\n" + (hasCopies ? line("이 방만", r.own) + "\n" + line("복사분 포함", all) : line("이 방", r.own));
      body.innerHTML = `
        ${hasCopies ? block("이 방만 (분기 이후)", r.own) + `<div class="gap"></div>` + block("복사된 채팅 포함", all) : block("", r.own)}
        ${hasCopies ? `<div class="muted">분기로 옮겨 온 채팅 ${fmt(r.copied.turns)}개가 있어요.</div>` : ""}
        <div class="muted">날개·깃털은 케이브덕 사용 내역 기준이에요. 이용권처럼 차감 없이 나눈 채팅은 0으로 잡혀요. 삭제한 채팅은 어느 방인지 기록이 없어 셀 수 없어요.</div>
        <div class="actions"><button class="re">다시 계산</button><button class="cp">복사</button></div>
        <div class="box"></div>`;
      body.querySelector(".re").onclick = run;
      body.querySelector(".cp").onclick = async (ev) => {
        const text = lastText + (charResult ? "\n" + line(`캐릭터 전체 ${charResult.rooms}개 방`, charResult) : "");
        try { await navigator.clipboard.writeText(text); ev.target.textContent = "복사됨"; } catch (_) { ev.target.textContent = "복사 실패"; }
      };
      renderChar();
    } catch (e) {
      body.innerHTML = `<div class="err"></div><div class="actions"><button class="re">다시 시도</button></div>`;
      body.querySelector(".err").textContent = errMsg(e);
      body.querySelector(".re").onclick = run;
    } finally { running = false; }
  }

  const charName = () => (curRoom && curRoom.params && curRoom.params.title) || "이 캐릭터";
  function renderChar(status) {
    const box = body.querySelector(".box");
    if (!box || !curRoom) return;
    const title = `<div class="sec">캐릭터 · 모든 방 합계</div>`;
    if (charRunning) { box.innerHTML = title + `<div class="muted cst">${esc(status || "계산 중…")}</div>`; return; }
    if (!charResult || charResult.charUuid !== charCache.get(curRoom.uuid)) {
      box.innerHTML = title + `<div class="actions"><button class="cg">이 캐릭터 전체 세기</button></div>
        <div class="muted">방이 많으면 1분쯤 걸릴 수 있어요.</div>`;
    } else {
      const c = charResult;
      box.innerHTML = title + `
        <div class="total"><span>채팅 횟수 <small>(${fmt(c.rooms)}개 방)</small></span><b>${fmt(c.turns)}</b></div>
        <div class="row"><span>채팅에 쓴 날개 🪽</span><b>${fmt(c.wing)}</b></div>
        <div class="row"><span>채팅에 쓴 깃털 🪶</span><b>${fmt(c.feather)}</b></div>
        <div class="row"><span>리롤 <small>(${fmt(c.rerolls)}회)</small></span><b>🪽${fmt(c.rWing)} · 🪶${fmt(c.rFeather)}</b></div>
        ${modelsHtml(c.models)}
        <div class="muted">분기로 옮겨 온 채팅은 빼고, 각 방에서 직접 나눈 채팅만 셌어요. 지금 남아 있는 채팅 기준이에요.</div>
        <div class="actions"><button class="cg">다시 세기</button></div>`;
    }
    box.querySelector(".cg").onclick = runChar;
  }

  async function runChar() {
    if (charRunning || !curRoom) return;
    charRunning = true; renderChar();
    const st = (s) => { const e = body.querySelector(".box .cst"); if (e) e.textContent = s; };
    try {
      const ch = await findCharacterOf(curRoom.uuid, st);
      if (!ch) throw new Error("CHARACTER_NOT_FOUND");
      const r = await computeCharacter(ch, st);
      r.charUuid = ch;
      charResult = r;
      charRunning = false; renderChar();
    } catch (e) {
      charRunning = false;
      const box = body.querySelector(".box");
      if (box) {
        box.innerHTML = `<div class="err"></div><div class="actions"><button class="cg">다시 세기</button></div>`;
        box.querySelector(".err").textContent = errMsg(e);
        box.querySelector(".cg").onclick = runChar;
      }
    }
  }

  // 화면 전환 대응: 채팅방에서만 버튼 표시
  let lastPath = "";
  setInterval(() => {
    if (!document.body) return;
    if (!host) buildUI();
    if (location.pathname !== lastPath) {
      lastPath = location.pathname;
      panel.classList.remove("open");
      btn.style.display = roomIdFromUrl() ? "" : "none";
    }
  }, 500);
})();
}
