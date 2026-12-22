# Tabula

Say the mess. The sentence turns into the controls that situation needs, then folds back into one sentence that states the answer.

Live: <!-- LIVE_URL --> (see below once deployed)
Larpathon entry — solo, six-hour sprint, 22 December 2026.

## The idea

Splitting money between people is not a form. Every situation has its own awkward detail: Rohan didn't drink, Priya joined on day three, the rooms aren't the same size. A normal app answers this with a generic split screen and a comment box. Tabula starts from a blank page: you say the mess in one sentence, and the page builds exactly the controls that sentence implies — people to include, who drank, a tip slider, the bar total — then deletes each control the moment that decision is closed. It ends as one settled sentence with the arithmetic in it, not a chat log.

## Why this is not a prompt wrapper

The model does one job: it returns a **control spec** — a small declarative description of people, controls, aggregates and rows. It never computes an answer and never writes UI.

The page then:

- renders real interactive controls from the spec (chips, switches, sliders, amount fields),
- evaluates the maths **locally on every touch** with a small expression engine (`engine.js`, no `eval`, no `Function`), so a slider drag never waits on the network,
- dissolves a control when its decision closes, and can bring it back with one undo (⌘Z or the undo pill),
- prints the settled answer as a sentence whose numbers come from the same expressions as the card, so prose and arithmetic cannot drift.

If the service returns nothing usable, the page says so on screen. It never fakes a result.

## Architecture

```
index.html      one page, no framework, no build step
styles.css      the whole visual system
app.js          spec -> controls, the dissolve, undo, rebuild, voice input
engine.js       tokenizer, parser and evaluator for the spec's expression language
worker.js       Cloudflare Worker: sentence -> control spec (key stays server-side)
test/           node:test suite for the language and both money models
```

The page calls `POST /spec` on the Worker with `{intent}` (and `{previous, values}` when the user adds or corrects something mid-flow). The Worker asks Gemini for JSON, validates it, and retries once with a stricter instruction if the spec is unusable. The key lives in the Worker's environment, never in the page or this repo.

### The spec vocabulary

- **controls**: `number`, `slider`, `people` (multi-select chips), `toggle`, `chips`, each with an optional `done` expression that closes the decision and dissolves the control.
- **aggregates**: `{into, each, op: "sum" | "per", expr}` — `sum` totals an expression over a set (a total of days), `per` evaluates it once for a per-person share.
- **rows**: one line per person, with the amount and the arithmetic in words.
- **answer** / **why**: the settled sentence and the reason it came out that way, both with `{{ expressions }}` for numbers.

The expression language: numbers, `+ - * /`, comparisons, ternary, array literals, and `sum, min, max, abs, round, count, in, has, without, names, fmt, money`.

## Run it

```bash
python3 -m http.server 8080      # then open http://localhost:8080
```

The page needs the spec service. Set it before `app.js` loads:

```html
<script>window.TABULA_SPEC_URL = 'https://your-worker.workers.dev/spec';</script>
```

## Test

```bash
node --test test/engine.test.mjs
```

Covers the parser and evaluator, the formatting, and both money models end to end: the dinner where a non-drinker pays no bar share (rows sum to the bill exactly), and the trip where a late joiner pays for their days (shares sum to the total exactly).

## Limits, honestly

- The maths is exact to two decimal places and evaluated client-side; there is no rounding-up-to-the-paisa reconciliation pass, so a three-way split can differ from the total by a paisa.
- The dissolve is a judgement: a control closes when the user's change settles and the spec's `done` expression is true. Undo restores the last one.
- Voice input uses the browser's speech recognition, so it is Chrome/Edge only; typing always works.
- The spec service is one small free-tier model call per sentence. It can fail, and when it does the page says so instead of inventing controls.

## How it was built

Prototyping, ideation and a large share of the code were done with AI assistance, reviewed and tested against the suite above.
