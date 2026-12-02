// ==UserScript==
// @name         티팟 리프 계산기
// @namespace    teapot-leaf-counter
// @version      1.2.0
// @description  티팟 채팅방 하나에서 쓴 리프(채팅/리롤/삭제, 분기 복사분 포함)와 캐릭터별 전체 채팅 횟수를 계산합니다.
// @match        https://teapotchat.com/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

// OrangeMonkey(SaveFrom.net 계열)에서는 실행하지 않음 — Tampermonkey로 설치해야 동작
if (typeof GM_info !== "undefined" && /orange/i.test(String((GM_info && GM_info.scriptHandler) || ""))) {
  const warn = () => {
    if (!document.body || document.getElementById("__mgr_warn")) return;
    const d = document.createElement("div");
    d.id = "__mgr_warn";
    d.textContent = "티팟 리프 계산기는 OrangeMonkey에서 작동하지 않게 막아 뒀어요. OrangeMonkey를 지우고 Tampermonkey로 설치해 주세요.";
    d.style.cssText = "position:fixed;right:14px;bottom:130px;z-index:2147483647;max-width:280px;padding:10px 12px;border-radius:10px;background:#7f1d1d;color:#fff;font:13px/1.5 system-ui,sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.3);cursor:pointer";
    d.onclick = () => d.remove();
    document.body.appendChild(d);
  };
  document.readyState === "loading" ? document.addEventListener("DOMContentLoaded", warn) : warn();
} else {
// 티팟 리프 계산기 — 채팅방 하나에서 쓴 리프 (채팅 / 리롤 / 삭제)
(() => {
  if (window.__tpLeafCounter) return;
  window.__tpLeafCounter = true;

  const API = "https://api.teapotchat.com";
  let capturedAuth = null; // 페이지가 API 호출할 때 쓰는 인증 헤더(메모리에만 보관)

  // ── 1. 페이지의 fetch에서 인증 헤더 가로채기 ──────────────────────
  const origFetch = window.fetch;
  window.fetch = function (input, init) {
    try {
      const url = typeof input === "string" ? input : input && input.url;
      if (url && url.startsWith(API)) {
        let h = init && init.headers;
        if (!h && input instanceof Request) h = input.headers;
        let v = null;
        if (h instanceof Headers) v = h.get("Authorization");
        else if (Array.isArray(h)) v = (h.find(([k]) => /^authorization$/i.test(k)) || [])[1];
        else if (h) for (const k in h) if (/^authorization$/i.test(k)) v = h[k];
        if (v) capturedAuth = v;
      }
    } catch (_) {}
    return origFetch.apply(this, arguments);
  };

  // ── 2. 인증 토큰 (가로챈 헤더 → Firebase 저장소 순) ───────────────
  function readFirebaseToken() {
    return new Promise((resolve) => {
      let req;
      try { req = indexedDB.open("firebaseLocalStorageDb"); } catch (_) { return resolve(null); }
      req.onerror = () => resolve(null);
      req.onsuccess = () => {
        try {
          const all = req.result.transaction("firebaseLocalStorage", "readonly").objectStore("firebaseLocalStorage").getAll();
          all.onsuccess = () => {
            const item = (all.result || []).find((r) => r && r.value && r.value.stsTokenManager);
            const m = item && item.value.stsTokenManager;
            resolve(m && m.accessToken && (!m.expirationTime || m.expirationTime > Date.now() + 30000) ? "Bearer " + m.accessToken : null);
          };
          all.onerror = () => resolve(null);
        } catch (_) { resolve(null); }
      };
    });
  }

  async function api(path, query) {
    const qs = query ? "?" + new URLSearchParams(query).toString() : "";
    const tries = [...new Set([capturedAuth, await readFirebaseToken()].filter(Boolean))];
    if (!tries.length) throw new Error("NO_AUTH");
    let last;
    for (const auth of tries) {
      const res = await origFetch(API + path + qs, { headers: { Authorization: auth } });
      if (res.ok) return res.json();
      last = res.status;
      if (res.status !== 401 && res.status !== 403) break;
    }
    throw new Error(last === 401 || last === 403 ? "NO_AUTH" : "HTTP_" + last);
  }

  // ── 3. 데이터 불러오기 ──────────────────────────────────────────
  const num = (v) => (typeof v === "number" && !Number.isNaN(v) ? v : null);
  const costOf = (c) => (c ? num(c.charge_points) ?? num(c.total) ?? num(c.cost_dict && c.cost_dict.total_cost) : null);
  const toMs = (t) => (typeof t === "string" ? Date.parse(t) : t && t.seconds ? t.seconds * 1000 : t && t._seconds ? t._seconds * 1000 : NaN);

  async function fetchMessages(chatId, onProgress) {
    const byId = new Map();
    let before = null;
    for (let page = 0; page < 1000; page++) {
      const q = { limit: 500 };
      if (before != null) q.before_index = before;
      const d = await api(`/v1/chat/chats/${encodeURIComponent(chatId)}/messages`, q);
      for (const m of d.messages || []) byId.set(m.id, m);
      onProgress(byId.size);
      before = d.next_before_index;
      if (before == null) break;
    }
    return [...byId.values()];
  }

  // 리프 사용 내역(최신순)을 sinceMs 시점까지 훑기 (복사된 메시지의 원래 방 기록도 찾아야 해서 전부 보관)
  async function fetchLogs(sinceMs, onProgress) {
    const logs = [];
    let cursor = null, oldest = null, reachedEnd = false;
    for (let page = 0; page < 2000; page++) {
      const d = await api("/v1/wallet/me/usage-logs", cursor ? { limit: 100, cursor } : { limit: 100 });
      const items = d.items || [];
      for (const it of items) { logs.push(it); oldest = it.created_at; }
      onProgress(logs.length);
      cursor = d.nextCursor;
      if (!cursor || !items.length) { reachedEnd = true; break; }
      if (sinceMs && toMs(oldest) < sinceMs - 5 * 60 * 1000) break;
    }
    return { logs, reachedEnd, oldestMs: toMs(oldest) };
  }

  // ── 4. 계산 ─────────────────────────────────────────────────────
  // 이 방: 총 사용 = 채팅(선택된 답변) + 리롤(나머지 답변) + 삭제(지금은 없는 메시지)
  // 복사분: 분기로 복사돼 온 메시지가 원래 방에서 쓴 리프(선택 답변 + 분기 전까지의 리롤)
  // 모델별 집계: { 모델명: { n: 생성 횟수, cost: 리프 } }
  const modelName = (l, msgModel) => (l && (l.model || l.llm_model_used)) || (msgModel && msgModel.get(l.message_id)) || "알 수 없음";
  function tally(map, name, cost) { const e = map[name] || (map[name] = { n: 0, cost: 0 }); e.n++; e.cost += cost || 0; }
  function mergeModels(a, b) { const o = {}; for (const m of [a, b]) for (const k in m) { o[k] = o[k] || { n: 0, cost: 0 }; o[k].n += m[k].n; o[k].cost += m[k].cost; } return o; }

  function compute(chatId, createdMs, messages, allLogs) {
    const pts = (l) => num(l.charge_points) || 0;
    const sum = (arr) => arr.reduce((a, l) => a + pts(l), 0);
    const group = (arr, key) => { const m = new Map(); for (const l of arr) { const k = key(l); if (!m.has(k)) m.set(k, []); m.get(k).push(l); } return m; };

    const byLogId = new Map(allLogs.filter((l) => l.log_id).map((l) => [l.log_id, l]));
    const here = allLogs.filter((l) => l.chat_id === chatId);
    const hereByMsg = group(here, (l) => l.message_id);
    const byOrigMsg = group(allLogs, (l) => l.chat_id + "/" + l.message_id);
    const ids = new Set(messages.map((m) => m.id));
    const msgModel = new Map(messages.map((m) => [m.id, (m.selected_response && m.selected_response.llm_model_used) || m.llm_model_used]));

    const r = { models: {}, cModels: {}, total: 0, chat: 0, reroll: 0, deleted: 0, turns: 0, rerollCount: 0, deletedCount: 0,
      cChat: 0, cReroll: 0, cTurns: 0, cRerollCount: 0, cNoLog: 0 };
    for (const l of here) {
      tally(r.models, modelName(l, msgModel), pts(l));
      r.total += pts(l);
      if (!ids.has(l.message_id)) { r.deleted += pts(l); r.deletedCount++; }
    }

    for (const m of messages) {
      const sr = m.selected_response || {};
      const selLog = sr.log_id ? byLogId.get(sr.log_id) : null;
      const selCost = selLog ? pts(selLog) : costOf(sr.cost) || 0;
      const hl = hereByMsg.get(m.id) || [];
      const hsum = sum(hl);

      if (selLog && selLog.chat_id === chatId) {
        // 이 방에서 생성된 답변
        r.turns++; r.chat += selCost; r.reroll += hsum - selCost; r.rerollCount += hl.length - 1;
      } else if (selLog) {
        // 다른 방에서 복사돼 온 메시지 (복사 후 이 방에서 리롤했다면 그건 이 방 리롤)
        r.reroll += hsum; r.rerollCount += hl.length;
        const orig = (byOrigMsg.get(selLog.chat_id + "/" + selLog.message_id) || [])
          .filter((l) => !createdMs || toMs(l.created_at) <= createdMs);
        r.cTurns++; r.cChat += selCost; r.cReroll += Math.max(0, sum(orig) - selCost); r.cRerollCount += Math.max(0, orig.length - 1);
        for (const l of orig) tally(r.cModels, modelName(l, msgModel), pts(l));
      } else if (hl.length) {
        // 사용 내역 번호가 없는 옛 기록: 금액으로 나눔
        const c = Math.min(selCost, hsum);
        r.turns++; r.chat += c; r.reroll += hsum - c; r.rerollCount += hl.length - 1;
      } else if (selCost > 0) {
        // 이 방 기록도, 원래 방 기록도 못 찾은 복사 메시지 (기록 시작 전)
        r.cTurns++; r.cChat += selCost; r.cNoLog++;
        tally(r.cModels, (sr.llm_model_used || m.llm_model_used || "알 수 없음"), selCost);
      }
    }
    return r;
  }

  // ── 4-2. 캐릭터 전체 집계 ───────────────────────────────────────
  async function fetchAllChats(onProgress) {
    const chats = [];
    let cursor = null;
    for (let page = 0; page < 500; page++) {
      const d = await api("/v1/chat/chats", cursor ? { limit: 100, cursor } : { limit: 100 });
      chats.push(...(d.chats || []));
      onProgress(chats.length);
      cursor = d.next_cursor;
      if (!cursor || !(d.chats || []).length) break;
    }
    return chats;
  }

  // 이 방에서 직접 나눈 메시지인지: 리프 기록이 있으면 기록의 방으로, 없으면 시각으로 판별
  // (분기로 복사된 메시지는 원래 시각을 그대로 갖고 있어서 방이 생긴 시각보다 이름)
  function isOwn(m, chat, byLogId) {
    const l = m.selected_response && m.selected_response.log_id ? byLogId.get(m.selected_response.log_id) : null;
    if (l) return l.chat_id === chat.id;
    const cm = toMs(chat.time_created), mm = toMs(m.time_created);
    return Number.isNaN(cm) || Number.isNaN(mm) || mm >= cm - 2000;
  }

  async function computeCharacter(ocId, onStatus) {
    const chats = (await fetchAllChats((n) => onStatus(`방 목록 불러오는 중… (${n}개)`))).filter((c) => c.oc_id === ocId);
    const { logs } = await fetchLogs(0, (n) => onStatus(`리프 사용 내역 확인 중… (${n}건)`));
    const byLogId = new Map(logs.filter((l) => l.log_id).map((l) => [l.log_id, l]));
    const roomIds = new Set(chats.map((c) => c.id));

    let turns = 0, done = 0;
    const msgModel = new Map();
    const queue = chats.slice();
    const worker = async () => {
      while (queue.length) {
        const chat = queue.shift();
        const msgs = await fetchMessages(chat.id, () => {});
        for (const m of msgs) {
          if (isOwn(m, chat, byLogId)) turns++;
          msgModel.set(m.id, (m.selected_response && m.selected_response.llm_model_used) || m.llm_model_used);
        }
        onStatus(`방별 채팅 세는 중… (${++done}/${chats.length})`);
      }
    };
    await Promise.all([worker(), worker(), worker(), worker(), worker(), worker()]);

    // 생성 횟수·리프: 지금 있는 방의 기록 + 삭제한 방 중 캐릭터가 기록된 것
    const charLogs = logs.filter((l) => l.chat_id && (roomIds.has(l.chat_id) || l.oc_id === ocId));
    const deletedRooms = new Set(charLogs.filter((l) => !roomIds.has(l.chat_id)).map((l) => l.chat_id));
    const models = {};
    for (const l of charLogs) tally(models, modelName(l, msgModel), num(l.charge_points) || 0);
    return {
      models,
      name: chats[0] && chats[0].oc_name,
      rooms: chats.length,
      turns,
      gens: charLogs.length,
      leaf: charLogs.reduce((a, l) => a + (num(l.charge_points) || 0), 0),
      deletedRooms: deletedRooms.size,
    };
  }

  // ── 5. 화면 ─────────────────────────────────────────────────────
  const esc = (t) => String(t).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const fmt = (n) => (Math.round(n * 100) / 100).toLocaleString("ko-KR");
  const chatIdFromUrl = () => { const m = location.pathname.match(/^\/chat\/([^\/?#]+)/); return m && m[1] !== "new" ? decodeURIComponent(m[1]) : null; };

  let host, root, btn, panel, body;
  function buildUI() {
    host = document.createElement("div");
    host.id = "tp-leaf-counter";
    root = host.attachShadow({ mode: "open" });
    root.innerHTML = `
      <style>
        .btn{position:fixed;right:14px;bottom:130px;z-index:2147483646;width:40px;height:40px;border-radius:50%;
          border:none;background:#16a34a;color:#fff;font-size:20px;cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.25)}
        .btn:hover{background:#15803d}
        .panel{position:fixed;right:14px;bottom:180px;z-index:2147483647;width:260px;padding:14px;border-radius:12px;
          background:#fff;color:#111;font:13px/1.6 system-ui,-apple-system,"Malgun Gothic",sans-serif;
          box-shadow:0 4px 20px rgba(0,0,0,.2);display:none;max-height:calc(100vh - 200px);overflow:auto}
        .panel.open{display:block}
        .head{display:flex;justify-content:space-between;align-items:center;font-weight:700;margin-bottom:8px}
        .x{border:none;background:none;font-size:16px;cursor:pointer;color:#888}
        .total{display:flex;justify-content:space-between;align-items:baseline;padding-bottom:6px;margin-bottom:6px;border-bottom:1px solid #e5e7eb}
        .total b{font-size:20px;color:#16a34a}
        .row{display:flex;justify-content:space-between}
        .sec{font-size:12px;font-weight:700;color:#16a34a}
        .sec:empty{display:none}
        .gap{height:12px}
        .charbox{margin-top:14px;padding-top:12px;border-top:1px dashed #d1d5db}
        .charbox:empty{display:none}
        .cst{color:#888}
        .mhead{font-size:12px;font-weight:700;color:#888;margin-top:8px}
        .mrow span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;margin-right:8px}
        .mrow b{white-space:nowrap;font-weight:600}
        .row span small{color:#888}
        .muted{color:#888;font-size:12px;margin-top:8px;line-height:1.5}
        .err{color:#dc2626}
        .actions{display:flex;gap:6px;margin-top:10px}
        .actions button{flex:1;padding:6px;border:1px solid #d1d5db;border-radius:8px;background:#f9fafb;cursor:pointer;font:inherit;color:inherit}
        @media (prefers-color-scheme:dark){.panel{background:#1f2937;color:#f3f4f6}.total{border-color:#374151}
          .actions button{background:#374151;border-color:#4b5563}}
      </style>
      <button class="btn" title="이 방에서 쓴 리프 계산">🍃</button>
      <div class="panel"><div class="head"><span>이 방에서 쓴 리프</span><button class="x" title="닫기">✕</button></div>
        <div class="body"></div></div>`;
    btn = root.querySelector(".btn");
    panel = root.querySelector(".panel");
    body = root.querySelector(".body");
    btn.onclick = () => { if (panel.classList.toggle("open")) run(); };
    root.querySelector(".x").onclick = () => panel.classList.remove("open");
    document.documentElement.appendChild(host);
  }

  let running = false, lastText = "", currentOc = null, currentOcName = "", charResult = null;
  async function run() {
    const chatId = chatIdFromUrl();
    if (!chatId) { body.innerHTML = `<div class="err">채팅방 안에서 눌러 주세요.</div>`; return; }
    if (running) return;
    running = true;
    body.textContent = "불러오는 중…";
    try {
      const chat = await api(`/v1/chat/chats/${encodeURIComponent(chatId)}`).catch(() => null);
      const createdMs = chat ? toMs(chat.time_created || chat.created_at) : NaN;
      if (chat && chat.oc_id !== currentOc) charResult = null;
      currentOc = chat ? chat.oc_id : null;
      currentOcName = (chat && chat.oc_name) || "";
      const msgs = await fetchMessages(chatId, (n) => (body.textContent = `메시지 불러오는 중… (${n}개)`));
      // 복사된 메시지는 원래 시각을 갖고 있으니, 가장 오래된 메시지 시각까지 내역을 훑음
      const times = msgs.map((m) => toMs(m.time_created)).filter((t) => !Number.isNaN(t));
      if (!Number.isNaN(createdMs)) times.push(createdMs);
      const sinceMs = times.length ? Math.min(...times) : 0;
      const { logs, reachedEnd, oldestMs } = await fetchLogs(sinceMs,
        (n) => (body.textContent = `리프 사용 내역 확인 중… (${n}건)`));
      const r = compute(chatId, Number.isNaN(createdMs) ? 0 : createdMs, msgs, logs);
      const logsIncomplete = reachedEnd && sinceMs && oldestMs > sinceMs + 60 * 1000;
      render(r, logsIncomplete, oldestMs);
    } catch (e) {
      const msg = e.message === "NO_AUTH"
        ? "로그인 정보를 못 찾았어요. 로그인 상태에서 새로고침 후 다시 눌러 주세요."
        : "불러오기 실패 (" + e.message + "). 잠시 후 다시 시도해 주세요.";
      body.innerHTML = `<div class="err"></div><div class="actions"><button class="re">다시 시도</button></div>`;
      body.querySelector(".err").textContent = msg;
      body.querySelector(".re").onclick = run;
    } finally { running = false; }
  }

  function modelsHtml(models, unit) {
    const list = Object.entries(models || {}).sort((a, b) => b[1].n - a[1].n || b[1].cost - a[1].cost);
    if (!list.length) return "";
    const top = list.slice(0, 5);
    return `<div class="mhead">많이 쓴 모델</div>` + top.map(([name, v], i) =>
      `<div class="row mrow"><span>${i + 1}. ${esc(name)}</span><b>${fmt(v.n)}회 <small>· ${fmt(v.cost)}${unit}</small></b></div>`).join("")
      + (list.length > 5 ? `<div class="muted">외 ${list.length - 5}개 모델</div>` : "");
  }
  const modelsText = (models, unit) => Object.entries(models || {}).sort((a, b) => b[1].n - a[1].n).slice(0, 5)
    .map(([name, v], i) => `${i + 1}. ${name} ${fmt(v.n)}회 (${fmt(v.cost)}${unit})`).join("\n");

  function block(title, v) {
    return `
      <div class="sec">${title}</div>
      <div class="total"><span>총 사용 리프</span><b>${fmt(v.total)}</b></div>
      <div class="row"><span>채팅에 쓰인 리프 <small>(${v.turns}턴)</small></span><b>${fmt(v.chat)}</b></div>
      <div class="row"><span>리롤로 날린 리프 <small>(${v.rerollCount}회)</small></span><b>${fmt(v.reroll)}</b></div>
      <div class="row"><span>삭제로 버린 리프 <small>(${v.deletedCount}회)</small></span><b>${fmt(v.deleted)}</b></div>
      ${modelsHtml(v.models, "리프")}`;
  }
  const asText = (title, v) => `[${title}]\n총 사용 리프: ${fmt(v.total)}\n채팅에 쓰인 리프: ${fmt(v.chat)}\n리롤로 날린 리프: ${fmt(v.reroll)}\n삭제로 버린 리프: ${fmt(v.deleted)}` + (v.models && Object.keys(v.models).length ? "\n많이 쓴 모델:\n" + modelsText(v.models, "리프") : "");

  function render(r, logsIncomplete, oldestMs) {
    const own = { models: r.models, total: r.total, chat: r.chat, reroll: r.reroll, deleted: r.deleted, turns: r.turns, rerollCount: r.rerollCount, deletedCount: r.deletedCount };
    const hasCopies = r.cTurns > 0;
    const withCopies = {
      models: mergeModels(r.models, r.cModels), total: r.total + r.cChat + r.cReroll, chat: r.chat + r.cChat, reroll: r.reroll + r.cReroll, deleted: r.deleted,
      turns: r.turns + r.cTurns, rerollCount: r.rerollCount + r.cRerollCount, deletedCount: r.deletedCount,
    };
    lastText = "티팟 리프 사용량\n" + (hasCopies ? asText("이 방만", own) + "\n\n" + asText("복사된 메시지 포함", withCopies) : asText("이 방", own));

    const notes = [];
    if (hasCopies) notes.push(`분기로 복사돼 온 메시지 ${r.cTurns}개가 있어요. 복사분에는 원래 방에서 분기 전까지 리롤한 리프도 들어가고, 원래 방에서 삭제한 메시지는 들어가지 않아요.`);
    if (r.cNoLog) notes.push(`복사된 메시지 중 ${r.cNoLog}개는 원래 방 기록을 못 찾아서 선택된 답변 리프만 넣었어요.`);
    if (logsIncomplete) notes.push(`리프 사용 내역이 ${new Date(oldestMs).toLocaleDateString("ko-KR")}부터만 남아 있어서, 그 이전 사용분은 빠졌을 수 있어요.`);
    body.innerHTML = `
      ${hasCopies ? block("이 방만", own) + `<div class="gap"></div>` + block("복사된 메시지 포함", withCopies) : block("", own)}
      ${notes.map((n) => `<div class="muted">${n}</div>`).join("")}
      <div class="actions"><button class="re">다시 계산</button><button class="cp">복사</button></div>
      <div class="charbox"></div>`;
    renderChar();
    body.querySelector(".re").onclick = run;
    body.querySelector(".cp").onclick = async (ev) => {
      try { await navigator.clipboard.writeText(lastText + (charResult ? "\n\n" + charText(charResult) : "")); ev.target.textContent = "복사됨"; } catch (_) { ev.target.textContent = "복사 실패"; }
    };
  }

  const charText = (c) => `[${c.name || "이 캐릭터"} 전체 ${c.rooms}개 방]\n채팅 횟수: ${fmt(c.turns)}\n리롤·삭제 포함 생성: ${fmt(c.gens)}\n쓴 리프: ${fmt(c.leaf)}` + (Object.keys(c.models || {}).length ? "\n많이 쓴 모델:\n" + modelsText(c.models, "리프") : "");
  let charRunning = false;
  function renderChar() {
    const box = body.querySelector(".charbox");
    if (!box || !currentOc) return;
    const title = `<div class="sec">${esc(currentOcName || "이 캐릭터")} · 모든 방 합계</div>`;
    if (charRunning) { box.innerHTML = title + `<div class="cst">계산 중…</div>`; return; }
    if (!charResult) {
      box.innerHTML = title + `<div class="actions"><button class="cg">이 캐릭터 전체 세기</button></div>
        <div class="muted">방이 많으면 30초쯤 걸릴 수 있어요.</div>`;
      box.querySelector(".cg").onclick = runChar;
      return;
    }
    const c = charResult;
    box.innerHTML = title + `
      <div class="total"><span>채팅 횟수 <small>(${c.rooms}개 방)</small></span><b>${fmt(c.turns)}</b></div>
      <div class="row"><span>리롤·삭제 포함 생성</span><b>${fmt(c.gens)}</b></div>
      <div class="row"><span>쓴 리프</span><b>${fmt(c.leaf)}</b></div>
      ${modelsHtml(c.models, "리프")}
      <div class="muted">채팅 횟수는 지금 남아 있는 턴만 세고, 분기로 복사돼 온 메시지는 빼요. 생성 횟수와 리프는 리프 사용 내역 기준이라 삭제한 메시지·리롤까지 들어가요${c.deletedRooms ? ` (삭제한 방 ${c.deletedRooms}개 포함)` : ""}.</div>
      <div class="actions"><button class="cg">다시 세기</button></div>`;
    box.querySelector(".cg").onclick = runChar;
  }
  async function runChar() {
    if (charRunning || !currentOc) return;
    charRunning = true; renderChar();
    const box = body.querySelector(".charbox");
    const st = (t) => { const e = body.querySelector(".charbox .cst"); if (e) e.textContent = t; };
    try {
      charResult = await computeCharacter(currentOc, st);
    } catch (e) {
      charRunning = false;
      if (box) box.innerHTML = `<div class="err">캐릭터 집계 실패 (${esc(e.message)}). 다시 눌러 주세요.</div><div class="actions"><button class="cg">다시 세기</button></div>`;
      const b = body.querySelector(".charbox .cg"); if (b) b.onclick = runChar;
      return;
    }
    charRunning = false; renderChar();
  }

  // SPA 화면 전환 대응: 채팅방에서만 버튼 표시
  function sync() {
    if (!document.body) return;
    if (!host) buildUI();
    const inChat = !!chatIdFromUrl();
    btn.style.display = inChat ? "" : "none";
    if (!inChat) panel.classList.remove("open");
  }
  let lastPath = "";
  setInterval(() => {
    if (location.pathname !== lastPath || !host) {
      if (panel && location.pathname !== lastPath) panel.classList.remove("open");
      lastPath = location.pathname;
      sync();
    }
  }, 500);
})();

}
