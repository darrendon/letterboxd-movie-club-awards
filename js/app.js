// Letterboxd Movie Club Awards: trivia night.
//
// Host screen (index.html): every control, and the answer to each question before the reveal.
// Board (index.html?view=board): just what the room should see, for the TV. The two talk over
// a BroadcastChannel, so open both in the same browser on the same computer.
// Phones join with a room code (see audience.js and play.js).

import qrcode from "./vendor/qrcode.mjs";
import { playSound, playCue, stopSound, toggleMute, isMuted } from "./sounds.js?v=__V__";
import {
  aud,
  loadAudience,
  setOnChange,
  startAudience,
  stopAudience,
  newRoom,
  resetScores,
  removePlayer,
  setTeams,
  isSolo,
  SUGGESTED_TEAMS,
  setDoubleLookup,
  setPracticeLookup,
  setTiebreakLookup,
  unreveal,
  syncQuestion,
  syncScreen,
  joinUrl,
  shortUrl,
  standings,
  teamStandings,
  teamPointsOn,
  questionStats,
  choiceCounts,
  playerCount,
  activeCount,
  unteamed,
  openedAt,
  qType,
  shownOrder,
  answerText,
  answerGroups,
  flipAnswers,
  bluffOptions,
  setManual,
  setQuestionLookup,
  syncBallot,
  ballotResults,
  ballotCount,
  resetBallot,
  rarePoints,
  FOOL_POINTS,
  HINT_COST,
  ORDER_SEP,
  DEFAULT_TIME,
  MAX_POINTS,
  MIN_POINTS,
} from "./audience.js?v=__V__";

const STORE_KEY = "mcawards.game.v1";
const IS_BOARD = new URLSearchParams(location.search).get("view") === "board";
const channel = "BroadcastChannel" in window ? new BroadcastChannel("mcawards") : null;
const send = (msg) => channel?.postMessage(msg);

const esc = (v) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const pts = (n) => Number(n || 0).toLocaleString("en-US");
const app = document.getElementById("app");

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let game = null; // the loaded game file
let state = null; // { screen, r, q, open, revealed, timeUp, lb }
let clockTimer = null;

// Screens: start | lobby | round | question | standings | final
function fresh() {
  return { screen: "lobby", r: 0, q: 0, open: false, revealed: false, timeUp: false, lb: false, phase: null, ballotOpen: false, b: 0 };
}

const ballot = () => (game?.ballot?.categories?.length ? game.ballot.categories : null);

function save() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify({ gameId: game?.id || null, game, state }));
  } catch {
    /* storage unavailable */
  }
}

function restore() {
  try {
    const s = JSON.parse(localStorage.getItem(STORE_KEY) || "null");
    if (s?.game && s?.state) {
      game = s.game;
      state = s.state;
      return true;
    }
  } catch {
    /* fresh start */
  }
  return false;
}

const qid = (r = state.r, q = state.q) => `r${r}q${q}`;
const round = () => game.rounds[state.r];
const question = () => round().questions[state.q];
const roundTime = (r = round()) => Number(r.time) || Number(game.time) || DEFAULT_TIME;
// Special rounds: the warm-up (practice, never counts) and sudden death (tiebreak, only splits ties). Neither is numbered.
const special = (r) => (r.practice ? "Warm-up" : r.tiebreak ? "Sudden death" : null);
const totalQuestions = () => game.rounds.reduce((n, r) => n + (special(r) ? 0 : r.questions.length), 0);
const questionNo = () => game.rounds.slice(0, state.r).reduce((n, r) => n + (special(r) ? 0 : r.questions.length), 0) + state.q + 1;
const realRounds = () => game.rounds.filter((r) => !special(r)).length;
const roundNoOf = (i) => game.rounds.slice(0, i + 1).filter((r) => !special(r)).length;
const roundShort = (i = state.r) => special(game.rounds[i]) || `Round ${roundNoOf(i)}`;
const roundLabel = (i = state.r) => (game.rounds[i].practice ? "Warm-up · practice, no points" : game.rounds[i].tiebreak ? "Sudden death · tiebreaker" : `Round ${roundNoOf(i)} of ${realRounds()}`);
const roundHead = (i = state.r) => (special(game.rounds[i]) ? esc(game.rounds[i].title) : `${roundShort(i)}: ${esc(game.rounds[i].title)}`);
const questionLabel = () => (round().practice ? "Practice question" : round().tiebreak ? "Tiebreaker" : `Question ${questionNo()} of ${totalQuestions()}`);
// Is first place shared right now? (decides whether sudden death is played)
const tiedAtTop = () => teamStandings().filter((t) => t.rank === 1).length > 1;

setQuestionLookup((id) => {
  if (!game || !id) return null;
  const m = /^r(\d+)q(\d+)$/.exec(id);
  return m ? game.rounds[+m[1]]?.questions[+m[2]] || null : null;
});

setTiebreakLookup((id) => {
  if (!game || !id) return false;
  const m = /^r(\d+)q(\d+)$/.exec(id);
  return !!(m && game.rounds[+m[1]]?.tiebreak);
});

setPracticeLookup((id) => {
  if (!game || !id) return false;
  const m = /^r(\d+)q(\d+)$/.exec(id);
  return !!(m && game.rounds[+m[1]]?.practice);
});

setDoubleLookup((id) => {
  if (!game || !id) return false;
  const m = /^r(\d+)q(\d+)$/.exec(id);
  return !!(m && game.rounds[+m[1]]?.double);
});

// ---------------------------------------------------------------------------
// Loading a game
// ---------------------------------------------------------------------------

async function loadGame(id) {
  const res = await fetch(`games/${id}.json`);
  if (!res.ok) throw new Error(`Couldn't load games/${id}.json`);
  const g = await res.json();
  g.id = id;
  // A round marked "skip": true is left out (for rounds that still need images or answers).
  g.rounds = (g.rounds || []).filter((r) => !r.skip);
  return g;
}

async function startGame(id) {
  try {
    game = await loadGame(id);
  } catch (e) {
    alert(e.message);
    return;
  }
  state = fresh();
  save();
  render();
}

// ---------------------------------------------------------------------------
// Moving through the game
// ---------------------------------------------------------------------------

function advance() {
  if (!state || state.screen === "start") return;
  if (state.lb) {
    state.lb = false;
    return render();
  }
  switch (state.screen) {
    case "lobby":
      state.ballotOpen = false;
      state.screen = "round";
      playSoundEverywhere("round");
      break;
    case "ballot":
      if (state.b + 1 < ballot().length) state.b += 1;
      else {
        state.screen = "round";
        playSoundEverywhere("round");
      }
      break;
    case "round":
      state.screen = "question";
      openQuestion();
      break;
    case "question":
      if (!state.revealed && state.phase === "read") {
        // The host has finished reading: start the clock.
        state.phase = null;
        state.open = true;
        state.timeUp = false;
        playSoundEverywhere("question");
      } else if (!state.revealed && qType(question()) === "bluff" && state.phase === "write") {
        // Everyone has written a bluff; now everyone picks.
        state.phase = "pick";
        state.open = true;
        state.timeUp = false;
        playSoundEverywhere("question");
      } else if (!state.revealed) {
        // Safety net: with people still answering and time on the clock, ask for a second press.
        const pending = state.open && !state.timeUp ? Math.max(0, activeCount() - questionStats(qid()).answered) : 0;
        if (pending > 0 && !(state.armed && Date.now() - state.armed < 6000)) {
          state.armed = Date.now();
          save();
          render();
          return;
        }
        state.armed = null;
        state.open = false;
        state.revealed = true;
        playSoundEverywhere("reveal");
      } else if (state.q + 1 < round().questions.length) {
        state.q += 1;
        openQuestion();
      } else if (round().practice && state.r + 1 < game.rounds.length) {
        // The warm-up has no standings: straight on to round 1.
        state.r += 1;
        state.q = 0;
        state.screen = "round";
        playSoundEverywhere("round");
      } else {
        state.screen = "standings";
        playSoundEverywhere("standings");
      }
      break;
    case "standings":
      // Sudden death is only played when first place is shared.
      if (state.r + 1 < game.rounds.length && game.rounds[state.r + 1].tiebreak && !tiedAtTop()) {
        state.screen = "final";
        playSoundEverywhere("winner");
      } else if (state.r + 1 < game.rounds.length) {
        state.r += 1;
        state.q = 0;
        state.screen = "round";
        playSoundEverywhere("round");
      } else {
        state.screen = "final";
        playSoundEverywhere("winner");
      }
      break;
    case "final":
      break;
  }
  save();
  render();
}

function openQuestion() {
  const q = question();
  const t = qType(q);
  state.revealed = false;
  state.timeUp = false;
  state.armed = null;
  state.phase = t === "bluff" ? "write" : null;
  state.open = t !== "manual"; // the tournament is scored by hand, nothing to open
  // Read-aloud questions: show everything, but the clock waits for the host.
  if (q.manualStart ?? round().manualStart) {
    state.phase = "read";
    state.open = false;
  }
  playSoundEverywhere("question");
}

// Ballot: open it from the lobby, show the results category by category.
function toggleBallot() {
  if (!ballot() || state.screen !== "lobby") return;
  state.ballotOpen = !state.ballotOpen;
  save();
  render();
}
function showBallotResults() {
  if (!ballot() || state.screen !== "lobby") return;
  state.ballotOpen = false;
  state.screen = "ballot";
  state.b = 0;
  playSoundEverywhere("standings");
  save();
  render();
}

function back() {
  if (!state) return;
  if (state.screen === "question" && !state.revealed) {
    // Un-open the question: back to the round card (or previous reveal).
    if (state.q === 0) state.screen = "round";
    else {
      state.q -= 1;
      state.revealed = true;
    }
    state.open = false;
  } else if (state.screen === "standings") {
    state.screen = "question";
    state.q = round().questions.length - 1;
    state.revealed = true;
    state.open = false;
  } else if (state.screen === "round" && state.r > 0) {
    state.r -= 1;
    if (round().practice) {
      state.screen = "question";
      state.q = round().questions.length - 1;
      state.revealed = true;
      state.open = false;
    } else state.screen = "standings";
  } else if (state.screen === "ballot") {
    if (state.b > 0) state.b -= 1;
    else state.screen = "lobby";
  } else if (state.screen === "final") {
    state.screen = "standings";
  }
  save();
  render();
}

// U: un-reveal the current question (pressed Space too soon). The clock carries on from when it opened.
function undoReveal() {
  if (!state) return;
  if (state.screen === "standings") back();
  if (state.screen !== "question" || !state.revealed) return;
  unreveal(qid());
  state.revealed = false;
  state.open = true;
  state.timeUp = false;
  state.armed = null;
  save();
  render();
}

function closeAnswers() {
  if (state.screen === "question" && state.open) {
    state.open = false;
    state.timeUp = true;
    playSoundEverywhere("timesup");
    save();
    render();
  }
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function render() {
  if (IS_BOARD) return renderBoard();
  clearInterval(clockTimer);
  if (!game || !state) {
    syncQuestion(null);
    syncScreen({ screen: "start" });
    syncBallot(null);
    renderStart();
  } else {
    const onQ = state.screen === "question";
    syncQuestion(
      onQ
        ? { qid: qid(), open: state.open, revealed: state.revealed, q: question(), time: roundTime(), double: !!round().double, round: round().title, phase: state.phase }
        : null
    );
    syncScreen({ screen: state.screen, roundTitle: round()?.title || "", roundNo: state.r + 1, roundCount: game.rounds.length, roundLabel: round() ? roundShort() : "", title: game.title });
    syncBallot(ballot() ? { open: !!state.ballotOpen, categories: ballot() } : null);
    const fn = { lobby: renderLobby, ballot: renderBallot, round: renderRound, question: renderQuestion, standings: renderStandings, final: renderFinal }[state.screen];
    fn();
    if (onQ && state.open) clockTimer = setInterval(tickClock, 200);
  }
  broadcast();
}

function tickClock() {
  const t0 = openedAt(qid(), state.phase);
  if (!t0) return;
  const left = Math.max(0, roundTime() * 1000 - (Date.now() - t0));
  for (const el of document.querySelectorAll(".clock-fill")) el.style.width = `${(left / (roundTime() * 1000)) * 100}%`;
  for (const el of document.querySelectorAll(".clock-num")) el.textContent = Math.ceil(left / 1000);
  const c = document.getElementById("live-count");
  if (c) c.textContent = liveLine();
  if (!boardOpen) countdownTick(left);
  if (left <= 0 && state.open) closeAnswers();
}

// A tick on each of the last ten seconds, from whichever screen is playing the sound.
let lastTickSec = -1;
function countdownTick(leftMs) {
  const sec = Math.ceil(leftMs / 1000);
  if (sec !== lastTickSec) {
    lastTickSec = sec;
    if (sec > 0 && sec <= 10) playCue("tick");
  }
}

function liveLine() {
  const q = question();
  const t = qType(q);
  const book = aud.books[qid()] || {};
  const n = playerCount();
  if (t === "bluff" && state.phase === "write") return `${Object.values(book).filter((g) => g.bluff).length} of ${n} bluffs in`;
  if (t === "bluff") return `${Object.values(book).filter((g) => g.picks).length} of ${n} picked`;
  if (t === "list") return `${Object.values(book).reduce((a, g) => a + (g.hits?.length || 0), 0)} titles named by ${Object.keys(book).length} players`;
  return `${questionStats(qid()).answered} of ${n} locked in`;
}

function topbar(extra = "") {
  const status = aud.on
    ? `<span class="aud-dot ${aud.status}"></span> Room <b>${esc(aud.code || "…")}</b> · ${activeCount()}/${playerCount()} phones${unteamed() ? ` · <span class="warn">${unteamed()} picking a team</span>` : ""}`
    : `<span class="aud-dot off"></span> Play-along off`;
  return `<header class="topbar">
    <div class="topbar-left">${status}</div>
    <div class="topbar-right">${extra}
      <button class="btn small ghost" id="btn-board" title="Open the TV board (B)">${boardOpen ? "📺 Board on" : "📺 Open board"}</button>
      <button class="btn small ghost" id="btn-lb" title="Leaderboard (0)">🏆</button>
      <button class="btn small ghost" id="btn-mute" title="Mute (M)">${isMuted() ? "🔇" : "🔊"}</button>
      <button class="btn small ghost" id="btn-home" title="Back to setup">⚙︎</button>
    </div>
  </header>`;
}

function wireTopbar() {
  document.getElementById("btn-board")?.addEventListener("click", openBoard);
  document.getElementById("btn-lb")?.addEventListener("click", () => {
    state.lb = !state.lb;
    render();
  });
  document.getElementById("btn-mute")?.addEventListener("click", () => {
    toggleMute();
    render();
  });
  document.getElementById("btn-home")?.addEventListener("click", () => {
    if (confirm("Back to setup? The game is saved; you can resume it from there.")) {
      const g = game;
      const s = state;
      game = null;
      state = null;
      stash = { game: g, state: s };
      render();
    }
  });
}

let stash = null;

function qrSvg(text) {
  const qr = qrcode(0, "M");
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  let d = "";
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c + 2} ${r + 2}h1v1h-1z`;
  return `<svg class="qr" viewBox="0 0 ${n + 4} ${n + 4}" shape-rendering="crispEdges" aria-label="QR code"><rect width="${n + 4}" height="${n + 4}" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
}

const joinBlock = (big = false) =>
  aud.on && aud.code && aud.status !== "connecting"
    ? `<div class="join ${big ? "big" : ""}">${qrSvg(joinUrl())}<div class="join-text"><div class="join-url">${esc(shortUrl())}</div><div class="join-code">${esc(aud.code)}</div></div></div>`
    : "";

// --- Start / setup ---------------------------------------------------------

async function renderStart() {
  let list = [];
  try {
    list = await (await fetch("games/index.json")).json();
  } catch {
    list = [];
  }
  const saved = stash || (() => {
    try {
      const s = JSON.parse(localStorage.getItem(STORE_KEY) || "null");
      return s?.game && s?.state ? s : null;
    } catch {
      return null;
    }
  })();
  app.innerHTML = `<main class="screen start">
    <div class="marquee">
      <div class="marquee-kicker">Letterboxd Movie Club</div>
      <h1 class="marquee-title">Awards <em>Trivia</em></h1>
    </div>
    <div class="start-grid">
      <section class="card">
        <h2>1. Play-along</h2>
        <p class="small">Everyone joins on their phone with a room code and plays for themselves. A right answer is worth ${pts(MAX_POINTS)} points any time before the clock runs out; there's no bonus for speed.</p>
        ${
          aud.on
            ? `<div class="aud-status"><span class="aud-dot ${aud.status}"></span> ${aud.status === "live" ? "Live" : aud.status === "error" ? esc(aud.error) : "Connecting…"}</div>
               ${joinBlock()}
               <p class="small">${playerCount()} joined${unteamed() ? `, ${unteamed()} still picking a team` : ""}.</p>
               <div class="row"><button class="btn small ghost" id="aud-new">New room code</button><button class="btn small ghost" id="aud-reset">Reset scores</button><button class="btn small ghost" id="aud-off">Turn off</button></div>`
            : `<button class="btn primary" id="aud-on">Turn on play-along</button>`
        }
        <p class="small"><b>${isSolo() ? "Solo play: everyone for themselves." : `Team play: ${aud.teams.length} teams.`}</b></p>
        <details class="teams-opt" ${isSolo() ? "" : "open"}>
          <summary>Play in teams instead (optional)</summary>
          <p class="small">One team name per line; players pick one when they join, and a team scores the average of its players. Clear the box and save to go back to solo play.</p>
          <textarea id="teams" rows="4" placeholder="e.g.&#10;${esc(SUGGESTED_TEAMS.join("\n"))}">${esc(aud.teams.join("\n"))}</textarea>
          <button class="btn small" id="teams-save">${isSolo() ? "Save" : "Save teams"}</button>
        </details>
        ${playersHtml()}
      </section>
      <section class="card">
        <h2>2. Pick a game</h2>
        ${saved ? `<button class="btn primary" id="resume">▶ Resume “${esc(saved.game.title)}”</button><p class="small">Round ${saved.state.r + 1}, question ${saved.state.q + 1}.</p>` : ""}
        <ul class="games">${list
          .map((g) => `<li><button class="btn wide" data-game="${esc(g.id)}"><b>${esc(g.title)}</b><span>${esc(g.description || "")}</span></button></li>`)
          .join("")}</ul>
        <h3>Host shortcuts</h3>
        <ul class="small keys">
          <li><b>Space / Enter</b> next (open question → reveal → next)</li>
          <li><b>Backspace</b> go back a step</li>
          <li><b>X</b> close answers early</li>
          <li><b>0</b> leaderboard · <b>M</b> mute · <b>B</b> open board</li>
        </ul>
        <p class="small">Open the <b>board</b> on the TV: it only ever shows what the room should see. Keep this host screen on your laptop.</p>
      </section>
    </div>
  </main>`;
  document.getElementById("aud-on")?.addEventListener("click", startAudience);
  document.getElementById("aud-off")?.addEventListener("click", stopAudience);
  document.getElementById("aud-new")?.addEventListener("click", () => confirm("New room code? Everyone will have to join again.") && newRoom());
  document.getElementById("aud-reset")?.addEventListener("click", () => confirm("Reset all scores?") && resetScores());
  document.getElementById("teams-save").addEventListener("click", () => setTeams(document.getElementById("teams").value.split("\n")));
  document.getElementById("resume")?.addEventListener("click", () => {
    game = saved.game;
    state = saved.state;
    stash = null;
    save();
    render();
  });
  for (const b of app.querySelectorAll("[data-game]")) b.addEventListener("click", () => startGame(b.dataset.game));
  for (const b of app.querySelectorAll("[data-kick]")) b.addEventListener("click", () => removePlayer(b.dataset.kick));
}

function playersHtml() {
  const rows = standings();
  if (!rows.length) return "";
  return `<details class="players" open><summary>${rows.length} joined</summary><ul>${rows
    .map((p) => `<li><span>${esc(p.name)}</span><em>${esc(p.team || "no team yet")}</em><button class="x" data-kick="${esc(p.id)}" title="Remove">×</button></li>`)
    .join("")}</ul></details>`;
}

// --- Lobby ------------------------------------------------------------------

function lobbyPeople(teams, players, solo) {
  if (solo)
    return `<div class="player-cloud"><h3>${players.length ? `${players.length} playing` : "Waiting for players…"}</h3><div class="chips">${players
      .map((p) => `<span class="chip">${esc(p.team || p.name)}</span>`)
      .join("")}</div></div>`;
  return `<div class="teams-grid">${teams
    .map((t) => `<div class="team-card"><h3>${esc(t.team)}</h3><ul>${players.filter((p) => p.team === t.team).map((p) => `<li>${esc(p.name)}</li>`).join("")}</ul></div>`)
    .join("")}</div>`;
}

function renderLobby() {
  const teams = teamStandings();
  app.innerHTML = `${topbar()}<main class="screen lobby">
    <div class="marquee">
      <div class="marquee-kicker">${esc(game.subtitle || "Trivia night")}</div>
      <h1 class="marquee-title">${esc(game.title)}</h1>
    </div>
    <div class="lobby-grid">
      ${joinBlock(true)}
      ${lobbyPeople(teams, Object.values(aud.players), isSolo())}
    </div>
    ${
      ballot()
        ? `<div class="ballot-bar">${
            state.ballotOpen
              ? `<span class="live">🗳 Ballot open · ${ballotCount()} of ${playerCount()} voted</span><button class="btn small" id="ballot-toggle">Close ballot</button>`
              : `<span>🗳 Oscars ballot: ${ballotCount()} voted</span><button class="btn small" id="ballot-toggle">Open ballot (V)</button>`
          }<button class="btn small primary" id="ballot-results" ${ballotCount() ? "" : "disabled"}>Show results (R)</button><button class="btn small ghost" id="ballot-reset">Clear votes</button></div>`
        : ""
    }
    <p class="host-hint">${game.rounds.length} rounds · ${totalQuestions()} questions · press <b>Space</b> to start</p>
  </main>${lbOverlay()}`;
  wireTopbar();
  document.getElementById("ballot-toggle")?.addEventListener("click", toggleBallot);
  document.getElementById("ballot-results")?.addEventListener("click", showBallotResults);
  document.getElementById("ballot-reset")?.addEventListener("click", () => confirm("Clear every ballot?") && resetBallot());
}

function ballotResultsHtml(res, i, { withVotes = true } = {}) {
  const r = res[i];
  const max = Math.max(1, ...Object.values(r.counts));
  const winners = Object.entries(r.counts).filter(([, n]) => n === max && n > 0).map(([n]) => n);
  return `<div class="round-no">Oscars ballot · ${i + 1} of ${res.length}</div>
    <h1 class="round-title ballot-title">${esc(r.title)}</h1>
    <div class="standings ballot-results">${Object.entries(r.counts)
      .sort((a, b) => b[1] - a[1])
      .map(([n, c]) => `<div class="standing ${winners.includes(n) ? "rank-1" : ""}"><span class="rank">${winners.includes(n) ? "🏆" : ""}</span><span class="s-name">${esc(n)}</span><span class="s-bar"><span style="width:${(c / max) * 100}%"></span></span><span class="s-pts">${withVotes ? `${c} vote${c === 1 ? "" : "s"}` : ""}</span></div>`)
      .join("")}</div>
    <p class="ballot-foot">${winners.length > 1 ? "It's a tie!" : winners.length ? `And the award goes to… <b>${esc(winners[0])}</b>` : "No votes"} · ${r.total} ballots</p>`;
}

function renderBallot() {
  const res = ballotResults(ballot());
  app.innerHTML = `${topbar()}<main class="screen standings-screen">${ballotResultsHtml(res, state.b)}
    <p class="host-hint">${state.b + 1 < res.length ? "Space for the next category" : "Space to start round 1"}</p>
  </main>${lbOverlay()}`;
  wireTopbar();
}

// --- Round card ---------------------------------------------------------------

function renderRound() {
  const r = round();
  app.innerHTML = `${topbar()}<main class="screen roundcard">
    <div class="dots"><i></i><i></i><i></i></div>
    <div class="round-no">${roundLabel()}${r.double ? " · <span class='double'>Double points</span>" : ""}</div>
    <h1 class="round-title">${esc(r.title)}</h1>
    <p class="round-blurb">${esc(r.blurb || "")}</p>
    <p class="round-meta">${r.questions.length} question${r.questions.length === 1 ? "" : "s"} · ${roundTime(r)} seconds each</p>
    <p class="host-hint">Space to open the first question</p>
  </main>${lbOverlay()}`;
  wireTopbar();
}

// --- Question -----------------------------------------------------------------

// Letterboxd-style green stars: 5 → ★★★★★, 0.5 → ½, 3.5 → ★★★½
function starsHtml(n) {
  const full = Math.floor(n);
  return "★".repeat(full) + (n % 1 ? "½" : "");
}

function questionBody(q, { showAnswer, counts, items, groups, options, phase, stats, manualScores, teams }) {
  const letters = "ABCDEFGHIJ";
  const type = qType(q);
  const extras = `
    ${q.image ? `<img class="qimg" src="${esc(showAnswer && q.reveal ? q.reveal : q.image)}" alt="">` : ""}
    ${q.rank ? `<p class="rank-line">#${q.rank} in the Letterboxd Top 500</p>` : ""}
    ${q.quote ? `<blockquote class="quote">“${esc(q.quote)}”</blockquote>` : ""}
    ${q.quotes ? `<div class="reviews">${q.quotes.map((r) => `<blockquote class="quote review"><span class="stars">${starsHtml(r.stars)}</span>${esc(r.text).replace(/\n/g, "<br>")}</blockquote>`).join("")}</div>` : ""}
    ${q.top4 ? `<ol class="top4">${q.top4.map((t) => `<li>${esc(t)}</li>`).join("")}</ol>` : ""}
    ${q.hint ? `<p class="hint">${esc(q.hint)}</p>` : ""}`;
  if (type === "order") {
    const list = showAnswer ? q.items : items;
    return `${extras}
      ${q.ends ? `<div class="order-ends"><span>${esc(q.ends[0])}</span><span>${esc(q.ends[1])}</span></div>` : ""}
      <div class="order-list">${list
        .map((x, i) => `<div class="order-item ${showAnswer ? "right" : ""}"><span class="letter">${showAnswer ? i + 1 : letters[i] || i + 1}</span><span>${esc(x)}</span>${showAnswer && q.meta?.[x] ? `<span class="meta">${esc(q.meta[x])}</span>` : ""}</div>`)
        .join("")}</div>`;
  }
  if (type === "text" || (type === "choice" && q.menu)) {
    return `${extras}
      ${showAnswer ? `<div class="text-answer">${esc(q.answer)}</div>` : `<div class="text-blank">${q.menu ? "Pick a name from the list on your phone" : "Type your answer on your phone"}</div>`}
      ${showAnswer && groups?.length ? `<div class="guesses">${groups.slice(0, 12).map((g) => `<span class="guess ${g.ok ? "ok" : ""}">${esc(g.text)}<b>×${g.count}</b></span>`).join("")}</div>` : ""}`;
  }
  if (type === "rare") {
    return `${extras}
      ${
        showAnswer
          ? `<div class="guesses big">${(groups || [])
              .map((g) => `<span class="guess ${g.ok ? "ok" : "bad"}">${esc(g.text)}<b>×${g.count}</b>${g.ok ? `<em>+${pts(g.pts)}</em>` : ""}</span>`)
              .join("")}</div>`
          : `<div class="text-blank">Type an answer nobody else will think of. ${pts(1000)} points if you're the only one, ${pts(rarePoints(2))} if two of you, ${pts(rarePoints(3))} if three…</div>`
      }`;
  }
  if (type === "list") {
    const named = {};
    if (stats?.named) Object.assign(named, stats.named);
    return `${extras}
      ${
        showAnswer
          ? `<div class="guesses big">${(q.items || [])
              .map((t) => `<span class="guess ${named[t] ? "ok" : ""}">${esc(t)}${named[t] ? `<b>×${named[t]}</b>` : ""}</span>`)
              .join("")}</div>`
          : `<div class="text-blank">Type as many as you can. Every one you get is worth ${pts(Number(q.each) || 100)} points.</div>`
      }`;
  }
  if (type === "bluff") {
    if (phase === "write" && !showAnswer) return `${extras}<div class="text-blank">Everyone types one film they think is in this Top 4. Fool the room: ${pts(FOOL_POINTS)} points for every player who picks your fake.</div>`;
    const need = (q.items || []).length || q.need || 4;
    const opts = options || [];
    const many = opts.length > 8;
    const tag = (i) => (opts.length > 10 ? i + 1 : letters[i] || i + 1);
    // Optional poster images for the real films, shown on the reveal; a missing file just doesn't show.
    const posters =
      showAnswer && q.posters?.length
        ? `<div class="posters">${q.posters.map((src) => `<img src="${esc(src)}" alt="" onerror="this.remove()">`).join("")}</div>`
        : "";
    return `${extras}${posters}
      ${!showAnswer ? `<p class="hint">Pick the ${need} you think are real.</p>` : ""}
      <div class="choices bluff-grid ${many ? "many" : ""}">${opts
        .map((o, i) => {
          const right = showAnswer && o.real;
          return `<div class="choice ${right ? "right" : ""} ${showAnswer && !right ? "fake" : ""}">
            <span class="letter">${tag(i)}</span><span class="choice-text">${esc(o.text)}${showAnswer && !o.real && o.byNames?.length ? `<em class="by">bluff by ${esc(o.byNames.join(", "))}</em>` : ""}</span>
            ${showAnswer ? `<span class="count">${o.picks || 0}</span>` : ""}
          </div>`;
        })
        .join("")}</div>`;
  }
  if (type === "manual") {
    const places = q.places || [2000, 1500, 1000, 500];
    return `${extras}
      <div class="manual-places">${places.map((p, i) => `<span class="guess">${i + 1}${["st", "nd", "rd"][i] || "th"} place <b>+${pts(p)}</b></span>`).join("")}</div>
      ${
        showAnswer
          ? `<div class="team-results">${(teams || [])
              .map((t) => `<div class="team-result"><span class="team-name">${esc(t.team)}</span><b>+${pts(manualScores?.[t.team] || 0)}</b></div>`)
              .join("")}</div>`
          : `<div class="text-blank">Played on the big screen. The host enters the results.</div>`
      }`;
  }
  return `${extras}
    <div class="choices ${q.choices.length === 2 ? "two" : ""}">${q.choices
      .map((c, i) => {
        const right = showAnswer && c === q.answer;
        const n = counts ? counts[i] : null;
        const total = counts ? counts.reduce((a, b) => a + b, 0) || 1 : 1;
        return `<div class="choice ${right ? "right" : ""} ${showAnswer && !right ? "dim" : ""}">
          <span class="letter">${letters[i]}</span><span class="choice-text">${esc(c)}</span>
          ${n != null ? `<span class="bar" style="width:${(n / total) * 100}%"></span><span class="count">${n}</span>` : ""}
        </div>`;
      })
      .join("")}</div>`;
}

// Everything the board (and questionBody) needs about the current question's answers.
function questionExtras() {
  const q = question();
  const t = qType(q);
  const id = qid();
  const book = aud.books[id] || {};
  const out = {};
  if (t === "bluff") {
    out.options = bluffOptions(id, q).map((o) => ({
      text: o.text,
      real: o.real,
      byNames: o.by.map((pid) => aud.players[pid]?.name || "?"),
      picks: Object.values(book).filter((g) => g.picks?.includes(o.text)).length,
    }));
  }
  if (t === "list") {
    const named = {};
    for (const g of Object.values(book)) for (const h of g.hits || []) named[h] = (named[h] || 0) + 1;
    out.stats = { named };
  }
  if (t === "manual") out.manualScores = aud.manual[id] || {};
  return out;
}

function clockHtml() {
  return `<div class="clock"><div class="clock-fill"></div><span class="clock-num">${roundTime()}</span></div>`;
}

function revealPanel() {
  const q = question();
  const st = questionStats(qid());
  return `<div class="reveal">
    ${q.note ? `<p class="note">${esc(q.note)}</p>` : ""}
    <div class="reveal-stats">
      <span>${st.right} of ${st.answered} got it${st.partial ? `, ${st.partial} partly` : ""}</span>
      ${st.fastest ? `<span>⚡ Fastest: <b>${esc(st.fastest.name)}</b>${st.fastest.team ? ` ${isSolo() ? "" : `(${esc(st.fastest.team)})`}` : ""} in ${st.fastest.secs}s, +${pts(st.fastest.pts)}</span>` : ""}
    </div>
    ${
      ["list", "bluff", "rare"].includes(qType(q)) && st.top?.length
        ? `<div class="guesses">${st.top.map((p) => `<span class="guess ok">${esc(p.name)}${p.hits ? ` · ${p.hits} named` : ""}${p.fooled ? ` · fooled ${p.fooled}` : ""}<b>+${pts(p.pts)}</b></span>`).join("")}</div>`
        : ""
    }
    ${
      ["text", "rare"].includes(qType(q)) && answerGroups(qid()).length
        ? `<div class="review-panel"><b>Only you can see this:</b> tap an answer to flip it between right and wrong. <div class="guesses">${answerGroups(qid())
            .map((g) => `<button class="guess ${g.ok ? "ok" : ""}" data-flip="${esc(g.key)}">${g.ok ? "✓" : "✗"} ${esc(g.text)}<b>×${g.count}</b></button>`)
            .join("")}</div></div>`
        : ""
    }
    <div class="team-results ${isSolo() ? "hidden" : ""}">${st.teams
      .map((t) => `<div class="team-result"><span class="team-name">${esc(t.team)}</span><span class="team-right">${t.right}/${t.size}</span><b>+${pts(t.pts)}</b></div>`)
      .join("")}</div>
  </div>`;
}

function renderQuestion() {
  const q = question();
  const r = round();
  const counts = state.revealed && qType(q) === "choice" && !q.menu ? choiceCounts(qid(), q.choices) : null;
  const items = qType(q) === "order" ? shownOrder(q, qid()) : null;
  const extras = questionExtras();
  const manualForm =
    qType(q) === "manual" && !state.revealed
      ? `<form class="manual-form" id="manual-form"><b>Enter where each team finished:</b>${aud.teams
          .map(
            (t) => `<label>${esc(t)}<select name="${esc(t)}"><option value="">—</option>${(q.places || [2000, 1500, 1000, 500])
              .map((p, i) => `<option value="${p}" ${aud.manual[qid()]?.[t] === p ? "selected" : ""}>${i + 1}${["st", "nd", "rd"][i] || "th"} (+${pts(p)})</option>`)
              .join("")}</select></label>`
          )
          .join("")}<button class="btn small primary" type="submit">Save</button></form>`
      : "";
  app.innerHTML = `${topbar(
    state.phase === "read"
      ? `<span class="live">📖 Reading… Space to start the clock</span>`
      : state.open
      ? `<span class="live" id="live-count">${liveLine()}</span><button class="btn small" id="btn-close">Close answers (X)</button>`
      : state.revealed
        ? ""
        : `<span class="live">Time's up</span>`
  )}<main class="screen qscreen ${state.revealed ? "revealed" : ""}">
    <div class="q-head"><span>${roundHead()}</span><span>${questionLabel()}${r.double ? " · <b class='double'>2×</b>" : ""}</span></div>
    ${state.open ? clockHtml() : ""}
    <h1 class="prompt">${esc(q.prompt)}</h1>
    ${questionBody(q, { showAnswer: state.revealed, counts, items, groups: answerGroups(qid()), phase: state.phase, teams: teamStandings(), ...extras })}
    ${manualForm}
    ${state.revealed ? revealPanel() : `<div class="host-only">Only you can see this: <b>${esc(answerText(q))}</b>${q.note ? ` <span class="small">· ${esc(q.note)}</span>` : ""}${q.hints?.length ? ` <span class="small">· hints: ${q.hints.map((h) => `${esc(h.label)} ${esc(h.text)}`).join(", ")}</span>` : ""}</div>`}
    <p class="host-hint">${
      state.phase === "read"
        ? "Read it aloud, then Space starts the clock"
        : state.open
        ? qType(q) === "bluff" && state.phase === "write"
          ? "Space when the bluffs are in (opens the picking)"
          : state.armed && Date.now() - state.armed < 6000
            ? `⚠ ${Math.max(0, activeCount() - questionStats(qid()).answered)} still answering · Space again to reveal anyway`
            : "Space to reveal (closes answers)"
        : state.revealed
          ? state.q + 1 < r.questions.length
            ? "Space for the next question"
            : "Space for round standings"
          : "Space to reveal"
    }</p>
  </main>${lbOverlay()}`;
  wireTopbar();
  document.getElementById("btn-close")?.addEventListener("click", closeAnswers);
  for (const b of app.querySelectorAll("[data-flip]")) b.addEventListener("click", () => flipAnswers(b.dataset.flip));
  document.getElementById("manual-form")?.addEventListener("submit", (e) => {
    e.preventDefault();
    const scores = {};
    for (const sel of e.target.querySelectorAll("select")) if (sel.value) scores[sel.name] = Number(sel.value);
    setManual(qid(), scores);
  });
  tickClock();
}

// --- Standings -----------------------------------------------------------------

function standingsHtml(title, { showRound = true, from = 0 } = {}) {
  const all = teamStandings();
  const rows = all.slice(from);
  const max = Math.max(1, ...all.map((t) => t.pts));
  const roundQids = round().questions.map((_, i) => qid(state.r, i));
  const shown = Math.min(rows.length, STANDINGS_SHOWN - from);
  return `${title ? `<h1 class="standings-title">${esc(title)}</h1>` : ""}
    <div class="standings ${denseClass(shown)}" style="${denseStyle(shown)}">${rows
      .slice(0, shown)
      .map((t) => {
        const thisRound = showRound ? roundQids.reduce((n, id) => n + (aud.revealed.includes(id) ? teamPointsOn(id, t.team).pts : 0), 0) : null;
        return `<div class="standing rank-${t.rank}">
          <span class="rank">${t.rank}</span>
          <span class="s-name">${esc(t.team)}${isSolo() ? "" : `<em>${t.size} player${t.size === 1 ? "" : "s"}</em>`}</span>
          <span class="s-bar"><span style="width:${(t.pts / max) * 100}%"></span></span>
          <span class="s-pts">${pts(t.pts)}${t.tb ? `<em>sudden death ${pts(t.tb)}</em>` : thisRound != null ? `<em>+${pts(thisRound)} this round</em>` : ""}</span>
        </div>`;
      })
      .join("")}</div>${moreLine(all.length)}`;
}

const STANDINGS_SHOWN = 12;
const moreLine = (n) => (n > STANDINGS_SHOWN ? `<p class="standings-more">…and ${n - STANDINGS_SHOWN} more · the full list is on your phone</p>` : "");
// More than six rows go in two columns, filled top to bottom.
const denseClass = (n) => (n > 6 ? "dense" : "");
const denseStyle = (n) => (n > 6 ? `grid-template-rows: repeat(${Math.ceil(n / 2)}, auto)` : "");
const MEDALS = ["🥇", "🥈", "🥉"];
// The top three as a podium (2nd, 1st, 3rd), used on the final screen.
function podiumHtml(rows, solo) {
  const top = rows.filter((t) => t.rank <= 3).slice(0, 3);
  if (top.length < 2) return "";
  const order = top.length === 3 ? [top[1], top[0], top[2]] : [top[0], top[1]];
  return `<div class="podium n${top.length}">${order
    .map(
      (t) => `<div class="podium-spot rank-${t.rank}"><div class="medal">${MEDALS[t.rank - 1] || t.rank}</div><div class="podium-name">${esc(t.team)}${solo ? "" : `<em>${t.size} player${t.size === 1 ? "" : "s"}</em>`}</div><div class="podium-pts">${pts(t.pts)}${t.tb ? `<em>sudden death ${pts(t.tb)}</em>` : ""}</div></div>`
    )
    .join("")}</div>`;
}

function mvpHtml(n = 5) {
  if (isSolo()) return ""; // the standings already are the players
  const rows = standings().slice(0, n);
  if (!rows.length) return "";
  return `<div class="mvp"><h3>MVP race</h3><ol>${rows
    .map((p) => `<li><span class="rank">${p.rank}</span><span>${esc(p.name)}<em>${esc(p.team)}</em></span><b>${pts(p.pts)}</b></li>`)
    .join("")}</ol></div>`;
}

function renderStandings() {
  const next = game.rounds[state.r + 1];
  const last = !next || (next.tiebreak && !tiedAtTop());
  const tie = next?.tiebreak && tiedAtTop();
  app.innerHTML = `${topbar()}<main class="screen standings-screen">
    <div class="round-no">After ${roundShort().toLowerCase()}: ${esc(round().title)}</div>
    ${standingsHtml("Standings")}
    ${mvpHtml()}
    <p class="host-hint">${tie ? "It's a tie at the top! Space for sudden death" : last ? "Space for the final results" : "Space for the next round"}</p>
  </main>${lbOverlay()}`;
  wireTopbar();
}

function renderFinal() {
  const rows = teamStandings();
  const win = rows.filter((t) => t.rank === 1);
  app.innerHTML = `${topbar()}<main class="screen final">
    <div class="marquee">
      <div class="marquee-kicker">And the award goes to…</div>
      <h1 class="marquee-title">${win.map((t) => esc(t.team)).join(" & ")}</h1>
    </div>
    ${podiumHtml(rows, isSolo())}
    ${standingsHtml("", { showRound: false, from: Math.min(3, rows.filter((t) => t.rank <= 3).length) })}
    ${mvpHtml(10)}
    <p class="host-hint">That's a wrap. ⚙︎ to go back to setup.</p>
  </main>${lbOverlay()}`;
  wireTopbar();
}

function lbOverlay() {
  if (!state?.lb) return "";
  return `<div class="overlay">${standingsHtml("Leaderboard", { showRound: state.screen === "question" || state.screen === "standings" })}${mvpHtml()}${joinBlock()}<p class="host-hint">0 or Space to close</p></div>`;
}

// ---------------------------------------------------------------------------
// Board (TV)
// ---------------------------------------------------------------------------

let boardOpen = false;
let boardView = null; // the latest snapshot from the host

function openBoard() {
  window.open(`${location.pathname}?view=board`, "mcawards-board");
}

function broadcast() {
  if (IS_BOARD || !channel) return;
  const q = state?.screen === "question" ? question() : null;
  send({
    t: "view",
    game: game ? { title: game.title, subtitle: game.subtitle, rounds: game.rounds.length, total: totalQuestions() } : null,
    state,
    round: game && state ? { title: round().title, blurb: round().blurb, n: round().questions.length, time: roundTime(), double: !!round().double, label: roundLabel(), short: roundShort(), head: roundHead(), qlabel: questionLabel() } : null,
    questionNo: game && state?.screen === "question" ? questionNo() : null,
    q: q
      ? {
          prompt: q.prompt,
          type: qType(q),
          quote: q.quote || null,
          quotes: q.quotes || null,
          rank: q.rank || null,
          top4: q.top4 || null,
          hint: q.hint || null,
          ends: q.ends || null,
          choices: qType(q) === "choice" ? q.choices : null,
          need: qType(q) === "bluff" ? (q.items || []).length : null,
          image: q.image || null,
          reveal: state.revealed ? q.reveal || null : null,
          each: q.each || null,
          places: q.places || null,
          posters: state.revealed ? q.posters || null : null,
          shown: qType(q) === "order" ? shownOrder(q, qid()) : null,
          items: state.revealed && ["order", "list"].includes(qType(q)) ? q.items : null,
          meta: state.revealed ? q.meta || null : null,
          answer: state.revealed ? q.answer : null,
          note: state.revealed ? q.note : null,
        }
      : null,
    counts: q && state.revealed && qType(q) === "choice" && !q.menu ? choiceCounts(qid(), q.choices) : null,
    groups: q && state.revealed && (["text", "rare"].includes(qType(q)) || q.menu) ? answerGroups(qid()) : null,
    extras: q ? questionExtras() : null,
    live: q && state.phase === "read" ? "📖 Listen to the reviews…" : q && state.open ? liveLine() : "",
    ballot: state?.screen === "ballot" ? ballotResults(ballot()) : null,
    ballotOpen: !!state?.ballotOpen,
    voted: ballotCount(),
    stats: q && state.revealed ? questionStats(qid()) : null,
    solo: isSolo(),
    teams: game && state ? teamStandings() : [],
    roundPts: game && state ? Object.fromEntries(teamStandings().map(({ team: t }) => [t, round().questions.reduce((n, _, i) => n + (aud.revealed.includes(qid(state.r, i)) ? teamPointsOn(qid(state.r, i), t).pts : 0), 0)])) : {},
    mvp: standings().slice(0, 10),
    players: Object.values(aud.players).map((p) => ({ name: p.name, team: p.team })),
    aud: { on: aud.on, code: aud.code, status: aud.status, join: aud.on ? joinUrl() : "", short: aud.on ? shortUrl() : "", n: playerCount(), answered: q ? questionStats(qid()).answered : 0 },
    opened: q ? openedAt(qid(), state.phase) : null,
    muted: isMuted(),
    sound: pendingSound,
  });
  pendingSound = null;
}

let pendingSound = null;
// The board plays the sounds when it's open, so they come out of the TV.
const hostPlay = playSound;
function playSoundEverywhere(name) {
  pendingSound = name;
  if (!boardOpen) hostPlay(name);
}

function renderBoard() {
  const v = boardView;
  document.body.classList.add("is-board");
  if (!v || !v.game || !v.state) {
    app.innerHTML = `<main class="screen board-wait"><div class="marquee"><div class="marquee-kicker">Letterboxd Movie Club</div><h1 class="marquee-title">Awards <em>Trivia</em></h1></div><p class="host-hint">Waiting for the host…</p></main>`;
    return;
  }
  const s = v.state;
  const join = v.aud.on && v.aud.code && v.aud.status !== "connecting" ? `<div class="join big">${qrSvg(v.aud.join)}<div class="join-text"><div class="join-url">${esc(v.aud.short)}</div><div class="join-code">${esc(v.aud.code)}</div></div></div>` : "";
  const corner = v.aud.on && v.aud.code ? `<div class="corner">Join: <b>${esc(v.aud.short)}</b> · code <b>${esc(v.aud.code)}</b></div>` : "";
  const standingsB = (title, showRound, from = 0) => {
    const max = Math.max(1, ...v.teams.map((t) => t.pts));
    const shown = Math.min(v.teams.length - from, STANDINGS_SHOWN - from);
    return `${title ? `<h1 class="standings-title">${esc(title)}</h1>` : ""}<div class="standings ${denseClass(shown)}" style="${denseStyle(shown)}">${v.teams
      .slice(from, from + shown)
      .map(
        (t) => `<div class="standing rank-${t.rank}"><span class="rank">${t.rank}</span><span class="s-name">${esc(t.team)}${v.solo ? "" : `<em>${t.size} player${t.size === 1 ? "" : "s"}</em>`}</span><span class="s-bar"><span style="width:${(t.pts / max) * 100}%"></span></span><span class="s-pts">${pts(t.pts)}${t.tb ? `<em>sudden death ${pts(t.tb)}</em>` : showRound ? `<em>+${pts(v.roundPts[t.team] || 0)} this round</em>` : ""}</span></div>`
      )
      .join("")}</div>${moreLine(v.teams.length)}`;
  };
  const mvpB = (n) =>
    v.mvp.length && !v.solo
      ? `<div class="mvp"><h3>MVP race</h3><ol>${v.mvp
          .slice(0, n)
          .map((p) => `<li><span class="rank">${p.rank}</span><span>${esc(p.name)}<em>${esc(p.team)}</em></span><b>${pts(p.pts)}</b></li>`)
          .join("")}</ol></div>`
      : "";
  let html = "";
  if (s.screen === "lobby") {
    html = `<main class="screen lobby"><div class="marquee"><div class="marquee-kicker">${esc(v.game.subtitle || "")}</div><h1 class="marquee-title">${esc(v.game.title)}</h1></div>
      ${v.ballotOpen ? `<p class="ballot-live">🗳 Oscars ballot is open on your phone · ${v.voted} voted</p>` : ""}
      <div class="lobby-grid">${join}${lobbyPeople(v.teams, v.players, v.solo)}</div></main>`;
  } else if (s.screen === "ballot" && v.ballot) {
    html = `<main class="screen standings-screen">${ballotResultsHtml(v.ballot, s.b)}</main>`;
  } else if (s.screen === "round") {
    html = `<main class="screen roundcard"><div class="dots"><i></i><i></i><i></i></div><div class="round-no">${esc(v.round.label)}${v.round.double ? " · <span class='double'>Double points</span>" : ""}</div><h1 class="round-title">${esc(v.round.title)}</h1><p class="round-blurb">${esc(v.round.blurb || "")}</p><p class="round-meta">${v.round.n} question${v.round.n === 1 ? "" : "s"} · ${v.round.time} seconds each</p></main>${corner}`;
  } else if (s.screen === "question") {
    const q = v.q;
    html = `<main class="screen qscreen ${s.revealed ? "revealed" : ""}">
      <div class="q-head"><span>${v.round.head}</span><span>${esc(v.round.qlabel)}${v.round.double ? " · <b class='double'>2×</b>" : ""}</span></div>
      ${s.open ? `<div class="clock"><div class="clock-fill"></div><span class="clock-num">${v.round.time}</span></div>` : s.revealed || s.phase === "read" ? "" : `<div class="timesup">Time's up</div>`}
      <h1 class="prompt">${esc(q.prompt)}</h1>
      ${questionBody(q, { showAnswer: s.revealed, counts: v.counts, items: q.shown, groups: v.groups, phase: s.phase, teams: v.teams, ...(v.extras || {}) })}
      ${
        s.revealed
          ? `<div class="reveal">${q.note ? `<p class="note">${esc(q.note)}</p>` : ""}<div class="reveal-stats"><span>${v.stats.right} of ${v.stats.answered} got it${v.stats.partial ? `, ${v.stats.partial} partly` : ""}</span>${
              v.stats.fastest ? `<span>⚡ Fastest: <b>${esc(v.stats.fastest.name)}</b>${v.stats.fastest.team ? ` ${v.solo ? "" : `(${esc(v.stats.fastest.team)})`}` : ""} in ${v.stats.fastest.secs}s, +${pts(v.stats.fastest.pts)}</span>` : ""
            }</div>${
              ["list", "bluff", "rare"].includes(q.type) && v.stats.top?.length
                ? `<div class="guesses">${v.stats.top.map((p) => `<span class="guess ok">${esc(p.name)}${p.hits ? ` · ${p.hits} named` : ""}${p.fooled ? ` · fooled ${p.fooled}` : ""}<b>+${pts(p.pts)}</b></span>`).join("")}</div>`
                : ""
            }<div class="team-results ${v.solo ? "hidden" : ""}">${v.stats.teams.map((t) => `<div class="team-result"><span class="team-name">${esc(t.team)}</span><span class="team-right">${t.right}/${t.size}</span><b>+${pts(t.pts)}</b></div>`).join("")}</div></div>`
          : `<div class="live-big">${esc(v.live || "")}</div>`
      }
    </main>${corner}`;
  } else if (s.screen === "standings") {
    html = `<main class="screen standings-screen"><div class="round-no">After ${esc(v.round.short.toLowerCase())}: ${esc(v.round.title)}</div>${standingsB("Standings", true)}${mvpB(5)}</main>${corner}`;
  } else if (s.screen === "final") {
    const win = v.teams.filter((t) => t.rank === 1);
    html = `<main class="screen final"><div class="marquee"><div class="marquee-kicker">And the award goes to…</div><h1 class="marquee-title">${win.map((t) => esc(t.team)).join(" & ")}</h1></div>${podiumHtml(v.teams, v.solo)}${standingsB("", false, Math.min(3, v.teams.filter((t) => t.rank <= 3).length))}${mvpB(10)}</main>`;
  }
  if (s.lb) html += `<div class="overlay">${standingsB("Leaderboard", s.screen === "question" || s.screen === "standings")}${mvpB(5)}${join}</div>`;
  if (!boardClicked) html += `<div class="click-once">Click here once so the board can play sound · F for full screen</div>`;
  app.innerHTML = html;
  clearInterval(clockTimer);
  if (s.screen === "question" && s.open && v.opened) {
    const tick = () => {
      const left = Math.max(0, v.round.time * 1000 - (Date.now() - v.opened));
      for (const el of document.querySelectorAll(".clock-fill")) el.style.width = `${(left / (v.round.time * 1000)) * 100}%`;
      for (const el of document.querySelectorAll(".clock-num")) el.textContent = Math.ceil(left / 1000);
      if (boardClicked && !v.muted) countdownTick(left);
    };
    tick();
    clockTimer = setInterval(tick, 200);
  }
}

let boardClicked = false;

if (IS_BOARD) {
  channel?.addEventListener("message", (e) => {
    const m = e.data;
    if (m?.t === "view") {
      boardView = m;
      if (m.sound && boardClicked && !m.muted) playSound(m.sound);
      renderBoard();
      send({ t: "board-here" });
    } else if (m?.t === "ping") send({ t: "board-here" });
  });
  send({ t: "board-hello" });
  document.addEventListener("click", () => {
    boardClicked = true;
    renderBoard();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "f" || e.key === "F") {
      if (document.fullscreenElement) document.exitFullscreen();
      else document.documentElement.requestFullscreen?.();
    }
  });
  renderBoard();
} else {
  let boardSeen = 0;
  channel?.addEventListener("message", (e) => {
    const m = e.data;
    if (m?.t === "board-hello") {
      boardOpen = true;
      boardSeen = Date.now();
      render();
    } else if (m?.t === "board-here") {
      boardOpen = true;
      boardSeen = Date.now();
    }
  });
  setInterval(() => {
    send({ t: "ping" });
    if (boardOpen && Date.now() - boardSeen > 6000) {
      boardOpen = false;
      render();
    }
  }, 3000);
}

// ---------------------------------------------------------------------------
// Keys and startup
// ---------------------------------------------------------------------------

if (!IS_BOARD) {
  document.addEventListener("keydown", (e) => {
    if (!state || state.screen === "start") return;
    const tag = document.activeElement?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA") return;
    if (e.key === " " || e.key === "Enter") {
      e.preventDefault();
      advance();
    } else if (e.key === "Backspace") {
      e.preventDefault();
      back();
    } else if (e.key === "x" || e.key === "X") closeAnswers();
    else if (e.key === "u" || e.key === "U") undoReveal();
    else if (e.key === "0") {
      state.lb = !state.lb;
      render();
    } else if (e.key === "m" || e.key === "M") {
      toggleMute();
      render();
    } else if (e.key === "b" || e.key === "B") openBoard();
    else if (e.key === "v" || e.key === "V") toggleBallot();
    else if (e.key === "r" || e.key === "R") showBallotResults();
  });

  setOnChange(() => {
    // Phones joining or answering: redraw cheap bits without rebuilding the whole screen.
    if (!state || state.screen === "start") return render();
    if (state.screen === "question" && state.open) {
      tickClock();
      broadcast();
      return;
    }
    if (state.screen === "question" && qType(question()) === "manual" && !state.revealed) return broadcast();
    render();
  });

  loadAudience();
  restore();
  if (aud.on) startAudience();
  render();
}

// For checking things from the browser console.
window.gameState = () => ({ game, state, aud });
window.gameAdvance = advance;
