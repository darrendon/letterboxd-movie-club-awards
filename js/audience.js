// Play-along, host side.
//
// Phones and the host tab talk through a free public relay (see relay.js), and the host tab
// is the referee. Each phone sees the question (never the answer), picks a team once, and
// locks in one answer per question. The host checks and scores it on the spot: the faster a
// right answer comes in, the more it's worth. A team's score for a question is the average of
// its players' points, so a team of three isn't at a disadvantage against a team of six.

import { Relay, connectAny, brokerFor, makeCode, TOPIC_ROOT } from "./relay.js?v=__V__";

const STORE_KEY = "mcawards.audience.v1";
export const MAX_POINTS = 1000;
export const MIN_POINTS = 100;
export const DEFAULT_TIME = 90; // seconds before answers close
export const SPEED_SCORING = false; // true: right answers drop from MAX to MIN over the clock; false: a right answer is always MAX
const ACTIVE_MS = 70000; // a phone counts as here if it checked in this recently

export const DEFAULT_TEAMS = []; // empty = everyone plays for themselves
export const SUGGESTED_TEAMS = ["Best Picture", "Best Director", "Best Score", "Best Costumes"];

export const aud = {
  on: false,
  status: "off", // off | connecting | live | down | error
  error: "",
  code: null,
  teams: [...DEFAULT_TEAMS],
  players: {}, // id -> { name, team, seen }
  books: {}, // qid -> { id -> { text, sp, ok, at } }
  opened: {}, // qid (or qid:pick) -> when the question opened (host clock)
  revealed: [], // qids whose answers have been revealed
  manual: {}, // qid -> { team: points } for rounds scored by the host (the tournament)
  votes: {}, // player id -> { categoryIndex: nominee } from the Oscars ballot
};

let relay = null;
let topic = "";
let current = null; // { qid, open, revealed, q, time, double, round }
let onChange = () => {};
let lastSent = "";
let sendTimer = null;

export function setOnChange(fn) {
  onChange = fn;
}

function save() {
  try {
    const { on, code, teams, players, books, opened, revealed, manual, votes } = aud;
    localStorage.setItem(STORE_KEY, JSON.stringify({ v: 2, on, code, teams, players, books, opened, revealed, manual, votes }));
  } catch {
    /* storage unavailable */
  }
}

export function loadAudience() {
  try {
    const s = JSON.parse(localStorage.getItem(STORE_KEY) || "null");
    if (s)
      Object.assign(aud, {
        on: !!s.on,
        code: s.code || null,
        teams: Array.isArray(s.teams) ? s.teams : [...DEFAULT_TEAMS],
        players: s.players || {},
        books: s.books || {},
        opened: s.opened || {},
        revealed: s.revealed || [],
        manual: s.manual || {},
        votes: s.votes || {},
      });
    // Saves from before solo play became the default still carry the old suggested team
    // names; drop them so the game doesn't silently start in team mode.
    if (s && !s.v) {
      aud.teams = [];
      for (const [id, p] of Object.entries(aud.players)) p.team = soloTeam(id, p.name);
      save();
    }
  } catch {
    /* fresh start */
  }
  return aud.on;
}

// Solo play: no teams were set up, so every player is a team of one named after them.
export const isSolo = () => aud.teams.length === 0;
const teamNames = () => (isSolo() ? [...new Set(Object.values(aud.players).map((p) => p.team).filter(Boolean))] : aud.teams);
function soloTeam(id, name) {
  let t = name;
  let n = 2;
  while (Object.entries(aud.players).some(([pid, p]) => pid !== id && p.team === t)) t = `${name} ${n++}`;
  return t;
}

export function setTeams(list) {
  const clean = [...new Set(list.map((t) => String(t || "").replace(/\s+/g, " ").trim().slice(0, 24)).filter(Boolean))].slice(0, 8);
  const wasSolo = isSolo();
  aud.teams = clean; // empty list = solo play, everyone is their own "team"
  // Anyone on a team that no longer exists has to pick again; in solo play everyone gets their own.
  for (const [id, p] of Object.entries(aud.players)) {
    if (isSolo()) p.team = soloTeam(id, p.name);
    else if (wasSolo || (p.team && !aud.teams.includes(p.team))) p.team = "";
  }
  save();
  lastSent = "";
  publishSoon();
  onChange();
}

export function joinUrl() {
  const base = location.href.split(/[?#]/)[0].replace(/index\.html$/, "").replace(/\/?$/, "/");
  const extra = new URLSearchParams(location.search).get("broker");
  return `${base}play/?code=${aud.code}${extra ? `&broker=${encodeURIComponent(extra)}` : ""}`;
}

export function shortUrl() {
  return joinUrl()
    .replace(/^https?:\/\//, "")
    .replace(/\?.*$/, "")
    .replace(/\/$/, "");
}

// Points for a right answer that came in this long after the question appeared.
export const GRACE_MS = 5000; // full points for the first few seconds, so reading the question isn't a race

export function speedPoints(ms, seconds = DEFAULT_TIME) {
  if (!SPEED_SCORING) return MAX_POINTS;
  const span = Math.max(1000, seconds * 1000 - GRACE_MS);
  const share = Math.min(1, Math.max(0, ms - GRACE_MS) / span);
  return Math.max(MIN_POINTS, Math.round((MAX_POINTS - (MAX_POINTS - MIN_POINTS) * share) / 10) * 10);
}


// ---------------------------------------------------------------------------
// Question types and checking answers
// ---------------------------------------------------------------------------

export const TYPES = ["choice", "order", "text", "bluff", "list", "rare", "manual"];
export const qType = (q) => (TYPES.includes(q?.type) ? q.type : "choice");
export const RARE_MAX = 1000; // a one-of-a-kind valid answer
export const FOOL_POINTS = 250; // per player who picks your bluff
export const HINT_COST = 100; // each hint taken on a phone lowers that player's ceiling by this much

// The same shuffled order for an ordering question on the host, the board and every phone.
export function shownOrder(q, qid) {
  const items = q.items || [];
  let h = 2166136261;
  for (const ch of String(qid) + items.join("|")) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  const out = items.map((x, i) => [x, i]);
  for (let i = out.length - 1; i > 0; i--) {
    h = (Math.imul(h, 1664525) + 1013904223) >>> 0;
    const j = h % (i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  // Never show the correct order by accident.
  if (out.length > 1 && out.every(([, i], k) => i === k)) out.push(out.shift());
  return out.map(([x]) => x);
}

export const ORDER_SEP = " › ";

function words(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9 ]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(the|a|an) /, "");
}

// What two typed answers are compared on: lowercase letters and digits only.
export const answerKey = (s) => words(s).replace(/ /g, "");

function editDistance(a, b) {
  if (Math.abs(a.length - b.length) > 3) return 99;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  let prev2 = prev;
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      // Swapped neighbours ("speilberg") count as one slip.
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) row[j] = Math.min(row[j], prev2[j - 2] + 1);
    }
    prev2 = prev;
    prev = row;
  }
  return prev[b.length];
}

// A typed answer: exact or close to the answer or any "accept" entry. Longer answers forgive a
// typo or two; "needs" lists words that all have to appear. The host can flip any answer later.
export function checkText(q, text) {
  const guess = answerKey(text);
  if (!guess) return false;
  if (Array.isArray(q.needs) && q.needs.length) return q.needs.every((w) => guess.includes(answerKey(w)));
  const answers = [q.answer, ...(q.accept || [])];
  // A person's surname on its own is fine ("Spielberg" for Steven Spielberg) unless the question says otherwise.
  if (!q.exact) for (const a of [...answers]) {
    const parts = String(a).trim().split(/\s+/);
    if (parts.length >= 2 && parts[parts.length - 1].length >= 4) answers.push(parts[parts.length - 1]);
  }
  for (const a of answers.map(answerKey).filter(Boolean)) {
    if (/^\d+$/.test(a)) {
      const n = String(text).replace(/(\d),(\d)/g, "$1$2").match(/\d+/);
      if (n && n[0] === a) return true;
      continue;
    }
    if (guess === a) return true;
    // A typo is forgiven, but "Iron Man 2" is not a typo for "Iron Man": trailing numbers must agree.
    const tail = (x) => (x.match(/\d+$/) || [""])[0];
    if (tail(guess) !== tail(a)) continue;
    if (a.length >= 5 && editDistance(guess, a) <= Math.max(1, Math.floor(a.length / 6))) return true;
  }
  return false;
}

// Which of a list of accepted answers does this text match? Returns the item or null.
export function matchItem(text, items, aliases = {}) {
  // An exact match (ignoring case and punctuation) beats a fuzzy one anywhere in the list.
  const guess = answerKey(text);
  for (const it of items || []) if ([it, ...(aliases[it] || [])].some((a) => answerKey(a) === guess)) return it;
  for (const it of items || []) {
    const alts = [it, ...(aliases[it] || [])];
    if (checkText({ answer: it, accept: alts.slice(1), exact: true }, text)) return it;
  }
  return null;
}

// Grade an answer: { ok, frac } where frac is the share of the points earned.
// Ordering gives partial credit for every item in the right slot.
export function grade(q, text) {
  const t = qType(q);
  if (t === "order") {
    const given = String(text).split(ORDER_SEP);
    const items = q.items || [];
    if (given.length !== items.length) return { ok: false, frac: 0 };
    const hits = items.filter((x, i) => given[i] === x).length;
    return { ok: hits === items.length, frac: hits / items.length };
  }
  if (t === "text") {
    const ok = checkText(q, text);
    return { ok, frac: ok ? 1 : 0 };
  }
  const ok = text === q.answer;
  return { ok, frac: ok ? 1 : 0 };
}

export function answerText(q) {
  const t = qType(q);
  if (t === "order") return (q.items || []).join(ORDER_SEP);
  if (t === "bluff" || t === "list") return (q.items || []).join(", ");
  if (t === "rare") return `any of: ${(q.items || []).join(", ")}`;
  if (t === "manual") return "scored by the host";
  return q.answer;
}

// ---------------------------------------------------------------------------
// Connection
// ---------------------------------------------------------------------------

export async function startAudience() {
  if (relay) return;
  aud.on = true;
  aud.status = "connecting";
  aud.error = "";
  save();
  onChange();
  const handlers = {
    onMessage: (t, m) => handle(m),
    onStatus: (s) => {
      if (!aud.on) return;
      aud.status = s === "live" ? "live" : s === "down" ? "down" : "connecting";
      if (s === "live") lastSent = "";
      onChange();
      if (s === "live") publishSoon();
    },
  };
  try {
    const existing = aud.code && brokerFor(aud.code);
    if (existing) {
      relay = new Relay(existing.url, handlers);
      await relay.connect(10000).catch(async () => {
        relay = null;
        const r = await connectAny(handlers);
        relay = r.relay;
        aud.code = makeCode(r.broker.key);
      });
    } else {
      const r = await connectAny(handlers);
      relay = r.relay;
      aud.code = makeCode(r.broker.key);
    }
    topic = TOPIC_ROOT + aud.code;
    relay.subscribe(topic + "/h");
    aud.status = "live";
    save();
    lastSent = "";
    publishSoon();
  } catch {
    relay = null;
    aud.status = "error";
    aud.error = "Couldn't reach any of the free relays. Check the internet connection and try again.";
  }
  onChange();
}

export function stopAudience() {
  aud.on = false;
  aud.status = "off";
  if (relay) {
    relay.publish(topic + "/s", { v: 1, closed: true }, true);
    const r = relay;
    setTimeout(() => r.close(), 400);
  }
  relay = null;
  save();
  onChange();
}

// A brand new room code (phones have to join again). Scores are kept.
export function newRoom() {
  const wasOn = aud.on;
  stopAudience();
  aud.code = null;
  save();
  if (wasOn) startAudience();
}

export function resetScores() {
  aud.books = {};
  aud.opened = {};
  aud.revealed = [];
  aud.manual = {};
  save();
  lastSent = "";
  publishSoon();
  onChange();
}

export function removePlayer(id) {
  delete aud.players[id];
  save();
  lastSent = "";
  publishSoon();
  onChange();
}

// ---------------------------------------------------------------------------
// Messages from phones
// ---------------------------------------------------------------------------

function handle(m) {
  if (!m || typeof m.id !== "string" || m.id.length > 40) return;
  const now = Date.now();
  if (m.t === "join") {
    const name = String(m.name || "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 20);
    if (!name) return;
    const known = aud.players[m.id];
    const team = isSolo() ? soloTeam(m.id, name) : aud.teams.includes(m.team) ? m.team : "";
    aud.players[m.id] = { name, team, seen: now };
    if (!known || known.name !== name || known.team !== team) {
      save();
      onChange();
    }
    publishSoon();
  } else if (m.t === "answer") {
    const p = aud.players[m.id];
    if (!p) return;
    p.seen = now;
    const c = current;
    if (!c || !c.open || m.qid !== c.qid) return publishSoon();
    const type = qType(c.q);
    const book = (aud.books[c.qid] ||= {});
    const openKey = type === "bluff" && c.phase === "pick" ? c.qid + ":pick" : c.qid;
    const opened = aud.opened[openKey] || now;
    if (now - opened > c.time * 1000 + 1500) return publishSoon(); // time's up
    const text = String(m.text || "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 160);
    if (!text) return;
    // Hints taken on the phone cap what the answer can be worth.
    const hints = Math.max(0, Math.min(Number(m.hints) || 0, (c.q.hints || []).length));
    const sp = Math.min(speedPoints(now - opened, c.time), MAX_POINTS - hints * HINT_COST);
    if (type === "list") {
      // As many as you can: every message is one more title.
      const e = (book[m.id] ||= { hits: [], tried: [], text: "", key: "", sp: 0, ok: false, frac: 0, at: now - opened, team: p.team });
      if (e.tried.length >= 60) return publishSoon();
      e.tried.push(text);
      const hit = matchItem(text, c.q.items, c.q.aliases);
      if (hit && !e.hits.includes(hit)) {
        e.hits.push(hit);
        e.ok = true;
        e.text = `${e.hits.length} named`;
      }
    } else if (type === "bluff" && c.phase === "write") {
      if (book[m.id]?.bluff) return publishSoon();
      const e = (book[m.id] ||= { text: "", key: "", sp: 0, ok: false, frac: 0, at: 0, team: p.team, fooled: 0 });
      // A "bluff" that is really in the Top 4 isn't a bluff: the phone is told to try another.
      if (matchItem(text, c.q.items, c.q.aliases)) {
        e.retry = text;
      } else {
        e.bluff = text;
        e.bluffKey = answerKey(text);
        e.retry = null;
      }
    } else if (type === "bluff") {
      // Pick phase: everyone picks as many options as there are real films (usually four).
      const e = (book[m.id] ||= { text: "", key: "", sp: 0, ok: false, frac: 0, at: 0, team: p.team, fooled: 0 });
      if (e.text) return publishSoon(); // one set of picks each
      const options = bluffOptions(c.qid, c.q);
      const want = Math.min((c.q.items || []).length, options.length);
      const picks = [...new Set((Array.isArray(m.picks) ? m.picks : String(m.text || "").split(ORDER_SEP)).map((x) => String(x).trim()))].filter((x) => options.some((o) => o.text === x));
      if (picks.length !== want) return publishSoon();
      if (e.bluffKey && picks.some((x) => answerKey(x) === e.bluffKey)) return publishSoon(); // can't pick your own
      let right = 0;
      for (const x of picks) {
        const opt = options.find((o) => o.text === x);
        if (opt.real) right++;
        else for (const by of opt.by) if (book[by] && by !== m.id) book[by].fooled = (book[by].fooled || 0) + 1;
      }
      e.picks = picks;
      e.right = right;
      e.text = picks.join(", ");
      e.key = answerKey(e.text);
      e.sp = sp;
      e.at = now - opened;
      e.ok = right === want;
      e.frac = want ? right / want : 0;
    } else {
      if (book[m.id]) return publishSoon(); // one answer each
      let g;
      let key = answerKey(text);
      if (type === "rare") {
        const items = c.q.items || [];
        const hit = items.length ? matchItem(text, items, c.q.aliases) : null;
        const ok = items.length ? !!hit : true;
        g = { ok, frac: ok ? 1 : 0 };
        if (hit) key = answerKey(hit); // everyone who named the same film is grouped together
      } else g = grade(c.q, text);
      book[m.id] = { text, key, sp, ok: g.ok, frac: g.frac, at: now - opened, team: p.team, hints };
    }
    save();
    onChange();
    publishSoon();
  } else if (m.t === "vote") {
    const p = aud.players[m.id];
    if (!p || !ballotInfo?.open) return;
    p.seen = now;
    // A second ballot from the same phone replaces the first (people change their minds).
    const votes = {};
    const cats = ballotInfo.categories || [];
    for (const [i, pick] of Object.entries(m.votes || {})) {
      const cat = cats[+i];
      if (cat && cat.nominees.includes(pick)) votes[i] = pick;
    }
    if (!Object.keys(votes).length) return;
    aud.votes[m.id] = votes;
    save();
    onChange();
    publishSoon();
  }
}

// The options everyone picks from in a bluff round: the real answers plus every distinct bluff.
export function bluffOptions(qid, q) {
  const book = aud.books[qid] || {};
  const real = (q.items || []).map((t) => ({ text: t, real: true, by: [] }));
  const fakes = new Map();
  for (const [id, e] of Object.entries(book)) {
    if (!e.bluff) continue;
    const k = e.bluffKey;
    if (!fakes.has(k)) fakes.set(k, { text: e.bluff, real: false, by: [] });
    fakes.get(k).by.push(id);
  }
  const all = [...real, ...fakes.values()];
  // Deterministic shuffle so host, board and phones agree.
  let h = 2166136261;
  for (const ch of qid + all.map((o) => o.text).join("|")) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  for (let i = all.length - 1; i > 0; i--) {
    h = (Math.imul(h, 1664525) + 1013904223) >>> 0;
    const j = h % (i + 1);
    [all[i], all[j]] = [all[j], all[i]];
  }
  return all;
}

// ---------------------------------------------------------------------------
// Scores
// ---------------------------------------------------------------------------

let questionFor = () => null;
// app.js tells us which question a qid refers to.
export function setQuestionLookup(fn) {
  questionFor = fn;
}

// How many players gave the same (valid) answer on a rare-answer question.
function sameAnswerCount(qid, key) {
  let n = 0;
  for (const g of Object.values(aud.books[qid] || {})) if (g.ok && g.key === key) n++;
  return Math.max(1, n);
}

export const rarePoints = (n) => Math.max(100, Math.round(RARE_MAX / n / 10) * 10);

export function pointsFor(g, double = false, qid = current?.qid) {
  const q = questionFor(qid);
  const type = q ? qType(q) : "choice";
  const mult = double ? 2 : 1;
  let pts;
  if (type === "list") pts = (g.hits?.length || 0) * (Number(q.each) || 100);
  else if (type === "rare") pts = g.ok ? rarePoints(sameAnswerCount(qid, g.key)) : 0;
  else if (type === "bluff") pts = g.sp * (g.frac || 0) + (g.fooled || 0) * FOOL_POINTS;
  else if (type === "manual") pts = 0;
  else pts = g.sp * (g.ok ? 1 : g.frac || 0);
  return Math.round((pts * mult) / 10) * 10;
}

// Host enters the tournament results: { team: points }.
export function setManual(qid, scores) {
  aud.manual[qid] = scores;
  save();
  lastSent = "";
  publishSoon();
  onChange();
}

export const ballotVotes = () => aud.votes;
export function resetBallot() {
  aud.votes = {};
  save();
  lastSent = "";
  publishSoon();
  onChange();
}

// The host thinks a group of typed answers was marked wrong (or right) by mistake.
export function flipAnswers(key) {
  const c = current;
  if (!c) return;
  const book = aud.books[c.qid] || {};
  const group = Object.values(book).filter((g) => g.key === key);
  if (!group.length) return;
  const ok = !group[0].ok;
  for (const g of group) {
    g.ok = ok;
    g.frac = ok ? 1 : 0;
  }
  save();
  lastSent = "";
  publishSoon();
  onChange();
}

// The current question's typed answers, grouped, for the host's review panel.
export function answerGroups(qid = current?.qid) {
  const book = aud.books[qid] || {};
  const groups = new Map();
  for (const g of Object.values(book)) {
    const k = g.key || g.text;
    if (!g.text) continue;
    if (!groups.has(k)) groups.set(k, { key: k, text: g.text, ok: g.ok, count: 0 });
    groups.get(k).count++;
  }
  const out = [...groups.values()];
  for (const o of out) o.pts = o.ok ? rarePoints(o.count) : 0;
  return out.sort((a, b) => b.ok - a.ok || b.count - a.count);
}

let doubleFor = () => false;
// app.js tells us which questions are worth double.
export function setDoubleLookup(fn) {
  doubleFor = fn;
}

let tiebreakFor = () => false;
// ...and which questions are the sudden-death tiebreaker (only split ties, never add to totals).
export function setTiebreakLookup(fn) {
  tiebreakFor = fn;
}
export const isTiebreak = (qid) => tiebreakFor(qid);

let practiceFor = () => false;
// ...and which questions are practice (shown and scored on the phone, but never counted).
export function setPracticeLookup(fn) {
  practiceFor = fn;
}
export const isPractice = (qid) => practiceFor(qid);
const counted = () => aud.revealed.filter((qid) => !practiceFor(qid) && !tiebreakFor(qid));
const tiebreakQids = () => aud.revealed.filter((qid) => tiebreakFor(qid));

// Individual totals.
export function scores() {
  const total = {};
  for (const id of Object.keys(aud.players)) total[id] = 0;
  for (const qid of counted()) {
    const d = doubleFor(qid);
    for (const [id, g] of Object.entries(aud.books[qid] || {})) total[id] = (total[id] || 0) + pointsFor(g, d, qid);
  }
  return total;
}

// A team's points on one question: the average over its current members (no answer = 0).
export function teamPointsOn(qid, team) {
  const members = Object.entries(aud.players).filter(([, p]) => p.team === team);
  const q = questionFor(qid);
  if (q && qType(q) === "manual") return { pts: Number(aud.manual[qid]?.[team]) || 0, right: 0, size: members.length, answered: 0 };
  if (!members.length) return { pts: 0, right: 0, size: 0, answered: 0 };
  const book = aud.books[qid] || {};
  const d = doubleFor(qid);
  let sum = 0;
  let right = 0;
  let answered = 0;
  for (const [id] of members) {
    const g = book[id];
    if (!g) continue;
    answered++;
    if (g.ok) right++;
    sum += pointsFor(g, d, qid);
  }
  return { pts: Math.round(sum / members.length), right, size: members.length, answered };
}

export function teamStandings() {
  const rows = teamNames().map((team) => {
    let pts = 0;
    let right = 0;
    for (const qid of counted()) {
      const r = teamPointsOn(qid, team);
      pts += r.pts;
      right += r.right;
    }
    let tb = 0;
    for (const qid of tiebreakQids()) tb += teamPointsOn(qid, team).pts;
    const size = Object.values(aud.players).filter((p) => p.team === team).length;
    return { team, pts, tb, right, size };
  });
  rows.sort((a, b) => b.pts - a.pts || b.tb - a.tb || a.team.localeCompare(b.team));
  let rank = 0;
  let prev = null;
  rows.forEach((r, i) => {
    const key = r.pts + ":" + r.tb;
    if (key !== prev) rank = i + 1;
    prev = key;
    r.rank = rank;
  });
  return rows;
}

// Players sorted by score (the MVP race).
export function standings() {
  const total = scores();
  const rows = Object.entries(aud.players)
    .map(([id, p]) => ({ id, name: p.name, team: p.team, pts: total[id] || 0 }))
    .sort((a, b) => b.pts - a.pts || a.name.localeCompare(b.name));
  let rank = 0;
  let prev = null;
  rows.forEach((r, i) => {
    if (r.pts !== prev) rank = i + 1;
    prev = r.pts;
    r.rank = rank;
  });
  return rows;
}

export const playerCount = () => Object.keys(aud.players).length;
export const activeCount = () => Object.values(aud.players).filter((p) => Date.now() - p.seen < ACTIVE_MS).length;
export const unteamed = () => (isSolo() ? 0 : Object.values(aud.players).filter((p) => !p.team).length);

// How a question went: how many answered, how many right, the fastest right answer.
export function questionStats(qid = current?.qid) {
  const list = Object.entries(aud.books[qid] || {});
  const right = list.filter(([, g]) => g.ok).sort((a, b) => a[1].at - b[1].at);
  const best = right[0];
  const d = doubleFor(qid);
  return {
    answered: list.length,
    right: right.length,
    partial: list.filter(([, g]) => !g.ok && g.frac > 0).length,
    fastest: best ? { name: aud.players[best[0]]?.name || "?", team: aud.players[best[0]]?.team || "", pts: pointsFor(best[1], d, qid), secs: Math.round(best[1].at / 100) / 10 } : null,
    // Extra colour for the special rounds.
    top: list
      .map(([id, g]) => ({ name: aud.players[id]?.name || "?", team: aud.players[id]?.team || "", pts: pointsFor(g, d, qid), text: g.text, hits: g.hits?.length || 0, fooled: g.fooled || 0, hintsUsed: g.hints || 0 }))
      .sort((a, b) => b.pts - a.pts)
      .slice(0, 6),
    teams: teamNames().map((t) => ({ team: t, ...teamPointsOn(qid, t) })).sort((a, b) => b.pts - a.pts),
  };
}

// How many picked each choice (for the reveal bar chart).
export function choiceCounts(qid, choices) {
  const counts = choices.map(() => 0);
  for (const g of Object.values(aud.books[qid] || {})) {
    const i = choices.indexOf(g.text);
    if (i >= 0) counts[i]++;
  }
  return counts;
}

export const currentQid = () => current?.qid || null;
export const isRevealed = (qid) => aud.revealed.includes(qid);

// Host pressed undo: the question goes back to being live.
export function unreveal(qid) {
  aud.revealed = aud.revealed.filter((x) => x !== qid);
  save();
  lastSent = "";
  publishSoon();
}
export const openedAt = (qid, phase) => aud.opened[phase === "pick" ? qid + ":pick" : qid] || null;

// ---------------------------------------------------------------------------
// Keeping up with the game
// ---------------------------------------------------------------------------

// Called on every redraw with the question on screen (or null).
export function syncQuestion(info) {
  current = info;
  if (info) {
    const openKey = info.phase === "pick" ? info.qid + ":pick" : info.qid;
    if (info.open && !aud.opened[openKey]) {
      aud.opened[openKey] = Date.now();
      save();
    }
    if (info.revealed && !aud.revealed.includes(info.qid)) {
      aud.revealed.push(info.qid);
      save();
    }
  }
  publishSoon();
}

let screenInfo = null; // { screen, roundTitle, roundNo, roundCount } for phones between questions
export function syncScreen(info) {
  screenInfo = info;
  publishSoon();
}

let ballotInfo = null; // { open, categories: [{ title, nominees }] }
export function syncBallot(info) {
  ballotInfo = info;
  lastSent = "";
  publishSoon();
}

// Vote counts per category: [{ title, counts: { nominee: n }, total }]
export function ballotResults(categories) {
  return categories.map((cat, i) => {
    const counts = {};
    for (const n of cat.nominees) counts[n] = 0;
    let total = 0;
    for (const v of Object.values(aud.votes)) {
      if (v[i] && v[i] in counts) {
        counts[v[i]]++;
        total++;
      }
    }
    return { title: cat.title, counts, total };
  });
}
export const ballotCount = () => Object.keys(aud.votes).length;

function publishSoon() {
  if (!relay || !aud.on) return;
  if (sendTimer) return;
  sendTimer = setTimeout(() => {
    sendTimer = null;
    publishNow();
  }, 120);
}

function publishNow() {
  if (!relay || !aud.on) return;
  const c = current;
  const rows = standings();
  const teams = teamStandings();
  const revealed = c ? aud.revealed.includes(c.qid) : false;
  const book = c ? aud.books[c.qid] || {} : {};
  const lastQid = [...aud.revealed].reverse().find((x) => x !== c?.qid || revealed);
  const lastBook = aud.books[lastQid] || {};
  const lastDouble = doubleFor(lastQid);
  const players = {};
  for (const r of rows) {
    const mine = book[r.id];
    const last = lastBook[r.id];
    players[r.id] = {
      n: r.name,
      t: r.team,
      p: r.pts,
      r: r.rank,
      g: mine ? (revealed ? [mine.ok ? 1 : 0, pointsFor(mine, c.double, c.qid), mine.text] : mine.text || mine.hits ? 1 : 0) : 0,
      l: last ? [last.ok ? 1 : 0, pointsFor(last, lastDouble, lastQid)] : null,
      // Special rounds: what this phone needs to know mid-question.
      x: mine ? { hits: mine.hits || null, bluff: mine.bluff || null, retry: !mine.bluff ? mine.retry || null : null, fooled: mine.fooled || 0, hints: mine.hints || 0, picks: revealed ? mine.picks || null : null, right: mine.right || 0 } : null,
      v: aud.votes[r.id] ? 1 : 0,
    };
  }
  const q = c?.q;
  const type = q ? qType(q) : null;
  const openKey = c?.phase === "pick" ? c.qid + ":pick" : c?.qid;
  const msg = {
    v: 1,
    room: aud.code,
    teamList: aud.teams,
    count: rows.length,
    solo: isSolo(),
    teams: teams.map((t) => [t.team, t.pts, t.rank, t.size, t.tb || 0]),
    top: rows.slice(0, 5).map((r) => [r.name, r.pts, r.rank, r.team]),
    players,
    screen: screenInfo,
    q: c
      ? {
          qid: c.qid,
          open: !!c.open,
          revealed,
          double: !!c.double,
          time: c.time,
          left: c.open ? Math.max(0, c.time * 1000 - (Date.now() - (aud.opened[openKey] || Date.now()))) : 0,
          round: c.round || "",
          practice: practiceFor(c.qid),
          tiebreak: tiebreakFor(c.qid),
          menu: !!q.menu,
          text: q.prompt,
          type,
          phase: c.phase || null,
          quote: q.quote || null,
          quotes: q.quotes || null,
          rank: q.rank || null,
          hints: q.hints || null,
          top4: q.top4 || null,
          image: !!q.image,
          choices: type === "choice" ? q.choices : null,
          items: type === "order" ? shownOrder(q, c.qid) : null,
          options: type === "bluff" && c.phase === "pick" ? bluffOptions(c.qid, q).map((o) => o.text) : null,
          need: type === "bluff" ? (q.items || []).length : null,
          each: type === "list" ? Number(q.each) || 100 : null,
          ends: q.ends || null,
          hint: q.hint || null,
        }
      : null,
    ballot: ballotInfo?.open ? { categories: ballotInfo.categories } : null,
    answer: c && revealed ? answerText(q) : null,
    stats: c && revealed ? questionStats(c.qid) : null,
  };
  const json = JSON.stringify(msg);
  if (json === lastSent) return;
  lastSent = json;
  relay.publish(topic + "/s", msg, true);
}
