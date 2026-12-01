# Letterboxd Movie Club Awards: Trivia Night

A team trivia game for the end-of-year gala: a mix of general movie trivia (built from Letterboxd's most popular films) and the club's own year, plus party rounds like Fake Top 4, Nobody Else and a Cine2Nerdle tournament, and an Oscars-style ballot before the trivia starts. Everyone plays on their phone with a room code; there's a generous clock on each question, but no bonus for speed.

The site republishes itself on GitHub Pages whenever you change a file on the `main` branch, usually within a minute.

## How a game works

1. Open the site on your laptop. Press **Turn on play-along** to get a 5-letter room code and a QR code. By default everyone plays for themselves; to play in teams, type team names (one per line, up to 8) and save.
2. Press **📺 Open board** and drag that window onto the TV. It only ever shows what the room should see. Press **F** on it for full screen, and click it once so sound comes out of the TV.
3. Everyone scans the QR code (or goes to the site address with `/play` on the end), types the room code and their name (and picks a team, if there are teams). The lobby on the TV fills up as they join.
4. Pick the game. **Space** moves everything along: round card → question (clock running) → reveal → next question → round standings → next round → final results.

### The Oscars ballot (before the trivia)

While everyone is still eating, press **V** in the lobby (or the **Open ballot** button) and the ballot appears on every phone: one pick per category, one ballot per phone (sending it again replaces it). The TV shows how many have voted. When you're ready, press **R** (**Show results**) and the winners come up on the TV one category at a time, **Space** for the next one; after the last category, Space starts round 1. The categories and nominees live under `ballot` in `games/awards.json`, so change them to whatever you want to hand out awards for.

### Scoring

- A right answer is worth **1,000 points** whenever it's locked in before the clock runs out (90 seconds by default). Wrong answers and no answer are worth 0. (Speed scoring, 1,000 falling to 100 over the clock, still exists behind `SPEED_SCORING` in `js/audience.js` if you ever want it back.)
- Ordering questions give partial credit: each item in the right slot earns a quarter (or a third, or a fifth) of the points.
- **Fake Top 4** (bluff): everyone first writes a film that could be in the member's Top 4. Then the real four and everyone's fakes are shuffled together and everyone picks four. Each real pick earns a quarter of the question's points, and every player who picks your fake earns you **250**. You can't pick your own fake, and if your bluff is really in the Top 4 the phone tells you so and asks for another.
- **Roll Credits** (name as many as you can): every title you type is sent straight away and checked against the list; each new one is worth **100**, however fast. The phone shows what has counted.
- **Nobody Else** (rare answer): a right answer is worth 1,000 divided by the number of players who gave the same answer (1,000 alone, 500 if two of you, 330 for three), minimum 100. Wrong answers are 0.
- A `manual` question (for a tournament played on the TV) lets the host enter where each team finished; it needs teams to be set up.
- With teams, a **team's** score on a question is the **average** of its players' points, so a team of three can beat a team of six, and there's an individual MVP race on the side.
- A round marked **double** counts twice.
- Some questions offer **hints** on the phone (director, lead, year). Players pick whichever hints they want, in any order; each hint opened lowers the most that player can earn on the question by 100.
- A round (or question) with `"manualStart": true` shows the question but holds the clock until the host presses **Space**, so the host can read the reviews aloud first.
- Answers close when the clock runs out, when you press **X**, or when you reveal. If you press Space to reveal while people are still answering and there's time left, the host screen asks for a second press. **U** undoes a reveal and reopens the question with its clock still running.
- With speed scoring on, points start falling only after a 5-second grace period.
- A round with `"practice": true` (the warm-up) runs like any other but its points never count, and it skips the standings.
- If first place is shared after the last round, the host screen says so and Space starts **Sudden Death**: one minute to name as many of this year's club picks as you can. Those points only split the tie; they're never added to totals. If nobody is tied, Space goes straight to the final results.
- The TV shows the top 10 in the standings; everyone sees the full list on their phone, plus where they stand after every reveal.

### Host shortcuts

- **Space / Enter:** next step
- **Backspace:** back a step
- **X:** close answers early · **U:** undo a reveal
- **V:** open or close the ballot (lobby) · **R:** show the ballot results (lobby)
- **0:** leaderboard (on the board too)
- **M:** mute · **B:** open the board · **⚙︎:** back to setup (the game is saved, and **Resume** picks it up)

The game saves itself in the browser, so a refresh or a closed tab won't lose a game in progress. Phones reconnect by themselves. **New room code** opens a fresh room (everyone joins again) and **Reset scores** starts the scoreboard over.

Messages go through free public relays that anyone could listen in on, so the answer is never sent to the phones before it's revealed. Fine for a party, not for anything private.

## The questions

`games/awards.json` holds the rounds. Edit it on github.com with the pencil icon and commit; the site updates on its own. There are seven kinds of question. Multiple choice:

```json
{
  "prompt": "Which pick earned the HIGHEST average club rating?",
  "choices": ["The Truman Show", "Project Hail Mary", "Eternal Sunshine of the Spotless Mind", "The Matrix"],
  "answer": "Project Hail Mary",
  "note": "4.54★ from 14 members."
}
```

Type-in, checked automatically (capitals and punctuation don't matter, longer answers forgive a typo, a surname alone counts for a person, and `accept` lists other right answers). After the reveal the host sees every answer given and can tap one to flip it between right and wrong:

```json
{ "type": "text", "prompt": "Who directed Get Out?", "answer": "Jordan Peele" }
```

Ordering, where players tap the items in order. Each item in the right slot earns a share of the points:

```json
{
  "type": "order",
  "prompt": "Put these Best Picture winners in order of when they won.",
  "items": ["Titanic", "Gladiator", "The Departed", "Parasite"],
  "ends": ["Earliest", "Most recent"],
  "meta": { "Titanic": "1997", "Gladiator": "2000", "The Departed": "2006", "Parasite": "2019" }
}
```

The party rounds:

```json
{ "type": "bluff", "prompt": "tracie220's Letterboxd Top 4…", "items": ["I, Robot", "Now You See Me 2", "Tangled", "Inception"] }
{ "type": "list", "prompt": "Name as many 2026 club picks as you can.", "items": ["Avatar", "…"], "aliases": { "Now You See Me: Now You Don't": ["NYSM3"] }, "each": 100 }
{ "type": "rare", "prompt": "Name a Pixar movie.", "items": ["Toy Story", "…"] }
{ "type": "manual", "prompt": "Tournament placings.", "places": [2000, 1500, 1000, 500] }
```

A bluff question can list `"posters": ["media/top4/tracie220-1.jpg", …]`: poster images for the real films, shown on the TV when the answer is revealed (files that aren't there are skipped). The game file already names `media/top4/<member>-1.jpg` to `-4.jpg` for each Fake Top 4 question.

Any question can carry an `"image": "media/whatever.jpg"` (put the file in `media/`); it shows on the host screen and the TV, and the phones are told to look up. Add a `"reveal": "media/whatever-reveal.jpg"` and that picture replaces it when the answer is shown (The Invisibles uses this to bring the actors back). Set `"skip": true` on any round to leave it out for a night.

| Field | What it does |
| --- | --- |
| `prompt` | The question |
| `choices`, `answer` | Multiple choice: 2 to 4 options and the right one (spelled exactly as in `choices`) |
| `answer`, `accept`, `needs`, `exact` | Type-in: the answer, other accepted answers, words that must all appear, and `exact: true` to turn off the surname shortcut |
| `items`, `ends`, `meta` | Ordering: the items in the right order, labels for the two ends, and a small note shown next to each item after the reveal |
| `note` | Small print shown with the answer |
| `hint` | A line under the question |
| `quote` | A review shown in a quote box |
| `quotes` | Several reviews with star ratings: `[{ "stars": 5, "text": "…" }, { "stars": 0.5, "text": "…" }]`, shown with green Letterboxd-style stars |
| `rank` | The film's place in the Letterboxd Top 500, shown under the question |
| `hints` | Hints players can open on their phone: `[{ "label": "Director", "text": "Bong Joon-ho" }, …]` |
| `manualStart` | `true` holds the clock until the host presses Space (also allowed on a round) |
| `practice` | On a round: `true` makes it a warm-up whose points don't count |
| `tiebreak` | On a round: `true` makes it sudden death, played only when first place is shared |
| `menu` | On a multiple-choice question: `true` shows the choices as a dropdown on phones (for long lists like everyone in the club) |
| `top4` | Four film titles shown as posters |
| `items`, `aliases` | Bluff / list / rare: the accepted answers, and other spellings for each |
| `each` | List: points per correct title (default 100) |
| `places` | Manual: points for 1st, 2nd, 3rd… |
| `image` | A picture shown with the question, from `media/` |

A round has a `title`, a `blurb`, its `questions`, and optionally `time` (seconds per question), `double: true`, and `skip: true` to leave it out for now.

To add another game, copy `awards.json`, add it to `games/index.json`, and it shows up on the start screen.

## Making the True Colors strips

Open `tools/palette.html` on the site (or straight from the repo folder). Drop in a movie file the browser can play, or a batch of screenshots from one film, press **Make strip**, and download the PNG: a timeline of the film's colors, left to right, like [CinePalette](https://cine-palette.vercel.app/). Nothing leaves your computer. Save it as `media/colors-N.png` and point a True Colors question at it.

## Sound cues

Drop MP3s into `sounds/` named `theme.mp3`, `round.mp3`, `think.mp3`, `timesup.mp3`, `reveal.mp3`, `standings.mp3` or `winner.mp3`. Without files, the game uses its own synthesised cues: a brass sting for round cards, a drumroll into the reveal, a buzzer when time runs out, a rising arpeggio for standings, a full fanfare for the winner, a woodblock tick on each of the last ten seconds, and quiet looping "thinking" music during questions (and a lobby theme). Add `tick.mp3` to replace the tick.

## Running it on your own computer

There's no build step. From the repo folder:

```
python3 -m http.server
```

Then open http://localhost:8000.

## Where the data came from

Member ratings and Top 4s were read from the members' public Letterboxd profiles on November 25, 2026, for the 40 films on the club's 2026 list. Members are the accounts tracie220 follows (minus four non-members), plus tracie220. Club averages use every member's rating of a film, whenever it was logged, and member awards only consider people with at least 10 club ratings. Letterboxd average ratings, cast lists and the 5★ / ½★ reviews were read from the public film pages on November 30, 2026.
