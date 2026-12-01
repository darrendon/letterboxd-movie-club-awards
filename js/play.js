// The phone page.
//
// Phones see the question the TV shows (never the answer), pick a team once, and lock in one
// answer per question. The host's laptop checks and scores it; the result shows up here once
// the answer is revealed on the TV. Faster right answers are worth more.

import { Relay, brokerFor, cleanCode, TOPIC_ROOT } from "./relay.js?v=__V__";
import { speedPoints, MAX_POINTS, MIN_POINTS, DEFAULT_TIME, ORDER_SEP, FOOL_POINTS, HINT_COST } from "./audience.js?v=__V__";

const STORE_KEY = "mcawards.play.v1";

const esc = (v) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const pts = (n) => Number(n || 0).toLocaleString("en-US");

function load() {
  try {
    return JSON.parse(localStorage.getItem(STORE_KEY) || "null");
  } catch {
    return null;
  }
}

function store() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(me));
  } catch {
    /* private window: fine */
  }
}

const me = Object.assign({ id: "p" + Math.random().toString(36).slice(2, 12), name: "", code: "", team: "", joined: false, last: {} }, load() || {});
const params = new URLSearchParams(location.search);
const linkCode = cleanCode(params.get("code"));
if (linkCode && linkCode !== me.code) {
  me.code = linkCode;
  me.joined = false;
  me.team = "";
}
store();

let relay = null;
let topic = "";
let status = "idle"; // idle | connecting | live | down
let view = null; // the latest message from the host
let pending = null; // { qid, text } sent but not confirmed yet
let picked = null; // the option tapped but not locked in yet
let ordered = null; // { qid, list: [items placed so far] } for ordering questions
let joinError = "";
let lastJoinSent = 0;
let resendTimer = null;
let formKey = "";
let lastPhase = null;
let listSent = { qid: null, items: [] }; // titles this phone has sent on a name-as-many question
let voted = load()?.voted || {}; // ballot: code -> picks
let ballotDraft = {}; // radio name -> value picked so far, so a redraw never loses them
let lastViewHtml = "";
const hintsTaken = {}; // qid -> list of hint indexes this phone has opened
const hintCount = (qid) => (hintsTaken[qid] || []).length;
const starsHtml = (n) => "★".repeat(Math.floor(n)) + (n % 1 ? "½" : "");
const firstSeen = {}; // qid -> when this phone first saw the question open
const timeFor = {}; // qid -> seconds

// ---------------------------------------------------------------------------
// Connection
// ---------------------------------------------------------------------------

function connect() {
  const broker = brokerFor(me.code);
  if (!broker) return;
  relay?.close();
  view = null;
  topic = TOPIC_ROOT + me.code;
  relay = new Relay(broker.url, {
    onMessage: (t, m) => {
      if (t !== topic + "/s") return;
      view = m;
      const mine = m.players?.[me.id];
      if (!m.closed && (!mine || (!m.solo && mine.t !== me.team))) sendJoin();
      if (m.q?.open) {
        // The host tells us how long is left, so a late joiner's clock is right too.
        const k = clockKey(m.q);
        if (!firstSeen[k]) {
          firstSeen[k] = Date.now() - (m.q.time * 1000 - (m.q.left ?? m.q.time * 1000));
          timeFor[k] = m.q.time;
        }
      }
      if (pending && (pending.qid !== m.q?.qid || mine?.g)) pending = null;
      if (pending && mine?.x?.retry && mine.x.retry === pending.text && !mine.x.bluff) pending = null; // that "bluff" was real: try again
      if (picked && picked.qid !== m.q?.qid) picked = null;
      if (ordered && ordered.qid !== m.q?.qid) ordered = null;
      if (m.q?.type === "bluff" && m.q.phase !== lastPhase) {
        // Writing → picking: the "sent" state belongs to the old phase.
        pending = null;
        picked = null;
        lastPhase = m.q.phase;
      }
      if (listSent.qid && listSent.qid !== m.q?.qid) listSent = { qid: null, items: [] };
      // If the host dropped the team we picked, pick again.
      if (me.team && m.teamList && !m.teamList.includes(me.team)) {
        me.team = "";
        store();
      }
      render();
    },
    onStatus: (s) => {
      status = s;
      if (s === "live") sendJoin(true);
      render();
    },
  });
  relay.subscribe(topic + "/s");
  relay.start();
  status = "connecting";
}

const clockKey = (q) => (q ? q.qid + (q.phase === "pick" ? ":pick" : "") : "");

function sendJoin(force = false) {
  if (!relay) return;
  if (!force && Date.now() - lastJoinSent < 3000) return;
  lastJoinSent = Date.now();
  relay.publish(topic + "/h", { t: "join", id: me.id, name: me.name, team: me.team });
}

setInterval(() => sendJoin(true), 25000);

// Name-as-many: every title goes straight out; the host tells us which ones counted.
function sendListItem(text) {
  const q = view?.q;
  if (!q?.open || !text) return;
  if (listSent.qid !== q.qid) listSent = { qid: q.qid, items: [] };
  listSent.items.push(text);
  relay.publish(topic + "/h", { t: "answer", id: me.id, qid: q.qid, text, phase: "list" });
  render();
}

function sendVote(picks) {
  voted[me.code] = picks;
  me.voted = voted;
  store();
  relay.publish(topic + "/h", { t: "vote", id: me.id, name: me.name, votes: picks });
  render();
}

function sendAnswer(text, extra = {}) {
  const q = view?.q;
  if (!q?.open) return;
  pending = { qid: q.qid, text };
  const keep = Object.entries(me.last || {}).slice(-5);
  me.last = Object.fromEntries([...keep, [q.qid, text]]);
  store();
  const msg = { t: "answer", id: me.id, qid: q.qid, text, hints: hintCount(q.qid), ...extra };
  relay.publish(topic + "/h", msg);
  clearInterval(resendTimer);
  let tries = 0;
  resendTimer = setInterval(() => {
    if (!pending || pending.qid !== msg.qid || ++tries > 6) return clearInterval(resendTimer);
    relay.publish(topic + "/h", msg);
  }, 2500);
  render();
}

// ---------------------------------------------------------------------------
// Screens
// ---------------------------------------------------------------------------

const app = document.getElementById("app");

function render() {
  if (!me.joined) return renderJoin();
  // Team pick only once the host has told us this is a team game; before the first update, show the normal "connecting" screen.
  if (view && !view.solo && !me.team) return renderTeamPick();
  if (!document.getElementById("pp-top")) {
    lastViewHtml = "";
    app.innerHTML = `<main class="pp">
      <header class="pp-top" id="pp-top"></header>
      <section id="pp-view"></section>
      <section id="pp-form"></section>
      <section id="pp-lb"></section>
      <footer class="pp-foot">${view?.solo ? "" : `<button class="link" id="pp-team">Change team</button> · `}<button class="link" id="pp-leave">Change name or room</button></footer>
    </main>`;
    document.getElementById("pp-leave").onclick = () => {
      me.joined = false;
      store();
      relay?.close();
      relay = null;
      app.innerHTML = "";
      render();
    };
    const teamBtn = document.getElementById("pp-team");
    if (teamBtn) teamBtn.onclick = () => {
      me.team = "";
      store();
      app.innerHTML = "";
      render();
    };
  }
  const mine = view?.players?.[me.id];
  const solo = !!view?.solo;
  const dot = status === "live" ? "live" : status === "down" ? "down" : "connecting";
  const myTeam = view?.teams?.find((t) => t[0] === (solo ? mine?.t : me.team));
  document.getElementById("pp-top").innerHTML = `
    <div class="pp-me"><span class="aud-dot ${dot}"></span><strong>${esc(me.name)}</strong>${solo ? "" : `<span class="pp-subj">${esc(me.team)}</span>`}</div>
    <div class="pp-score">${
      mine
        ? solo
          ? `${pts(mine.p)} points${view.count > 1 ? `<br><span class="small">#${mine.r} of ${view.count}</span>` : ""}`
          : `${myTeam ? `Team: ${pts(myTeam[1])} · #${myTeam[2]}` : ""}<br><span class="small">You: ${pts(mine.p)}${view.count > 1 ? ` · #${mine.r} of ${view.count}` : ""}</span>`
        : status === "live"
          ? "Joining…"
          : "Connecting…"
    }</div>`;
  const viewHtml = questionHtml(mine);
  const viewEl = document.getElementById("pp-view");
  // Compare against the string we last rendered, not the DOM's serialisation of it (which never
  // matches exactly), or every host update would rebuild the ballot and wipe the picks.
  if (lastViewHtml !== viewHtml) {
    lastViewHtml = viewHtml;
    viewEl.innerHTML = viewHtml;
    const bf = document.getElementById("pp-ballot");
    if (bf) {
      bf.onsubmit = (e) => {
        e.preventDefault();
        const picks = {};
        (view.ballot.categories || []).forEach((c, i) => (picks[i] = bf.elements["c" + i]?.value || ""));
        sendVote(picks);
      };
      for (const r of bf.querySelectorAll("input[type=radio]")) {
        if (ballotDraft[r.name] === r.value) r.checked = true;
        r.onchange = () => {
          ballotDraft[r.name] = r.value;
          r.closest(".pp-choices").querySelectorAll(".pp-choice").forEach((l) => l.classList.toggle("on", l.querySelector("input").checked));
        };
        if (r.checked) r.closest(".pp-choice").classList.add("on");
      }
    }
    document.getElementById("pp-revote")?.addEventListener("click", () => {
      delete voted[me.code];
      me.voted = voted;
      store();
      render();
    });
  }
  renderForm(mine);
  // The leaderboard waits until the question is over, so the answer form stays on top.
  document.getElementById("pp-lb").innerHTML = view?.q && !view.q.revealed ? "" : lbHtml(mine);
}

function questionHtml(mine) {
  if (!view) return `<div class="pp-wait"><div class="pp-spinner"></div><p>${status === "down" ? "Reconnecting…" : "Connecting to the game…"}</p></div>`;
  if (view.closed) return `<div class="pp-wait"><p>The host has turned off play-along for now.</p></div>`;
  const q = view.q;
  if (!q && view.ballot) return ballotHtml();
  if (!q) {
    const sc = view.screen || {};
    let line = "Questions show up here as soon as they're on the TV. Keep this page open.";
    if (sc.screen === "round") line = `${sc.roundLabel || `Round ${sc.roundNo}`}: ${sc.roundTitle}. Get ready…`;
    if (sc.screen === "standings") line = "Standings are on the TV.";
    if (sc.screen === "final") line = "That's a wrap! Final results are on the TV.";
    return `<div class="pp-wait"><p class="pp-big">${sc.screen === "final" ? "🏆" : "You're in!"}</p><p>${esc(line)}</p>${lastResult(mine)}</div>`;
  }
  return `<div class="pp-q ${q.double ? "million" : ""}">
    <div class="pp-grade">${esc(q.round)}${q.double ? " · Double points" : ""}${q.practice ? " · practice, no points" : ""}${q.tiebreak ? " · tiebreaker" : ""}</div>
    <div class="pp-text">${esc(q.text)}</div>
    ${q.image ? `<p class="small">🖼 Look at the picture on the TV.</p>` : ""}
    ${q.rank ? `<p class="small">#${q.rank} in the Letterboxd Top 500</p>` : ""}
    ${q.quote ? `<blockquote class="pp-quote">“${esc(q.quote)}”</blockquote>` : ""}
    ${q.quotes ? q.quotes.map((r) => `<blockquote class="pp-quote review"><span class="stars">${starsHtml(r.stars)}</span>${esc(r.text).replace(/\n/g, "<br>")}</blockquote>`).join("") : ""}
    ${q.top4 ? `<ol class="pp-top4">${q.top4.map((t) => `<li>${esc(t)}</li>`).join("")}</ol>` : ""}
    ${q.hint ? `<p class="small">${esc(q.hint)}</p>` : ""}
    ${q.revealed ? revealHtml(mine) : ""}
  </div>`;
}

function revealHtml(mine) {
  const g = mine?.g;
  const st = view.stats;
  const x = mine?.x || {};
  const type = view.q.type;
  let line = `<p class="pp-res none">You didn't answer this one.</p>`;
  if (Array.isArray(g)) {
    line = g[0] ? `<p class="pp-res ok">✓ You got it! <strong>+${pts(g[1])}</strong></p>` : `<p class="pp-res no">✗ You said “${esc(g[2])}”</p>`;
  }
  if (x.hints && Array.isArray(g)) line = line.replace("</p>", ` <span class="small">(${x.hints} hint${x.hints === 1 ? "" : "s"})</span></p>`);
  if (type === "list") {
    const n = x.hits?.length || 0;
    line = `<p class="pp-res ${n ? "ok" : "none"}">You named <strong>${n}</strong>${n ? `: ${esc(x.hits.join(", "))}` : ""} <strong>+${pts(g?.[1] || 0)}</strong></p>`;
  } else if (type === "bluff") {
    const parts = [];
    const need = (String(view.answer).split(", ") || []).length;
    if (x.picks) parts.push(`${x.right === need ? "✓ " : x.right ? "" : "✗ "}you found ${x.right} of ${need} real ones`);
    if (x.fooled) parts.push(`😈 your bluff “${esc(x.bluff)}” fooled ${x.fooled}`);
    else if (x.bluff) parts.push(`your bluff “${esc(x.bluff)}” fooled nobody`);
    line = `<p class="pp-res ${(g?.[1] || 0) > 0 ? "ok" : "no"}">${parts.join(" · ") || "You sat this one out."} <strong>+${pts(g?.[1] || 0)}</strong></p>`;
  } else if (type === "rare") {
    if (g) line = g[0] ? `<p class="pp-res ok">✓ “${esc(g[2])}” counts. <strong>+${pts(g[1])}</strong> ${g[1] >= 1000 ? "Nobody else said it!" : ""}</p>` : `<p class="pp-res no">✗ “${esc(g[2])}” wasn't on the list.</p>`;
  } else if (type === "manual") {
    line = "";
  }
  const team = view.solo ? null : st?.teams?.find((t) => t.team === me.team);
  const ans =
    type === "order"
      ? `<ol class="pp-order-answer">${String(view.answer).split(ORDER_SEP).map((x) => `<li>${esc(x)}</li>`).join("")}</ol>`
      : esc(view.answer);
  if (type === "order" && Array.isArray(g) && !g[0] && g[1] > 0) line = `<p class="pp-res ok">Partly right: <strong>+${pts(g[1])}</strong></p>`;
  const label = type === "order" ? (view.q.ends ? esc(view.q.ends[0]) + " → " + esc(view.q.ends[1]) : "Right order") : type === "bluff" ? "The real Top 4" : type === "list" || type === "rare" ? "The list" : type === "manual" ? "Results" : "Answer";
  return `<div class="pp-reveal">
    ${type === "manual" ? "" : `<div class="pp-answer"><span>${label}</span>${ans}</div>`}
    ${line}
    ${rankLine(mine)}
    ${team ? `<p class="small">${esc(me.team)}: ${team.right}/${team.size} right, <b>+${pts(team.pts)}</b> team points</p>` : ""}
    ${st ? `<p class="small">${st.right} of ${st.answered} got it${st.fastest ? ` · fastest: ${esc(st.fastest.name)} in ${st.fastest.secs}s` : ""}</p>` : ""}
  </div>`;
}

function ballotHtml() {
  const cats = view.ballot.categories || [];
  const done = voted[me.code];
  if (done) {
    return `<div class="pp-q"><div class="pp-grade">Oscars ballot</div><div class="pp-text">🗳 Your ballot is in.</div>
      <ol class="pp-top4">${cats.map((c, i) => `<li><span class="small">${esc(c.title)}:</span> ${esc(done[i] || "—")}</li>`).join("")}</ol>
      <p class="small"><button class="link" id="pp-revote">Change my votes</button></p></div>`;
  }
  return `<div class="pp-q"><div class="pp-grade">Oscars ballot</div><div class="pp-text">Vote for this year's club awards. Results are on the TV before trivia starts.</div>
    <form id="pp-ballot" class="pp-form pp-ballot">${cats
      .map(
        (c, i) => `<fieldset><legend>${esc(c.title)}</legend><div class="pp-choices">${(c.nominees || [])
          .map((n, j) => `<label class="pp-choice pp-radio"><input type="radio" name="c${i}" value="${esc(n)}" required><span>${j + 1}</span>${esc(n)}</label>`)
          .join("")}</div></fieldset>`
      )
      .join("")}<button class="btn primary big" type="submit">Cast my ballot</button></form></div>`;
}

function lastResult(mine) {
  if (!mine?.l) return "";
  return mine.l[0] ? `<p class="pp-res ok">Last question: ✓ +${pts(mine.l[1])}</p>` : `<p class="pp-res no">Last question: ✗</p>`;
}

function worthNow() {
  const q = view?.q;
  if (!q) return 0;
  const k = clockKey(q);
  const w = Math.min(speedPoints(Date.now() - (firstSeen[k] || Date.now()), timeFor[k] || DEFAULT_TIME), MAX_POINTS - hintCount(q.qid) * HINT_COST);
  return q.double ? w * 2 : w;
}
function secondsLeft() {
  const q = view?.q;
  if (!q) return 0;
  const k = clockKey(q);
  const t = (timeFor[k] || DEFAULT_TIME) * 1000;
  return Math.max(0, Math.ceil((t - (Date.now() - (firstSeen[k] || Date.now()))) / 1000));
}

// The answer form is only rebuilt when it has to be.
function renderForm(mine) {
  const el = document.getElementById("pp-form");
  const q = view?.q;
  let key = "none";
  if (q && q.phase === "read" && !q.revealed) key = "reading:" + q.qid;
  else if (view && !view.closed && q?.open) {
    const phase = q.phase || "";
    if (q.type === "manual") key = "manual:" + q.qid;
    else if (q.type === "list") key = "list:" + q.qid + ":" + (listSent.qid === q.qid ? listSent.items.length : 0) + ":" + (mine?.x?.hits?.length || 0);
    else if (q.type === "bluff" && phase === "write" && (mine?.x?.bluff || pending?.qid === q.qid)) key = "bluffed:" + q.qid;
    else if (q.type === "bluff" && phase === "write") key = "bluff:" + q.qid + ":" + (mine?.x?.retry || "");
    else if (q.type === "bluff" && mine?.g) key = "locked:" + q.qid + ":pick";
    else if (q.type === "bluff" && pending?.qid === q.qid) key = "sending:" + q.qid + ":pick";
    else if (q.type === "bluff") key = "options:" + q.qid + ":" + (picked?.qid === q.qid ? picked.text : "");
    else if (mine?.g) key = "locked:" + q.qid;
    else if (pending?.qid === q.qid) key = "sending:" + q.qid;
    else if (q.type === "order") key = "order:" + q.qid + ":" + (ordered?.qid === q.qid ? ordered.list.join("|") : "");
    else if (q.type === "text" || q.type === "rare") key = "text:" + q.qid + ":" + (hintsTaken[q.qid] || []).join("");
    else key = "choices:" + q.qid + ":" + (picked?.qid === q.qid ? picked.text : "");
  } else if (q && !q.open && !q.revealed) key = "closed:" + q.qid;
  if (key === formKey) return updateWorth();
  formKey = key;
  if (key.startsWith("options")) {
    const list = q.options || [];
    const need = Math.min(q.need || 4, list.length);
    const sel = picked?.qid === q.qid && Array.isArray(picked.list) ? picked.list : [];
    const myBluff = mine?.x?.bluff;
    const done = sel.length === need;
    el.innerHTML = `<div class="pp-form">
      <label>Pick the ${need} you think are really in the Top ${need} <span class="pp-worth">worth <b id="pp-worth"></b> · <span id="pp-left"></span>s</span></label>
      <div class="pp-choices">${list
        .map((c, i) => `<button class="pp-choice ${sel.includes(c) ? "on" : ""} ${c === myBluff ? "mine" : ""}" data-i="${i}" ${c === myBluff ? "disabled" : ""}><span>${sel.includes(c) ? "✓" : String.fromCharCode(65 + i)}</span>${esc(c)}${c === myBluff ? " <em>(yours)</em>" : ""}</button>`)
        .join("")}</div>
      <button class="btn primary big" id="pp-lock" ${done ? "" : "disabled"}>${done ? "Lock in these " + need : `${sel.length} of ${need} picked`}</button>
    </div>`;
    for (const b of el.querySelectorAll(".pp-choice")) {
      b.onclick = () => {
        const cur = [...sel];
        const c = list[Number(b.dataset.i)];
        const i = cur.indexOf(c);
        if (i >= 0) cur.splice(i, 1);
        else if (cur.length < need) cur.push(c);
        picked = { qid: q.qid, list: cur, text: cur.join("|") };
        render();
      };
    }
    document.getElementById("pp-lock").onclick = () => done && sendAnswer(sel.join(ORDER_SEP), { picks: sel });
  } else if (key.startsWith("choices")) {
    const sel = picked?.qid === q.qid ? picked.text : null;
    const list = q.choices;
    if (q.menu) {
      // Long lists (everyone in the club) come as a dropdown.
      el.innerHTML = `<div class="pp-form">
        <label for="pp-menu">Pick one <span class="pp-worth">worth <b id="pp-worth"></b> · <span id="pp-left"></span>s</span></label>
        <select id="pp-menu"><option value="">Choose…</option>${list.map((c) => `<option value="${esc(c)}" ${sel === c ? "selected" : ""}>${esc(c)}</option>`).join("")}</select>
        <button class="btn primary big" id="pp-lock" ${sel ? "" : "disabled"}>${sel ? `Lock in “${esc(sel)}”` : "Choose a name"}</button>
      </div>`;
      document.getElementById("pp-menu").onchange = (e) => {
        picked = { qid: q.qid, text: e.target.value || null };
        render();
      };
      document.getElementById("pp-lock").onclick = () => sel && sendAnswer(sel);
      return;
    }
    el.innerHTML = `<div class="pp-form">
      <label>Pick one <span class="pp-worth">worth <b id="pp-worth"></b> · <span id="pp-left"></span>s</span></label>
      <div class="pp-choices">${list
        .map((c, i) => `<button class="pp-choice ${sel === c ? "on" : ""}" data-i="${i}"><span>${String.fromCharCode(65 + i)}</span>${esc(c)}</button>`)
        .join("")}</div>
      <button class="btn primary big" id="pp-lock" ${sel ? "" : "disabled"}>${sel ? `Lock in “${esc(sel)}”` : "Tap an answer"}</button>
    </div>`;
    for (const b of el.querySelectorAll(".pp-choice")) {
      b.onclick = () => {
        picked = { qid: q.qid, text: list[Number(b.dataset.i)] };
        render();
      };
    }
    document.getElementById("pp-lock").onclick = () => sel && sendAnswer(sel);
  } else if (key.startsWith("bluff:")) {
    const retry = mine?.x?.retry;
    el.innerHTML = `<form class="pp-form" id="pp-ans" autocomplete="off">
      ${retry ? `<p class="pp-res ok">🎯 “${esc(retry)}” really is in their Top 4! Nice guess, but it can't be your bluff. Try another.</p>` : ""}
      <label for="pp-text">Your bluff <span class="pp-worth"><span id="pp-left"></span>s</span></label>
      <input id="pp-text" maxlength="80" autocorrect="off" spellcheck="false" enterkeyhint="send" placeholder="A film that could be in their Top 4">
      <button class="btn primary big" type="submit">Send my bluff</button>
      <p class="small">Make it believable. You get ${pts(FOOL_POINTS)} points for every player who falls for it. Then you'll pick the real one.</p>
    </form>`;
    document.getElementById("pp-ans").onsubmit = (e) => {
      e.preventDefault();
      const text = document.getElementById("pp-text").value.trim();
      if (!text) return;
      document.getElementById("pp-text").blur();
      sendAnswer(text, { phase: "write" });
    };
  } else if (key.startsWith("bluffed")) {
    el.innerHTML = `<div class="pp-locked">😈 Bluff sent${mine?.x?.bluff ? `<strong>${esc(mine.x.bluff)}</strong>` : ""}<span class="small">When everyone's in, you'll pick the real one from the mix.</span></div>`;
  } else if (key.startsWith("list")) {
    const hits = mine?.x?.hits || [];
    const sent = listSent.qid === q.qid ? listSent.items : [];
    const dup = sent.filter((t) => !hits.some((h) => h.toLowerCase() === t.toLowerCase()));
    el.innerHTML = `<form class="pp-form" id="pp-ans" autocomplete="off">
      <label for="pp-text">Name one, send, name another <span class="pp-worth">${pts(q.each || 100)} each · <span id="pp-left"></span>s</span></label>
      <div class="row"><input id="pp-text" maxlength="80" autocorrect="off" spellcheck="false" enterkeyhint="send" placeholder="A film title"><button class="btn primary" type="submit">Add</button></div>
      <p class="pp-hits">${hits.length ? `✓ ${hits.length} so far: ${hits.map((h) => `<b>${esc(h)}</b>`).join(", ")}` : "Nothing counted yet."}${dup.length ? `<br><span class="small">Not counted: ${esc(dup.slice(-3).join(", "))}</span>` : ""}</p>
    </form>`;
    const input = document.getElementById("pp-text");
    document.getElementById("pp-ans").onsubmit = (e) => {
      e.preventDefault();
      const text = input.value.trim();
      if (!text) return;
      input.value = "";
      sendListItem(text);
      setTimeout(() => document.getElementById("pp-text")?.focus(), 0);
    };
    input.focus();
  } else if (key.startsWith("manual")) {
    el.innerHTML = `<div class="pp-locked">📺 This one's played on the big screen<span class="small">The host enters the results.</span></div>`;
  } else if (key.startsWith("order")) {
    const list = ordered?.qid === q.qid ? ordered.list : [];
    const items = q.items || [];
    const done = list.length === items.length;
    el.innerHTML = `<div class="pp-form">
      <label>Tap in order${q.ends ? `: <b>${esc(q.ends[0])}</b> first` : ""} <span class="pp-worth">worth <b id="pp-worth"></b> · <span id="pp-left"></span>s</span></label>
      <div class="pp-choices">${items
        .map((c) => {
          const n = list.indexOf(c);
          return `<button class="pp-choice ${n >= 0 ? "on" : ""}" data-item="${esc(c)}"><span>${n >= 0 ? n + 1 : ""}</span>${esc(c)}</button>`;
        })
        .join("")}</div>
      <div class="row"><button class="btn primary big" id="pp-lock" ${done ? "" : "disabled"}>${done ? "Lock it in" : `${list.length} of ${items.length} placed`}</button></div>
      ${list.length ? `<p class="small"><button class="link" id="pp-clear">Start over</button></p>` : ""}
    </div>`;
    for (const b of el.querySelectorAll(".pp-choice")) {
      b.onclick = () => {
        const cur = ordered?.qid === q.qid ? [...ordered.list] : [];
        const i = cur.indexOf(b.dataset.item);
        if (i >= 0) cur.splice(i, 1);
        else cur.push(b.dataset.item);
        ordered = { qid: q.qid, list: cur };
        render();
      };
    }
    document.getElementById("pp-clear")?.addEventListener("click", () => {
      ordered = { qid: q.qid, list: [] };
      render();
    });
    document.getElementById("pp-lock").onclick = () => done && sendAnswer(list.join(ORDER_SEP));
  } else if (key.startsWith("text")) {
    const hints = q.hints || [];
    const taken = hintsTaken[q.qid] || [];
    const draft = el.querySelector("#pp-text")?.value || "";
    el.innerHTML = `<form class="pp-form" id="pp-ans" autocomplete="off">
      <label for="pp-text">Your answer <span class="pp-worth">worth <b id="pp-worth"></b> · <span id="pp-left"></span>s</span></label>
      <input id="pp-text" maxlength="80" autocorrect="off" spellcheck="false" enterkeyhint="send" placeholder="Type your answer" value="${esc(draft)}">
      <button class="btn primary big" type="submit">Lock it in</button>
      ${
        hints.length
          ? `<div class="pp-hints">${hints
              .map((h, i) =>
                taken.includes(i)
                  ? `<p class="pp-hint"><b>${esc(h.label)}:</b> ${esc(h.text)}</p>`
                  : `<button type="button" class="btn small ghost pp-hint-btn" data-hint="${i}">💡 ${esc(h.label)} · −${pts(HINT_COST)} off the max</button>`
              )
              .join("")}<p class="small">Each hint you open lowers the most you can earn here by ${pts(HINT_COST)}${taken.length ? ` (now ${pts(MAX_POINTS - taken.length * HINT_COST)})` : ""}.</p></div>`
          : ""
      }
      <p class="small">${q.type === "rare" ? `Pick something nobody else will: ${pts(1000)} if you're the only one with it, less the more people match you.` : "Spelling doesn't have to be perfect. Last names are fine for people."}</p>
    </form>`;
    document.getElementById("pp-ans").onsubmit = (e) => {
      e.preventDefault();
      const text = document.getElementById("pp-text").value.trim();
      if (!text) return;
      document.getElementById("pp-text").blur();
      sendAnswer(text);
    };
    for (const b of el.querySelectorAll(".pp-hint-btn"))
      b.addEventListener("click", () => {
        const list = hintsTaken[q.qid] || [];
        if (!list.includes(Number(b.dataset.hint))) hintsTaken[q.qid] = [...list, Number(b.dataset.hint)];
        render();
      });
  } else if (key.startsWith("reading")) {
    el.innerHTML = `<div class="pp-locked">📖 Listen up<span class="small">The host is reading the reviews. The clock starts when they're done.</span></div>`;
  } else if (key.startsWith("locked") || key.startsWith("sending")) {
    const text = pending?.text || me.last?.[q.qid] || "";
    const shown = q.type === "order" || q.type === "bluff" ? `<ol class="pp-order-answer">${text.split(ORDER_SEP).map((x) => `<li>${esc(x)}</li>`).join("")}</ol>` : `<strong>${esc(text)}</strong>`;
    el.innerHTML = `<div class="pp-locked">${key.startsWith("sending") ? "Sending…" : "🔒 Locked in"}${text ? shown : ""}<span class="small">You'll find out when the answer is revealed on the TV.</span></div>`;
  } else if (key.startsWith("closed")) {
    el.innerHTML = `<div class="pp-locked">⏱ Time's up<span class="small">Eyes on the TV for the answer.</span></div>`;
  } else {
    el.innerHTML = "";
  }
  updateWorth();
}

function updateWorth() {
  const w = document.getElementById("pp-worth");
  if (w) w.textContent = pts(worthNow());
  const l = document.getElementById("pp-left");
  if (l) l.textContent = secondsLeft();
  if (view?.q?.open && secondsLeft() === 0 && /^(choices|options|order|text|bluff:|list)/.test(formKey)) {
    formKey = "";
    document.getElementById("pp-form").innerHTML = `<div class="pp-locked">⏱ Time's up<span class="small">Eyes on the TV for the answer.</span></div>`;
  }
}
setInterval(updateWorth, 250);

const ord = (n) => n + (n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] || "th");

// Where you stand after a reveal: "You're 4th of 18 · 120 behind Hope".
function rankLine(mine) {
  if (view.q?.practice) return `<p class="pp-rank">Practice question: nothing counts yet.</p>`;
  if (view.q?.tiebreak) return `<p class="pp-rank">Tiebreaker: this only splits players who are tied.</p>`;
  const rows = view.teams || [];
  const myRow = view.solo ? mine?.t : me.team;
  const i = rows.findIndex((t) => t[0] === myRow);
  if (i < 0 || rows.length < 2) return "";
  const [, p, r] = rows[i];
  let gap = "";
  if (r === 1) {
    const below = rows.slice(i + 1).find((t) => t[1] < p);
    gap = below ? ` · ${pts(p - below[1])} ahead of ${esc(below[0])}` : " · tied for the lead";
  } else {
    const ahead = [...rows.slice(0, i)].reverse().find((t) => t[1] > p);
    if (ahead) gap = ` · ${pts(ahead[1] - p)} behind ${esc(ahead[0])}`;
  }
  return `<p class="pp-rank">${view.solo ? "You're" : `${esc(me.team)} is`} <b>${ord(r)}</b> of ${rows.length}${gap}</p>`;
}

function lbHtml(mine) {
  if (!view?.teams?.length) return "";
  const myRow = view.solo ? mine?.t : me.team;
  const LIMIT = 8;
  const rows = view.teams.slice(0, LIMIT);
  const mineRow = view.teams.find(([n]) => n === myRow);
  if (mineRow && !rows.includes(mineRow)) rows.push(mineRow);
  const hidden = view.teams.length - LIMIT;
  return `<div class="pp-lb"><h3>${view.solo ? "Leaderboard" : "Teams"}</h3><ol class="lb">${rows
    .map(([n, p, r], i) => `<li class="${n === myRow ? "me" : ""} ${i === LIMIT ? "gap" : ""}"><span class="lb-rank">${r}</span><span class="lb-name">${esc(n)}</span><b>${pts(p)}</b></li>`)
    .join("")}</ol>${hidden > 0 && !(mineRow && !view.teams.slice(0, LIMIT).includes(mineRow)) ? `<p class="small">…and ${hidden} more</p>` : hidden > 1 ? `<p class="small">…and ${hidden - 1} more</p>` : ""}${
    view.top?.length && !view.solo
      ? `<h3>MVP race</h3><ol class="lb">${view.top
          .map(([n, p, r, t]) => `<li class="${n === me.name && t === me.team ? "me" : ""}"><span class="lb-rank">${r}</span><span class="lb-name">${esc(n)} <em>${esc(t)}</em></span><b>${pts(p)}</b></li>`)
          .join("")}${mine && !view.top.some(([n, , , t]) => n === me.name && t === me.team) ? `<li class="me gap"><span class="lb-rank">${mine.r}</span><span class="lb-name">${esc(me.name)}</span><b>${pts(mine.p)}</b></li>` : ""}</ol>`
      : ""
  }</div>`;
}

function renderTeamPick() {
  formKey = "";
  const teams = view?.teamList || [];
  app.innerHTML = `<main class="pp pp-join">
    <div class="pp-logo"><span class="logo-kicker">Letterboxd Movie Club</span><span class="logo-title">Awards Trivia</span></div>
    <section class="card">
      <h2>Hi ${esc(me.name)}! Pick your team</h2>
      ${
        teams.length
          ? `<div class="pp-choices">${teams.map((t, i) => `<button class="pp-choice" data-team="${esc(t)}"><span>${i + 1}</span>${esc(t)}</button>`).join("")}</div>`
          : `<div class="pp-wait"><div class="pp-spinner"></div><p>${status === "live" ? "Waiting for the host…" : "Connecting to the game…"}</p></div>`
      }
      <p class="small"><button class="link" id="pp-leave">Change name or room</button></p>
    </section>
  </main>`;
  for (const b of app.querySelectorAll("[data-team]")) {
    b.onclick = () => {
      me.team = b.dataset.team;
      store();
      sendJoin(true);
      app.innerHTML = "";
      render();
    };
  }
  document.getElementById("pp-leave").onclick = () => {
    me.joined = false;
    store();
    relay?.close();
    relay = null;
    render();
  };
}

function renderJoin() {
  formKey = "";
  app.innerHTML = `<main class="pp pp-join">
    <div class="pp-logo"><span class="logo-kicker">Letterboxd Movie Club</span><span class="logo-title">Awards Trivia</span></div>
    <section class="card">
      <h2>Join the game</h2>
      <p class="small">Answer every question on your phone. The faster you lock in a right answer, the more points you get: ${pts(MAX_POINTS)} if you're quick, down to ${pts(MIN_POINTS)} as the clock runs out.</p>
      <form id="pp-join" class="pp-join-form" autocomplete="off">
        <label>Room code<input id="pp-code" maxlength="5" autocapitalize="characters" autocorrect="off" spellcheck="false" placeholder="5 letters" value="${esc(me.code)}"></label>
        <label>Your name<input id="pp-name" maxlength="20" autocorrect="off" placeholder="Name for the leaderboard" value="${esc(me.name)}"></label>
        ${joinError ? `<p class="error">${esc(joinError)}</p>` : ""}
        <button class="btn primary big" type="submit">Join</button>
      </form>
    </section>
  </main>`;
  document.getElementById("pp-join").onsubmit = (e) => {
    e.preventDefault();
    const code = cleanCode(document.getElementById("pp-code").value);
    const name = document.getElementById("pp-name").value.replace(/\s+/g, " ").trim().slice(0, 20);
    if (code.length !== 5 || !brokerFor(code)) {
      joinError = "That room code doesn't look right. It's the 5 letters on the TV.";
      return renderJoin();
    }
    if (!name) {
      joinError = "Add a name for the leaderboard.";
      return renderJoin();
    }
    joinError = "";
    if (code !== me.code) me.team = "";
    Object.assign(me, { code, name, joined: true });
    store();
    app.innerHTML = "";
    connect();
    render();
  };
  (me.code ? document.getElementById("pp-name") : document.getElementById("pp-code")).focus();
}

if (me.joined && me.code && me.name) connect();
render();

window.playState = () => ({ me, view, status, pending });
