// ==UserScript==
// @name         엘린 채팅 계산기
// @namespace    elyn-chat-counter
// @version      1.1.0
// @description  엘린 채팅방의 채팅 횟수·오브(분기 복사분 제외/포함)과 캐릭터별 전체 채팅 횟수를 계산합니다.
// @match        https://elyn.ai/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

// OrangeMonkey(SaveFrom.net 계열)에서는 실행하지 않음 — Tampermonkey로 설치해야 동작
if (typeof GM_info !== "undefined" && /orange/i.test(String((GM_info && GM_info.scriptHandler) || ""))) {
  const warn = () => {
    if (!document.body || document.getElementById("__mgr_warn")) return;
    const d = document.createElement("div");
    d.id = "__mgr_warn";
    d.textContent = "엘린 채팅 계산기는 OrangeMonkey에서 작동하지 않게 막아 뒀어요. OrangeMonkey를 지우고 Tampermonkey로 설치해 주세요.";
    d.style.cssText = "position:fixed;right:14px;bottom:130px;z-index:2147483647;max-width:280px;padding:10px 12px;border-radius:10px;background:#7f1d1d;color:#fff;font:13px/1.5 system-ui,sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.3);cursor:pointer";
    d.onclick = () => d.remove();
    document.body.appendChild(d);
  };
  document.readyState === "loading" ? document.addEventListener("DOMContentLoaded", warn) : warn();
} else {

(() => {
  if (window.__elynCounter) return;
  window.__elynCounter = true;

  const API = "https://api.elyn.ai/api/v1";
  const COPY_GAP_MS = 2000; // 분기·복사로 옮겨진 채팅은 시각이 방이 만들어진 시각과 같음

  // ── API ─────────────────────────────────────────────────────────
  function token() {
    const c = document.cookie.split("; ").find((x) => x.startsWith("elyn-access-token="));
    return c ? decodeURIComponent(c.slice("elyn-access-token=".length)) : null;
  }
  async function api(path, query) {
    const t = token();
    if (!t) throw new Error("NO_AUTH");
    const qs = query ? "?" + new URLSearchParams(query).toString() : "";
    // 요청이 몰리면 서버가 잠깐 막을 수 있어서, 실패하면 쉬었다가 다시 시도
    for (let attempt = 0; ; attempt++) {
      let res;
      try { res = await fetch(API + path + qs, { headers: { Authorization: "Bearer " + (token() || t) } }); }
      catch (e) { if (attempt >= 5) throw e; await sleep(1000 * 2 ** attempt); continue; }
      if (res.status === 401 || res.status === 403) throw new Error("NO_AUTH");
      if ((res.status === 429 || res.status >= 500) && attempt < 5) { await sleep(1000 * 2 ** attempt); continue; }
      if (!res.ok) throw new Error("HTTP_" + res.status);
      return res.json();
    }
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const num = (v) => (typeof v === "number" && !Number.isNaN(v) ? v : 0);
  const toMs = (t) => Date.parse(t);
  const costOf = (c) => (c.refund ? 0 : num(c.usage_data && c.usage_data.credit_cost));
  const modelOf = (c) => { const u = c.usage_data || {}; return u.model_name || u.model_slug || u.model_id || "알 수 없음"; };
  function tally(map, name, cost) { const e = map[name] || (map[name] = { n: 0, cost: 0 }); e.n++; e.cost += cost || 0; }
  function mergeModels(a, b) { const o = {}; for (const m of [a, b]) for (const k in m) { o[k] = o[k] || { n: 0, cost: 0 }; o[k].n += m[k].n; o[k].cost += m[k].cost; } return o; }
  const isCopied = (c, room) => toMs(c.created_at) - toMs(room.createdAt) <= COPY_GAP_MS;

  async function getRoom(id) {
    const d = await api(`/sessions/${encodeURIComponent(id)}`);
    const s = Array.isArray(d.sessions) ? d.sessions[0] : d.sessions || d.session || d;
    if (!s || !s.id) throw new Error("ROOM_NOT_FOUND");
    return s;
  }

  async function getAllRooms(onProgress) {
    const rooms = [];
    for (let page = 1; page < 200; page++) {
      const d = await api("/sessions", { page, limit: 200 });
      const s = d.sessions || [];
      rooms.push(...s);
      onProgress(rooms.length, d.total);
      if (s.length < 200) break;
    }
    return rooms;
  }

  // ── 계산 ────────────────────────────────────────────────────────
  function summarize(chats, room) {
    const r = { models: {}, cModels: {}, turns: 0, credit: 0, rerolls: 0, rerollEst: 0, refunds: 0,
      cTurns: 0, cCredit: 0, cRerolls: 0, cRerollEst: 0 };
    for (const c of chats) {
      const copied = isCopied(c, room);
      const cost = costOf(c), rr = num(c.reroll_count);
      if (c.refund) r.refunds++;
      tally(copied ? r.cModels : r.models, modelOf(c), cost);
      if (copied) { r.cTurns++; r.cCredit += cost; r.cRerolls += rr; r.cRerollEst += rr * cost; }
      else { r.turns++; r.credit += cost; r.rerolls += rr; r.rerollEst += rr * cost; }
    }
    return r;
  }

  // 복사분은 항상 맨 앞(낮은 depth)에 몰려 있으니, 최신부터 거슬러 올라가다 복사분을 만나면 멈춤
  async function countOwn(room) {
    const out = { turns: 0, credit: 0, rerolls: 0, models: {} };
    let before = null, size = 10;
    for (let i = 0; i < 200; i++) {
      const q = { num_latest_depth: size };
      if (before != null) q.before_depth = before;
      const chats = ((await api(`/sessions/${encodeURIComponent(room.id)}/chats`, q)).chats || [])
        .sort((a, b) => b.depth - a.depth);
      if (!chats.length) break;
      for (const c of chats) {
        if (isCopied(c, room)) return out;
        out.turns++; out.credit += costOf(c); out.rerolls += num(c.reroll_count);
        tally(out.models, modelOf(c), costOf(c));
      }
      before = chats[chats.length - 1].depth;
      if (before <= 0) break;
      size = Math.min(size * 2, 100);
    }
    return out;
  }

  async function computeCharacter(charId, onStatus) {
    const rooms = (await getAllRooms((n, t) => onStatus(`방 목록 불러오는 중… (${n}${t ? "/" + t : ""})`)))
      .filter((r) => r.characterId === charId && !r.isDeleted);
    const tot = { rooms: rooms.length, turns: 0, credit: 0, rerolls: 0, models: {} };
    let done = 0;
    const q = rooms.slice();
    const worker = async () => {
      while (q.length) {
        const room = q.shift();
        const o = await countOwn(room);
        tot.turns += o.turns; tot.credit += o.credit; tot.rerolls += o.rerolls;
        tot.models = mergeModels(tot.models, o.models);
        onStatus(`방별 채팅 세는 중… (${++done}/${rooms.length})`);
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    return tot;
  }

  // ── 화면 ────────────────────────────────────────────────────────
  const esc = (t) => String(t).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const fmt = (n) => Math.round(n).toLocaleString("ko-KR");
  const roomIdFromUrl = () => { const m = location.pathname.match(/^\/chat\/([0-9a-f-]{36})/i); return m ? m[1] : null; };

  let host, root, btn, panel, body;
  function buildUI() {
    host = document.createElement("div");
    host.id = "elyn-chat-counter";
    root = host.attachShadow({ mode: "open" });
    root.innerHTML = `
      <style>
        .btn{position:fixed;right:14px;bottom:130px;z-index:2147483646;width:40px;height:40px;border-radius:50%;
          border:none;background:#7c3aed;color:#fff;font-size:18px;cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.3)}
        .btn:hover{background:#6d28d9}
        .panel{position:fixed;right:14px;bottom:180px;z-index:2147483647;width:270px;padding:14px;border-radius:12px;
          background:#1f1b2e;color:#f3f0ff;font:13px/1.6 system-ui,-apple-system,"Malgun Gothic",sans-serif;
          box-shadow:0 4px 20px rgba(0,0,0,.4);display:none;max-height:calc(100vh - 200px);overflow:auto}
        .panel.open{display:block}
        .head{display:flex;justify-content:space-between;align-items:center;font-weight:700;margin-bottom:8px}
        .x{border:none;background:none;font-size:16px;cursor:pointer;color:#a99fd0}
        .sec{font-size:12px;font-weight:700;color:#c4b5fd;margin-top:2px}
        .total{display:flex;justify-content:space-between;align-items:baseline;padding-bottom:6px;margin-bottom:6px;border-bottom:1px solid #3b3358}
        .total b{font-size:20px;color:#c4b5fd}
        .row{display:flex;justify-content:space-between}
        .row span small{color:#a99fd0}
        .gap{height:12px}
        .muted{color:#a99fd0;font-size:12px;margin-top:8px;line-height:1.5}
        .err{color:#fca5a5}
        .mhead{font-size:12px;font-weight:700;color:#a99fd0;margin-top:8px}
        .mrow span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;margin-right:8px}
        .mrow b{white-space:nowrap;font-weight:600}
        .box{margin-top:14px;padding-top:12px;border-top:1px dashed #3b3358}
        .actions{display:flex;gap:6px;margin-top:10px}
        .actions button{flex:1;padding:6px;border:1px solid #4c4370;border-radius:8px;background:#2a2440;color:inherit;cursor:pointer;font:inherit}
      </style>
      <button class="btn" title="이 방 채팅 계산">✦</button>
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

  let running = false, curRoom = null, charResult = null, charRunning = false, lastText = "";
  async function run() {
    const id = roomIdFromUrl();
    if (!id) { body.innerHTML = `<div class="err">채팅방 안에서 눌러 주세요.</div>`; return; }
    if (running) return;
    running = true;
    body.textContent = "불러오는 중…";
    try {
      const room = await getRoom(id);
      if (!curRoom || curRoom.characterId !== room.characterId) charResult = null;
      curRoom = room;
      const chats = (await api(`/sessions/${encodeURIComponent(id)}/chats`)).chats || [];
      render(summarize(chats, room));
    } catch (e) {
      body.innerHTML = `<div class="err"></div><div class="actions"><button class="re">다시 시도</button></div>`;
      body.querySelector(".err").textContent = errMsg(e);
      body.querySelector(".re").onclick = run;
    } finally { running = false; }
  }

  function modelsHtml(models) {
    const list = Object.entries(models || {}).sort((a, b) => b[1].n - a[1].n || b[1].cost - a[1].cost);
    if (!list.length) return "";
    return `<div class="mhead">많이 쓴 모델</div>` + list.slice(0, 5).map(([name, v], i) =>
      `<div class="row mrow"><span>${i + 1}. ${esc(name)}</span><b>${fmt(v.n)}회 <small>· ${fmt(v.cost)}오브</small></b></div>`).join("")
      + (list.length > 5 ? `<div class="muted">외 ${list.length - 5}개 모델</div>` : "");
  }
  const modelsText = (models) => Object.entries(models || {}).sort((a, b) => b[1].n - a[1].n).slice(0, 5)
    .map(([name, v], i) => `${i + 1}. ${name} ${fmt(v.n)}회 (${fmt(v.cost)}오브)`).join(" / ");

  function block(title, v) {
    return `
      ${title ? `<div class="sec">${title}</div>` : ""}
      <div class="total"><span>채팅 횟수</span><b>${fmt(v.turns)}</b></div>
      <div class="row"><span>쓴 오브</span><b>${fmt(v.credit)}</b></div>
      <div class="row"><span>리롤 <small>(${fmt(v.rerolls)}회)</small></span><b>≈ ${fmt(v.rerollEst)}</b></div>
      ${modelsHtml(v.models)}`;
  }

  function render(r) {
    const hasCopies = r.cTurns > 0;
    const own = { models: r.models, turns: r.turns, credit: r.credit, rerolls: r.rerolls, rerollEst: r.rerollEst };
    const all = { models: mergeModels(r.models, r.cModels), turns: r.turns + r.cTurns, credit: r.credit + r.cCredit, rerolls: r.rerolls + r.cRerolls, rerollEst: r.rerollEst + r.cRerollEst };
    const line = (t, v) => `[${t}] 채팅 ${fmt(v.turns)}회 · 오브 ${fmt(v.credit)} · 리롤 ${fmt(v.rerolls)}회(약 ${fmt(v.rerollEst)})` + (Object.keys(v.models).length ? `\n  많이 쓴 모델: ${modelsText(v.models)}` : "");
    lastText = "엘린 채팅 계산\n" + (hasCopies ? line("이 방만", own) + "\n" + line("복사분 포함", all) : line("이 방", own));
    const notes = [];
    if (hasCopies) notes.push(`분기·복사로 옮겨 온 채팅 ${fmt(r.cTurns)}개가 있어요.`);
    notes.push("리롤 오브는 기록이 남지 않아 \"리롤 횟수 × 그 턴 오브\"으로 어림한 값이에요. 삭제한 채팅은 기록이 남지 않아 셀 수 없어요.");
    if (r.refunds) notes.push(`환불된 채팅 ${r.refunds}개는 오브에서 뺐어요.`);
    body.innerHTML = `
      ${hasCopies ? block("이 방만 (분기 이후)", own) + `<div class="gap"></div>` + block("복사된 채팅 포함", all) : block("", own)}
      ${notes.map((n) => `<div class="muted">${esc(n)}</div>`).join("")}
      <div class="actions"><button class="re">다시 계산</button><button class="cp">복사</button></div>
      <div class="box"></div>`;
    body.querySelector(".re").onclick = run;
    body.querySelector(".cp").onclick = async (ev) => {
      const text = lastText + (charResult ? "\n" + charText(charResult) : "");
      try { await navigator.clipboard.writeText(text); ev.target.textContent = "복사됨"; } catch (_) { ev.target.textContent = "복사 실패"; }
    };
    renderChar();
  }

  const charName = () => (curRoom && curRoom.character && curRoom.character.name) || "이 캐릭터";
  const charText = (c) => `[${charName()} 모든 방 ${c.rooms}개] 채팅 ${fmt(c.turns)}회 · 오브 ${fmt(c.credit)} · 리롤 ${fmt(c.rerolls)}회` + (Object.keys(c.models || {}).length ? `\n  많이 쓴 모델: ${modelsText(c.models)}` : "");

  function renderChar(status) {
    const box = body.querySelector(".box");
    if (!box || !curRoom) return;
    const title = `<div class="sec">${esc(charName())} · 모든 방 합계</div>`;
    if (charRunning) { box.innerHTML = title + `<div class="muted cst">${esc(status || "계산 중…")}</div>`; return; }
    if (!charResult) {
      box.innerHTML = title + `<div class="actions"><button class="cg">이 캐릭터 전체 세기</button></div>
        <div class="muted">방이 많으면 1분쯤 걸릴 수 있어요.</div>`;
    } else {
      const c = charResult;
      box.innerHTML = title + `
        <div class="total"><span>채팅 횟수 <small>(${fmt(c.rooms)}개 방)</small></span><b>${fmt(c.turns)}</b></div>
        <div class="row"><span>쓴 오브</span><b>${fmt(c.credit)}</b></div>
        <div class="row"><span>리롤</span><b>${fmt(c.rerolls)}회</b></div>
        ${modelsHtml(c.models)}
        <div class="muted">분기·복사로 옮겨 온 채팅은 빼고, 각 방에서 직접 나눈 채팅만 셌어요. 지금 남아 있는 채팅 기준이에요.</div>
        <div class="actions"><button class="cg">다시 세기</button></div>`;
    }
    box.querySelector(".cg").onclick = runChar;
  }

  async function runChar() {
    if (charRunning || !curRoom) return;
    charRunning = true; renderChar();
    try {
      charResult = await computeCharacter(curRoom.characterId, (s) => {
        const e = body.querySelector(".box .cst"); if (e) e.textContent = s;
      });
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
