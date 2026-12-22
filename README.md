# Larper

One messy sentence about your day, and the page builds the day: a timeline of stops, a budget dial and a walking limit that came out of the sentence. Change the sentence, or move a control, and the day re-forms.

Live: https://swayamsgit.github.io/larper/
Repo: https://github.com/swayamsgit/larper

## Run it locally

Any static server from the repo root, for example:

```
python3 -m http.server 8000
```

then open http://localhost:8000/. The `index.html` at the root is the built file; the sources are `app.js`, `engine.js` and `styles.css`.

## The files that matter

- `app.js` — the interface, and the local composition of the day: stops are walked in order against the walking limit, the budget and the day window.
- `engine.js` — a hand-written tokenizer, parser and evaluator for the control expressions (`budget > 0`, `count(walk) > 0`). No `eval`, no `Function`.
- `worker.js` — the spec service, a Cloudflare Worker. Turns the sentence into stops with prices, walking distances and durations, plus the controls the day needs.
- `styles.css` — all of the styling.

## Build

```
node tools/bundle.mjs https://tabula.swayamsdeep444.workers.dev/spec
```

Writes `dist/index.html`: CSS inlined, `engine.js` and `app.js` concatenated into one module. That built file is the `index.html` committed at the root, and it is what GitHub Pages serves. Rebuild and commit it after changing any source file.

## Tests

```
node --test test/engine.test.mjs
```

12 tests over the expression engine.

## Hosting

- The page is GitHub Pages, `main` branch, repo root.
- The spec service is a Cloudflare Worker (`wrangler.toml`). The Gemini API key is a Worker secret named `GEMINI_API_KEY` and is never in the page.

## What is generated, and what is not

Places, prices and opening hours come from the model at request time. They are not checked against any venue database, so treat them as plausible rather than verified. The arithmetic, the constraints and the layout are local and deterministic.

If the spec service fails or takes longer than 16 seconds, the page composes a day from a fixed list of 29 stops across four cities (Bengaluru, Bhubaneswar, Mumbai, Delhi) so that it still works. When that happens, one quiet line under the day says it was composed from the built-in list rather than generated.
