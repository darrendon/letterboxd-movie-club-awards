// Sound cues. Everything here is synthesised in the browser with WebAudio, so the
// game has a full set of game-show sounds with no files. Drop MP3s into sounds/
// with the names below to replace any of them. Press "M" during a game to mute.

const SOUND_FILES = {
  theme: "theme.mp3", // title screen and lobby (loops)
  round: "round.mp3", // a round title card
  question: "think.mp3", // while a question is open (loops)
  timesup: "timesup.mp3", // the clock runs out
  reveal: "reveal.mp3", // the answer is revealed
  standings: "standings.mp3", // round standings
  winner: "winner.mp3", // final results
  tick: "tick.mp3", // each of the last ten seconds
};

const LOOPING = new Set(["theme", "question"]);

let current = null; // the <audio> element playing, if any
let loop = null; // the synthesised loop playing, if any: { stop() }
let muted = false;
let ctx = null;
let master = null;
let bus = null; // where new notes connect: the master, or a loop's own gain node
const missing = new Set();

function audioCtx() {
  if (!ctx) {
    ctx = new (window.AudioContext || window.webkitAudioContext)();
    master = ctx.createGain();
    master.gain.value = 0.8;
    master.connect(ctx.destination);
    bus = master;
  }
  if (ctx.state === "suspended") ctx.resume().catch(() => {});
  return ctx;
}

export function playSound(name) {
  stopSound();
  if (muted) return;
  const file = SOUND_FILES[name];
  if (!file || missing.has(name)) {
    synth(name);
    return;
  }
  const audio = new Audio(`sounds/${file}`);
  audio.loop = LOOPING.has(name);
  current = audio;
  audio.addEventListener(
    "error",
    () => {
      missing.add(name);
      if (current === audio) {
        current = null;
        synth(name);
      }
    },
    { once: true }
  );
  audio.play().catch(() => {});
}

// A short cue layered on top of whatever is playing (the countdown tick).
export function playCue(name) {
  if (muted) return;
  const file = SOUND_FILES[name];
  if (file && !missing.has(name)) {
    const audio = new Audio(`sounds/${file}`);
    audio.addEventListener("error", () => missing.add(name), { once: true });
    audio.play().catch(() => {});
    return;
  }
  synth(name);
}

export function stopSound() {
  if (current) {
    current.pause();
    current = null;
  }
  if (loop) {
    loop.stop();
    loop = null;
  }
}

export function toggleMute() {
  muted = !muted;
  if (muted) stopSound();
  return muted;
}

export function isMuted() {
  return muted;
}

// ---------------------------------------------------------------------------
// Synthesised cues
// ---------------------------------------------------------------------------

// One note: type, frequency, start (s from now), length, peak gain, optional detune/filter.
function note(c, { type = "sine", freq, at, len, gain = 0.2, attack = 0.015, release = null, lowpass = null, slideTo = null }) {
  const osc = c.createOscillator();
  const g = c.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, at);
  if (slideTo) osc.frequency.exponentialRampToValueAtTime(slideTo, at + len);
  const rel = release ?? Math.min(0.25, len * 0.5);
  g.gain.setValueAtTime(0.0001, at);
  g.gain.exponentialRampToValueAtTime(gain, at + attack);
  g.gain.setValueAtTime(gain, Math.max(at + attack, at + len - rel));
  g.gain.exponentialRampToValueAtTime(0.0001, at + len);
  let out = g;
  if (lowpass) {
    const f = c.createBiquadFilter();
    f.type = "lowpass";
    f.frequency.value = lowpass;
    f.Q.value = 0.7;
    g.connect(f);
    out = f;
  }
  osc.connect(g);
  out.connect(bus);
  osc.start(at);
  osc.stop(at + len + 0.05);
  return osc;
}

// A short burst of filtered noise (drum hits, the drumroll, the tick).
function noise(c, { at, len, gain = 0.3, bandpass = 1800, q = 1 }) {
  const frames = Math.ceil(c.sampleRate * len);
  const buf = c.createBuffer(1, frames, c.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < frames; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / frames);
  const src = c.createBufferSource();
  src.buffer = buf;
  const f = c.createBiquadFilter();
  f.type = "bandpass";
  f.frequency.value = bandpass;
  f.Q.value = q;
  const g = c.createGain();
  g.gain.setValueAtTime(gain, at);
  g.gain.exponentialRampToValueAtTime(0.0001, at + len);
  src.connect(f).connect(g).connect(bus);
  src.start(at);
  src.stop(at + len + 0.02);
}

// Brass-ish stab: a sawtooth and a square an octave down, through a lowpass.
function brass(c, freq, at, len, gain = 0.16) {
  note(c, { type: "sawtooth", freq, at, len, gain, lowpass: 2200, attack: 0.02 });
  note(c, { type: "square", freq: freq / 2, at, len, gain: gain * 0.35, lowpass: 1200, attack: 0.02 });
  note(c, { type: "sine", freq: freq * 2, at, len: len * 0.6, gain: gain * 0.15, attack: 0.01 });
}

// Soft pad chord (sines with a slight detune).
function pad(c, freqs, at, len, gain = 0.05) {
  for (const f of freqs) {
    note(c, { type: "sine", freq: f, at, len, gain, attack: Math.min(0.6, len / 3), release: Math.min(0.8, len / 2) });
    note(c, { type: "triangle", freq: f * 1.003, at, len, gain: gain * 0.5, attack: Math.min(0.6, len / 3), release: Math.min(0.8, len / 2), lowpass: 1600 });
  }
}

const N = {
  C4: 261.63, D4: 293.66, E4: 329.63, F4: 349.23, G4: 392.0, A4: 440.0, Bb4: 466.16, B4: 493.88,
  C5: 523.25, D5: 587.33, E5: 659.25, F5: 698.46, G5: 783.99, A5: 880.0, Bb5: 932.33, B5: 987.77, C6: 1046.5, E6: 1318.5, G6: 1568.0,
  C3: 130.81, F3: 174.61, G3: 196.0, A3: 220.0, Bb3: 233.08,
};

const CUES = {
  // Round card: a quick rising brass sting with a cymbal shimmer.
  round(c, t) {
    brass(c, N.G4, t, 0.14);
    brass(c, N.C5, t + 0.14, 0.14);
    brass(c, N.E5, t + 0.28, 0.5, 0.18);
    pad(c, [N.C4, N.G4, N.E5], t + 0.28, 1.2, 0.04);
    noise(c, { at: t + 0.28, len: 0.6, gain: 0.08, bandpass: 7000, q: 0.6 });
  },
  // Reveal: an accelerating drumroll that lands on a bright major chord.
  reveal(c, t) {
    let at = t;
    let gap = 0.11;
    while (at < t + 1.1) {
      noise(c, { at, len: 0.05, gain: 0.22, bandpass: 900, q: 1.5 });
      at += gap;
      gap = Math.max(0.035, gap * 0.9);
    }
    const hit = t + 1.15;
    noise(c, { at: hit, len: 0.35, gain: 0.35, bandpass: 400, q: 0.8 });
    noise(c, { at: hit, len: 0.7, gain: 0.1, bandpass: 7000, q: 0.5 });
    brass(c, N.C5, hit, 0.9, 0.14);
    brass(c, N.E5, hit, 0.9, 0.12);
    brass(c, N.G5, hit, 0.9, 0.12);
    note(c, { type: "sine", freq: N.C3, at: hit, len: 0.9, gain: 0.25 });
  },
  // Time's up: a two-note buzzer.
  timesup(c, t) {
    for (const [at, f] of [[0, N.A4], [0.22, N.A4], [0.44, N.F4]]) {
      note(c, { type: "square", freq: f, at: t + at, len: at < 0.4 ? 0.16 : 0.5, gain: 0.1, lowpass: 1500 });
      note(c, { type: "sawtooth", freq: f / 2, at: t + at, len: at < 0.4 ? 0.16 : 0.5, gain: 0.07, lowpass: 900 });
    }
  },
  // Standings: an upward arpeggio over a warm pad.
  standings(c, t) {
    pad(c, [N.F3, N.C4, N.A4], t, 1.8, 0.05);
    [N.F4, N.A4, N.C5, N.F5].forEach((f, i) => note(c, { type: "triangle", freq: f, at: t + i * 0.11, len: 0.5, gain: 0.14, lowpass: 3000 }));
    note(c, { type: "sine", freq: N.A5, at: t + 0.5, len: 0.9, gain: 0.08 });
  },
  // Winner: a proper fanfare, two phrases and a held chord with shimmer.
  winner(c, t) {
    const seq = [
      [N.C5, 0, 0.16], [N.C5, 0.18, 0.16], [N.C5, 0.36, 0.16], [N.E5, 0.54, 0.45],
      [N.D5, 1.05, 0.16], [N.E5, 1.23, 0.16], [N.F5, 1.41, 0.16], [N.G5, 1.59, 0.9],
    ];
    for (const [f, at, len] of seq) brass(c, f, t + at, len, 0.17);
    note(c, { type: "sine", freq: N.C3, at: t, len: 0.5, gain: 0.25 });
    note(c, { type: "sine", freq: N.G3, at: t + 1.05, len: 0.5, gain: 0.22 });
    const hold = t + 2.55;
    noise(c, { at: hold, len: 0.4, gain: 0.3, bandpass: 300, q: 0.8 });
    noise(c, { at: hold, len: 1.6, gain: 0.12, bandpass: 8000, q: 0.4 });
    for (const f of [N.C5, N.E5, N.G5, N.C6]) brass(c, f, hold, 2.2, 0.13);
    pad(c, [N.C4, N.G4, N.E5, N.G5], hold, 3.0, 0.05);
    note(c, { type: "sine", freq: N.C3, at: hold, len: 2.2, gain: 0.3 });
    // Shimmer on top.
    [N.E6, N.G6, N.C6, N.E6, N.G6].forEach((f, i) => note(c, { type: "sine", freq: f, at: hold + 0.3 + i * 0.13, len: 0.5, gain: 0.05 }));
  },
  // Countdown tick: a short woodblock click.
  tick(c, t) {
    noise(c, { at: t, len: 0.04, gain: 0.35, bandpass: 2400, q: 3 });
    note(c, { type: "sine", freq: 1400, at: t, len: 0.05, gain: 0.08, attack: 0.002, slideTo: 900 });
  },
};

// Loops: a function that schedules one bar from time t and returns the bar length.
const LOOPS = {
  // Thinking music: a quiet pulsing two-chord pad with a soft pluck on the beat.
  question(c, t) {
    const bar = 2.4;
    pad(c, [N.A3, N.E4, N.C5], t, bar / 2 + 0.3, 0.035);
    pad(c, [N.F3, N.C4, N.A4], t + bar / 2, bar / 2 + 0.3, 0.035);
    for (let i = 0; i < 8; i++) {
      note(c, { type: "triangle", freq: i % 4 === 0 ? N.A4 : i % 2 ? N.E5 : N.C5, at: t + i * (bar / 8), len: 0.18, gain: 0.035, lowpass: 2500 });
    }
    return bar;
  },
  // Lobby theme: slower, warmer, with a little four-note motif.
  theme(c, t) {
    const bar = 4.8;
    pad(c, [N.C4, N.G4, N.E5], t, bar / 2 + 0.5, 0.04);
    pad(c, [N.A3, N.E4, N.C5], t + bar / 2, bar / 2 + 0.5, 0.04);
    [[N.E5, 0.3], [N.G5, 0.9], [N.D5, 2.7], [N.E5, 3.3]].forEach(([f, at]) => note(c, { type: "sine", freq: f, at: t + at, len: 0.9, gain: 0.05, attack: 0.05 }));
    note(c, { type: "sine", freq: N.C3, at: t, len: 2.0, gain: 0.12 });
    note(c, { type: "sine", freq: N.A3 / 2, at: t + bar / 2, len: 2.0, gain: 0.12 });
    return bar;
  },
};

function synth(name) {
  if (muted) return;
  try {
    const c = audioCtx();
    if (LOOPS[name]) {
      // Each loop gets its own gain node, so stopping it fades the loop without touching the cues.
      const own = c.createGain();
      own.gain.value = 1;
      own.connect(master);
      let next = c.currentTime + 0.05;
      let timer = null;
      const schedule = () => {
        // Keep about two bars queued ahead; WebAudio timing stays exact even if the tab stutters.
        bus = own;
        try {
          while (next < c.currentTime + 2.5) next += LOOPS[name](c, next);
        } finally {
          bus = master;
        }
        timer = setTimeout(schedule, 500);
      };
      schedule();
      loop = {
        stop() {
          clearTimeout(timer);
          own.gain.setTargetAtTime(0, c.currentTime, 0.08);
          setTimeout(() => own.disconnect(), 1500);
        },
      };
      return;
    }
    const cue = CUES[name];
    if (cue) cue(c, c.currentTime + 0.02);
  } catch {
    // No audio available; ignore.
  }
}
