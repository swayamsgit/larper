/* Tabula — spec service.
   One job: turn a spoken sentence about a day out into the INGREDIENTS of that day
   (stops with a price, a walk and a duration), plus the controls the day needs.
   The page composes the actual plan locally against the budget and the walking
   limit, so changing a control re-forms the day without another model call.
   Deployed as a Cloudflare Worker; the key lives in its environment, never in the page. */

const MODEL = 'gemini-3.5-flash-lite';

const SYSTEM = `You plan a day out in an Indian city and return its INGREDIENTS as JSON. You do not write the final plan: the app composes the day from your stops against the user's budget and walking limit.

Return JSON only, no prose, no code fences:

{
  "title": "short human title, e.g. Sunday with your parents",
  "intent_echo": "the sentence restated in one short lowercase line",
  "city": "Bengaluru",
  "day": { "start": "09:30", "end": "19:00" },
  "cab": { "per_km": 38, "min_fare": 110 },
  "stops": [
    { "id": "lalbagh", "label": "Lalbagh, the glasshouse side", "cost": 60, "walk_km": 1.1, "minutes": 90, "travel_min": 20, "note": "flat paths, benches every few hundred metres" },
    { "id": "lunch", "label": "Lunch at MTR", "cost": 700, "walk_km": 0.2, "minutes": 60, "travel_min": 15, "note": "sit-down, no queue before 12:30" }
  ],
  "controls": [
    { "var": "budget", "type": "slider", "label": "Budget", "unit": "₹", "value": 3000, "min": 800, "max": 6000, "step": 100, "done": "budget > 0" },
    { "var": "walk", "type": "chips", "label": "Walking limit", "options": [{"value": 1, "label": "under 1 km"}, {"value": 3, "label": "under 3 km"}, {"value": 99, "label": "no limit"}], "value": [1], "done": "count(walk) > 0" },
    { "var": "pace", "type": "toggle", "label": "Slow pace", "value": true, "done": "true" }
  ]
}

THE STOPS ARE THE WHOLE JOB
- 4 to 6 stops that together make a real day, in order, in a real Indian city (use the city the sentence names, otherwise the user's own: Bengaluru).
- Each stop: a specific named place (not "a park", not "lunch somewhere"), an entry or spend cost in rupees (0 for a free stop), the walking it adds in km (0.1 to 2.5), how long it takes in minutes, and travel time from the previous stop.
- Realistic prices: a coffee 180-350, a sit-down lunch for two 700-1600, a museum 50-300, a cab 110-400. A day for two people on 3,000 rupees must be possible.
- walk_km is the walking inside and around that stop. Keep most stops under 1.2 km; one can be 2 km if it is a garden or a market.
- The stops must be genuinely feasible: opening hours plausible, lunch at lunchtime, nothing at 9am that opens at 11.
- If the sentence names a constraint (someone can't walk much, a child, a wheelchair, no spice, a tight budget, a specific area), let the STOPS express it: gentler places, benches, shorter hops, closer neighbourhoods. Do not put the constraint in a comment.
- The day should have one thing worth remembering, not six average ones.

CONTROLS
- Always exactly these three, in this order: budget (slider, value from the sentence if it names one, otherwise a sensible figure for the group), walk (chips with limits in km; default the strictest one if the sentence mentions trouble walking), pace (toggle "Slow pace", true when the sentence suggests it).
- "done" is an expression that closes that control's decision and dissolves it. "true" for the pace switch, "budget > 0" for the slider, "count(walk) > 0" for the chips.

VOICE
The sentence usually arrives from speech recognition: lowercase, no punctuation, sometimes "three thousand rupees" or "3k". Read numbers out of it properly. If the sentence is vague ("something nice on sunday"), choose a specific, good day rather than asking a question.

REBUILD
If "previous" is supplied, the user is changing something mid-flow ("make it cheaper", "dad's knee is bad today", "we'd rather stay south"). Return the whole spec again: keep the stop ids and labels that still belong, change what the new information changes, and make the change visible in the stops — a cheaper day has different places, not the same places with smaller numbers.

Never return an error message or an apology. If the request is not a day out, still return a plausible day and set intent_echo to what you understood.`;

function cors(origin) {
  return {
    'access-control-allow-origin': origin || '*',
    'access-control-allow-methods': 'POST, OPTIONS',
    'access-control-allow-headers': 'content-type',
    'access-control-max-age': '86400',
  };
}

const json = (body, status, origin) =>
  new Response(JSON.stringify(body), { status: status || 200, headers: Object.assign({ 'content-type': 'application/json' }, cors(origin)) });

function parseJson(text) {
  let t = String(text || '').trim();
  t = t.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start === -1 || end === -1) throw new Error('no json object in model output');
  return JSON.parse(t.slice(start, end + 1));
}

function check(spec) {
  const problems = [];
  if (!spec || typeof spec !== 'object') problems.push('not an object');
  if (!Array.isArray(spec.stops) || spec.stops.length < 2) problems.push('fewer than two stops');
  if (!spec.day || !spec.day.start || !spec.day.end) problems.push('no day window');
  (spec.stops || []).forEach((s) => {
    if (!s.label) problems.push('a stop with no label');
    if (typeof s.cost !== 'number') s.cost = Number(s.cost) || 0;
    if (typeof s.walk_km !== 'number') s.walk_km = Number(s.walk_km) || 0;
    if (typeof s.minutes !== 'number') s.minutes = Number(s.minutes) || 60;
  });
  if (!Array.isArray(spec.controls) || !spec.controls.length) problems.push('no controls');
  return problems;
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('origin') || '*';
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(origin) });
    if (request.method !== 'POST') return json({ error: 'POST a sentence' }, 405, origin);

    let body;
    try { body = await request.json(); } catch (e) { return json({ error: 'bad json' }, 400, origin); }
    const intent = String(body.intent || '').slice(0, 600).trim();
    if (!intent) return json({ error: 'no intent' }, 400, origin);

    const userTurn = [
      'The sentence: ' + intent,
      body.previous ? 'The current spec (rebuild it): ' + JSON.stringify(body.previous) : '',
      body.values ? 'Values the user has already set: ' + JSON.stringify(body.values) : '',
    ].filter(Boolean).join('\n\n');

    const url = `https://generativelanguage.googleapis.com/v1beta/models/${env.MODEL || MODEL}:generateContent?key=${env.GEMINI_API_KEY}`;

    let lastErr = 'unknown';
    for (let attempt = 0; attempt < 2; attempt++) {
      const payload = {
        systemInstruction: { parts: [{ text: SYSTEM }] },
        contents: [{ role: 'user', parts: [{ text: userTurn + (attempt ? '\n\nReturn ONLY the JSON object, with 4 to 6 stops and the three controls.' : '') }] }],
        generationConfig: { temperature: 0.5, responseMimeType: 'application/json', maxOutputTokens: 2048 },
      };
      const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
      if (!res.ok) {
        lastErr = 'model http ' + res.status + ' ' + (await res.text()).slice(0, 200);
        continue;
      }
      const data = await res.json();
      const text = (((data.candidates || [])[0] || {}).content || {}).parts?.map((p) => p.text).join('') || '';
      try {
        const spec = parseJson(text);
        const problems = check(spec);
        if (problems.length) { lastErr = 'bad spec: ' + problems.join(', '); continue; }
        return json(spec, 200, origin);
      } catch (e) {
        lastErr = 'parse: ' + e.message;
      }
    }
    return json({ error: 'could not build a day', detail: lastErr }, 502, origin);
  },
};
