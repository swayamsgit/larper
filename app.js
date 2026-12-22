import { evalExpr, template, fmt, money, num } from './engine.js';

/* Where the day comes from. The model runs behind a small proxy so the key never
   ships in this page. Everything after the spec arrives is local: the day is
   composed here, on every touch, against the budget and the walking limit. */
const SPEC_URL = window.TABULA_SPEC_URL || 'https://tabula-spec.workers.dev/spec';

const $ = (s, r = document) => r.querySelector(s);
const el = (tag, cls, txt) => { const n = document.createElement(tag); if (cls) n.className = cls; if (txt != null) n.textContent = txt; return n; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const state = { spec: null, values: {}, dissolved: [], undo: [], timers: {}, busy: false, intent: '', lastPlan: null };

/* ---------------- time ---------------- */

const toMin = (hhmm) => {
  const m = /^(\d{1,2}):?(\d{2})$/.exec(String(hhmm || '').trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};
const hhmm = (min) => {
  const h = Math.floor(min / 60) % 24;
  const m = Math.round(min % 60);
  const ampm = h >= 12 ? 'pm' : 'am';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return m === 0 ? `${h12}${ampm}` : `${h12}:${String(m).padStart(2, '0')}${ampm}`;
};

/* ---------------- the day: budget and walking limit compose the plan ----------------
   The model supplies the ingredients (stops with a cost, a walk and a duration).
   The composition is local, so moving the budget re-forms the day instantly. */

function computePlan() {
  const spec = state.spec || {};
  const stops = Array.isArray(spec.stops) ? spec.stops : [];
  const budget = num(state.values.budget ?? (spec.budget && spec.budget.value) ?? 0);
  const walkArr = state.values.walk;
  const limit = Array.isArray(walkArr) && walkArr.length ? num(walkArr[0]) : 99;
  const slow = !!state.values.pace;

  const dayStart = toMin(spec.day && spec.day.start) ?? 9 * 60;
  const dayEnd = toMin(spec.day && spec.day.end) ?? 19 * 60;
  const cab = spec.cab || { per_km: 35, min_fare: 90 };

  let spent = 0;
  let walked = 0;
  let cursor = dayStart;
  const blocks = [];
  const dropped = [];
  const notes = { cabs: [], dropped: [], tight: false };

  stops.forEach((s) => {
    const cost = num(s.cost);
    const walkKm = num(s.walk_km);
    const minutes = num(s.minutes) + (slow ? 20 : 0);
    const travel = num(s.travel_min) || 15;

    let byCab = false;
    let cabCost = 0;
    if (walkKm > 0 && walked + walkKm > limit + 0.001) {
      cabCost = Math.max(num(cab.min_fare) || 90, Math.round((walkKm * num(cab.per_km)) / 10) * 10);
      byCab = true;
    }

    const total = cost + cabCost;
    if (spent + total > budget + 0.001) {
      dropped.push({ stop: s, reason: 'budget' });
      notes.dropped.push({ label: s.label, over: Math.round(spent + total - budget), cost: Math.round(total) });
      return;
    }

    const start = cursor + (blocks.length ? travel : 0);
    const end = start + minutes;
    if (end > dayEnd) {
      dropped.push({ stop: s, reason: 'time' });
      notes.dropped.push({ label: s.label, over: 0, cost: Math.round(total), time: true });
      return;
    }

    spent += total;
    if (!byCab) walked += walkKm;
    if (byCab) notes.cabs.push({ label: s.label, cabCost, walkKm });
    cursor = end;
    blocks.push({ stop: s, start, end, cost, cabCost, byCab, walkKm, minutes });
  });

  const lanes = assignLanes(blocks);
  return { blocks, dropped, spent, walked, budget, limit, slow, dayStart, dayEnd, notes, lanes, left: budget - spent };
}

function assignLanes(blocks) {
  const lanes = [];
  const out = [];
  blocks.forEach((b) => {
    let lane = lanes.findIndex((end) => end <= b.start);
    if (lane === -1) { lane = lanes.length; lanes.push(0); }
    lanes[lane] = b.end;
    out.push({ lane, block: b });
  });
  return { byId: out, count: Math.max(1, lanes.length) };
}

/* the line that says why the day looks like this: one strong sentence, then the detail */
function whyParts(p) {
  const bits = [];
  p.notes.cabs.forEach((c) => bits.push(`a cab to ${c.label} (${money(c.cabCost)}) instead of ${c.walkKm} km on foot`));
  const budgetDrop = p.notes.dropped.filter((d) => !d.time);
  const timeDrop = p.notes.dropped.filter((d) => d.time);
  budgetDrop.forEach((d) => bits.push(`${d.label} is out — it needed ${money(d.cost)} you don't have`));
  timeDrop.forEach((d) => bits.push(`${d.label} is out — it ran past the end of the day`));

  const cap = (t) => t.charAt(0).toUpperCase() + t.slice(1);
  const head = bits.length ? cap(bits[0]) + '.' : `Everything fits in ${money(p.budget)}.`;
  const rest = bits.slice(1);
  const detail = [
    rest.length ? cap(rest.join('; ')) + '.' : '',
    `${money(p.spent)} of ${money(p.budget)}`,
    p.limit < 90 ? `${p.walked.toFixed(1)} km on foot` : '',
  ].filter(Boolean).join(' · ');
  return { head, detail: detail ? '\u00a0\u00a0' + detail : '' };
}

function whyLine(p) { const w = whyParts(p); return w.head + ' ' + w.detail; }

/* ---------------- rendering: the day ---------------- */

function renderPlan(animate) {
  const p = computePlan();
  state.lastPlan = p;
  const spec = state.spec || {};
  const host = $('#rail');
  host.textContent = '';
  host.hidden = false;
  $('#plan').hidden = false;

  // masthead: something to look at before the schedule
  const mh = $('#masthead');
  mh.textContent = '';
  mh.appendChild(el('h1', 'mh-title', spec.title || 'The day'));
  const meta = el('div', 'mh-meta');
  const bits = [
    money(p.budget),
    spec.city ? spec.city : '',
    `${hhmm(p.dayStart)} – ${hhmm(p.dayEnd)}`,
    `${p.blocks.length} ${p.blocks.length === 1 ? 'stop' : 'stops'}`,
  ].filter(Boolean);
  bits.forEach((b, i) => {
    const s = el('span', '', b);
    if (i === 0) s.className = 'lead';
    meta.appendChild(s);
  });
  mh.appendChild(meta);

  const span = Math.max(60, p.dayEnd - p.dayStart);
  const pct = (min) => ((min - p.dayStart) / span) * 100;

  // the journey: one line through the day, a dot at every stop
  const route = el('div', 'route');
  route.style.height = '186px';
  host.appendChild(route);

  const line = el('div', 'journey');
  route.appendChild(line);

  p.lanes.byId.forEach(({ block }, i) => {
    const x = pct(block.start);
    const dot = el('div', 'stopdot' + (block.byCab ? ' cab' : ''));
    dot.style.left = x + '%';
    route.appendChild(dot);

    const b = el('article', 'stop' + (block.byCab ? ' cab' : ''));
    b.style.left = x + '%';
    b.appendChild(el('div', 'bt', hhmm(block.start)));
    b.appendChild(el('div', 'bn', block.stop.label));
    const meta2 = el('div', 'bm');
    meta2.textContent = [
      block.stop.cost ? money(block.cost) : 'free',
      block.byCab ? `cab ${money(block.cabCost)}` : (block.walkKm ? block.walkKm + ' km' : null),
    ].filter(Boolean).join(' · ');
    b.appendChild(meta2);
    if (animate) b.classList.add('enter');
    route.appendChild(b);
    if (animate) requestAnimationFrame(() => requestAnimationFrame(() => b.classList.remove('enter')));

    // the hop that got us here
    if (i > 0) {
      const prev = p.lanes.byId[i - 1].block;
      const gapMid = (pct(prev.end) + x) / 2;
      const hop = el('div', 'hop');
      hop.style.left = gapMid + '%';
      hop.textContent = [block.stop.travel_min ? block.stop.travel_min + ' min' : '', block.byCab ? 'cab' : ''].filter(Boolean).join(' · ');
      route.appendChild(hop);
    }
  });

  if (p.dropped.length) {
    const cut = el('div', 'cutline');
    cut.textContent = 'cut: ' + p.dropped.map((d) => d.stop.label + (d.reason === 'budget' ? ' (budget)' : ' (time)')).join(', ');
    host.appendChild(cut);
  }

  const why = $('#why');
  const parts = whyParts(p);
  why.hidden = false;
  why.innerHTML = '';
  why.appendChild(el('div', 'whyhead', parts.head));
  why.appendChild(el('div', 'whydetail', parts.detail));
  why.classList.remove('flash');
  requestAnimationFrame(() => why.classList.add('flash'));
}

/* ---------------- controls ---------------- */

function renderControls() {
  const host = $('#controls');
  host.textContent = '';
  host.hidden = false;
  state.dissolved = [];
  state.undo = [];
  $('#undo').hidden = true;

  (state.spec.controls || []).forEach((c, i) => {
    const g = groupNode(c);
    g.dataset.var = c.var;
    g.dataset.index = String(i);
    g.style.transitionDelay = (i * 70) + 'ms';
    g.classList.add('enter');
    host.appendChild(g);
    requestAnimationFrame(() => requestAnimationFrame(() => {
      g.classList.remove('enter');
      g.style.transitionDelay = '';
    }));
  });
}

function groupNode(c) {
  const g = el('div', 'grp');
  g.appendChild(el('div', 'glabel', c.label || c.var));
  const row = el('div', 'row');
  g.appendChild(row);

  if (c.type === 'chips') {
    const opts = (c.options || []).map((o) => (typeof o === 'string' ? { value: o, label: o } : o));
    opts.forEach((o) => {
      const b = el('button', 'pill', o.label);
      b.type = 'button';
      b.setAttribute('aria-pressed', String((state.values[c.var] || []).indexOf(o.value) !== -1));
      b.onclick = () => {
        state.values[c.var] = [o.value];
        row.querySelectorAll('.pill').forEach((n) => n.setAttribute('aria-pressed', 'false'));
        b.setAttribute('aria-pressed', 'true');
        renderPlan(true);
        touch(c);
      };
      row.appendChild(b);
    });
    return g;
  }

  if (c.type === 'toggle') {
    const t = el('button', 'switch');
    t.type = 'button';
    t.setAttribute('aria-pressed', String(!!state.values[c.var]));
    t.onclick = () => {
      state.values[c.var] = !state.values[c.var];
      t.setAttribute('aria-pressed', String(!!state.values[c.var]));
      renderPlan(true);
      touch(c);
    };
    row.appendChild(t);
    return g;
  }

  if (c.type === 'number') {
    const wrap = el('div', 'amount');
    if (c.unit) wrap.appendChild(el('span', 'u', c.unit));
    const input = el('input');
    input.type = 'text';
    input.inputMode = 'decimal';
    input.value = String(state.values[c.var] ?? '');
    input.size = Math.max(4, input.value.length);
    input.setAttribute('aria-label', c.label || c.var);
    input.oninput = () => {
      const raw = input.value.replace(/[^0-9.]/g, '');
      state.values[c.var] = raw === '' ? 0 : parseFloat(raw);
      input.size = Math.max(4, raw.length || 1);
      renderPlan(true);
      touch(c, 1200);
    };
    input.onblur = () => { input.value = String(state.values[c.var] ?? 0); };
    wrap.appendChild(input);
    row.appendChild(wrap);
    return g;
  }

  // slider: the budget dial
  const wrap = el('div', 'sliderwrap');
  const input = el('input');
  input.type = 'range';
  input.min = String(c.min ?? 0);
  input.max = String(c.max ?? 10000);
  input.step = String(c.step ?? 100);
  input.value = String(state.values[c.var] ?? c.min ?? 0);
  input.setAttribute('aria-label', c.label || c.var);
  const out = el('div', 'amount big');
  const val = document.createTextNode(fmt(state.values[c.var] ?? 0));
  out.appendChild(val);
  if (c.unit) out.appendChild(el('span', 'u', c.unit));
  input.oninput = () => {
    state.values[c.var] = parseFloat(input.value);
    val.nodeValue = fmt(state.values[c.var]);
    renderPlan(true);
    touch(c, 1100);
  };
  wrap.appendChild(input);
  wrap.appendChild(out);
  row.appendChild(wrap);
  return g;
}

/* ---------------- dissolve + undo ---------------- */

function touch(c, delay) {
  clearTimeout(state.timers[c.var]);
  state.timers[c.var] = setTimeout(() => {
    const done = c.done ? evalExpr(c.done, env(), true) : true;
    if (done) dissolve(c);
  }, delay === undefined ? 1100 : delay);
}

function dissolve(c) {
  if (state.dissolved.indexOf(c.var) !== -1) return;
  const node = document.querySelector(`.grp[data-var="${c.var}"]`);
  if (!node) return;
  state.dissolved.push(c.var);
  state.undo.push({ var: c.var, index: Number(node.dataset.index) });
  node.classList.add('gone');
  setTimeout(() => { node.remove(); if (allDone()) settle(); }, 420);
  $('#undo').hidden = false;
  $('#undolabel').textContent = 'undo — bring back ' + (c.label || c.var).toLowerCase();
}

const allDone = () => {
  const controls = state.spec.controls || [];
  return controls.length > 0 && state.dissolved.length === controls.length;
};

function undoLast() {
  const last = state.undo.pop();
  if (!last) return;
  state.dissolved = state.dissolved.filter((v) => v !== last.var);
  $('#answer').hidden = true;
  $('#answer').textContent = '';
  $('#controls').hidden = false;
  const c = (state.spec.controls || []).find((x) => x.var === last.var);
  if (!c) return;
  const node = groupNode(c);
  node.dataset.var = c.var;
  node.dataset.index = String(last.index);
  node.classList.add('gone');
  const host = $('#controls');
  const after = Array.from(host.children).find((s) => Number(s.dataset.index) > last.index);
  host.insertBefore(node, after || null);
  requestAnimationFrame(() => requestAnimationFrame(() => node.classList.remove('gone')));
  if (state.undo.length) {
    const prev = (state.spec.controls || []).find((x) => x.var === state.undo[state.undo.length - 1].var);
    $('#undolabel').textContent = 'undo — bring back ' + ((prev && prev.label) || '').toLowerCase();
  } else $('#undo').hidden = true;
}

/* ---------------- the settled day ---------------- */

function settle() {
  const p = state.lastPlan || computePlan();
  const host = $('#answer');
  host.textContent = '';

  const names = p.blocks.map((b) => `${b.stop.label} at ${hhmm(b.start)}`);
  const sentence = names.length
    ? `${names.slice(0, -1).join(', ')}${names.length > 1 ? ' and ' : ''}${names[names.length - 1]}.`
    : 'Nothing fits that budget.';

  const p1 = el('div', 'atext');
  p1.innerHTML = `${sentence.replace(/(₹[\d,]+)/g, '<span class="n">$1</span>')} <span class="sub">${money(p.spent)} of ${money(p.budget)}${p.limit < 90 ? `, ${p.walked.toFixed(1)} km on foot` : ''}.</span>`;
  host.appendChild(p1);

  const why = el('div', 'why');
  const wp = whyParts(p);
  why.appendChild(el('div', 'whyhead', wp.head));
  why.appendChild(el('div', 'whydetail', wp.detail));
  host.appendChild(why);

  const math = el('div', 'math');
  p.blocks.forEach((b) => {
    const d = el('div');
    const left = el('span');
    left.textContent = `${b.stop.label} · ${hhmm(b.start)}–${hhmm(b.end)}`;
    const right = el('span');
    right.textContent = [b.cost ? money(b.cost) : 'free', b.byCab ? `cab ${money(b.cabCost)}` : (b.walkKm ? b.walkKm + ' km' : '')].filter(Boolean).join(' · ');
    d.appendChild(left); d.appendChild(right);
    math.appendChild(d);
  });
  host.appendChild(math);

  const again = el('button', 'again', 'start over');
  again.type = 'button';
  again.onclick = () => reset();
  host.appendChild(again);

  host.hidden = false;
  $('#more').focus();
  speak(`${money(p.spent)} of ${money(p.budget)}. ${whyLine(p)}`);
}

/* ---------------- local composer ----------------
   The spec service is the rich path. This is the floor under it: a real,
   deterministic day built from the sentence when the service is unreachable
   or slow. Same shape as the service, so the page composes it identically. */

const NUMWORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, fifteen: 15, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };

function readBudget(t) {
  const rupee = t.match(/(?:₹|rs\.?\s*)?(\d[\d,]{2,6})\s*(?:rupees|bucks|rs|inr)?/);
  const k = t.match(/(\d+(?:\.\d+)?)\s*k\b/);
  const words = t.match(/(one|two|three|four|five|six|seven|eight|nine|ten|twelve|fifteen|twenty)\s*(?:thousand|k)\b/);
  if (k) return Math.round(parseFloat(k[1]) * 1000);
  if (words) return NUMWORDS[words[1]] * 1000;
  if (rupee) {
    const n = parseInt(rupee[1].replace(/,/g, ''), 10);
    if (n >= 500) return n;
  }
  const two = t.match(/(two|three|four|five)\s*(?:hundred)\b/);
  if (two) return NUMWORDS[two[1]] * 100;
  return 0;
}

function readParty(t) {
  if (/\bmy parents\b|\bwith parents\b|\bparents\b/.test(t)) return 3;
  if (/\bfamily\b|\bkids\b|\bchildren\b/.test(t)) return 4;
  if (/\bwife\b|\bhusband\b|\bpartner\b|\bgirlfriend\b|\bboyfriend\b/.test(t)) return 2;
  if (/\bfriends\b|\bcousins\b|\bgang\b/.test(t)) return 4;
  if (/\balone\b|\bsolo\b|\bmyself\b/.test(t)) return 1;
  return 2;
}

const CITY_SETS = {
  bengaluru: { city: 'Bengaluru', cab: { per_km: 38, min_fare: 110 }, stops: [
    { id: 'cubbon', label: 'Cubbon Park, the bamboo grove side', cost: 0, walk_km: 0.4, minutes: 70, travel_min: 0, note: 'dropped at the gate, flat paths, benches every few hundred metres', gentle: true },
    { id: 'breakfast', label: 'Breakfast at Airlines Hotel', cost: 450, walk_km: 0.1, minutes: 55, travel_min: 10, note: 'car service under the trees, you sit straight down', gentle: true },
    { id: 'museum', label: 'Visvesvaraya Industrial and Technological Museum', cost: 170, walk_km: 0.6, minutes: 85, travel_min: 12, note: 'lifts and seats on every floor', gentle: true },
    { id: 'lunch', label: 'Lunch at Koshy\u2019s on St Mark\u2019s Road', cost: 900, walk_km: 0.1, minutes: 60, travel_min: 15, note: 'old dining room, quiet before one', gentle: true },
    { id: 'palace', label: 'Bangalore Palace', cost: 460, walk_km: 1.1, minutes: 75, travel_min: 20, note: 'the ground floor is flat, the upper rooms are stairs' },
    { id: 'ngma', label: 'NGMA, the old gallery rooms', cost: 40, walk_km: 0.5, minutes: 60, travel_min: 15, note: 'quiet rooms with seats throughout', gentle: true },
    { id: 'lalbagh', label: 'Lalbagh, the glasshouse side', cost: 60, walk_km: 1.4, minutes: 80, travel_min: 18, note: 'paved loop, the rock has steps' },
    { id: 'coffee', label: 'Coffee at Third Wave, Church Street', cost: 400, walk_km: 0.2, minutes: 45, travel_min: 12, note: 'cool inside, cushioned seating', gentle: true },
  ] },
  bhubaneswar: { city: 'Bhubaneswar', cab: { per_km: 32, min_fare: 90 }, stops: [
    { id: 'ekamra', label: 'Ekamra Kanan botanical garden', cost: 0, walk_km: 0.5, minutes: 60, travel_min: 0, note: 'flat loop, shaded benches the whole way', gentle: true },
    { id: 'breakfast', label: 'Breakfast near Master Canteen', cost: 300, walk_km: 0.1, minutes: 45, travel_min: 12, note: 'sit-down, no queue before nine', gentle: true },
    { id: 'museum', label: 'Odisha State Museum', cost: 40, walk_km: 0.6, minutes: 75, travel_min: 12, note: 'ramp at the main hall, benches inside', gentle: true },
    { id: 'lunch', label: 'Lunch at Dalma, Saheed Nagar', cost: 600, walk_km: 0.1, minutes: 60, travel_min: 15, note: 'ground floor seating, mild thali on request', gentle: true },
    { id: 'lingaraj', label: 'Lingaraj temple, the outer courtyard', cost: 0, walk_km: 1.0, minutes: 55, travel_min: 18, note: 'stone steps at the gate, courtyard is flat' },
    { id: 'khandagiri', label: 'Khandagiri caves', cost: 50, walk_km: 1.8, minutes: 70, travel_min: 25, note: 'a climb to the cells, not for a bad knee' },
    { id: 'coffee', label: 'Coffee at a bakery in Saheed Nagar', cost: 300, walk_km: 0.2, minutes: 40, travel_min: 12, note: 'cool inside, seats by the window', gentle: true },
  ] },
  mumbai: { city: 'Mumbai', cab: { per_km: 42, min_fare: 130 }, stops: [
    { id: 'gateway', label: 'Gateway of India, the promenade end', cost: 0, walk_km: 0.5, minutes: 50, travel_min: 0, note: 'flat sea wall, benches along the rail', gentle: true },
    { id: 'breakfast', label: 'Breakfast at Kala Ghoda Cafe', cost: 600, walk_km: 0.1, minutes: 50, travel_min: 12, note: 'sit-down, quiet before ten', gentle: true },
    { id: 'museum', label: 'Chhatrapati Shivaji Maharaj Vastu Sangrahalaya', cost: 200, walk_km: 0.7, minutes: 80, travel_min: 10, note: 'ramp at the entrance, seats in every gallery', gentle: true },
    { id: 'lunch', label: 'Lunch at Britannia, Ballard Estate', cost: 900, walk_km: 0.1, minutes: 60, travel_min: 15, note: 'tables on the ground floor, go before one', gentle: true },
    { id: 'marine', label: 'Marine Drive, the sit-down sea wall', cost: 0, walk_km: 0.8, minutes: 50, travel_min: 20, note: 'flat pavement, sit on the wall' },
    { id: 'coffee', label: 'Coffee at Kala Ghoda', cost: 400, walk_km: 0.2, minutes: 40, travel_min: 15, note: 'cool inside', gentle: true },
  ] },
  delhi: { city: 'Delhi', cab: { per_km: 30, min_fare: 100 }, stops: [
    { id: 'lodhi', label: 'Lodhi Garden, the north gate', cost: 0, walk_km: 0.6, minutes: 60, travel_min: 0, note: 'flat gravel paths, benches under the trees', gentle: true },
    { id: 'breakfast', label: 'Breakfast at the India Coffee House, Connaught Place', cost: 400, walk_km: 0.1, minutes: 45, travel_min: 12, note: 'sit-down, no stairs', gentle: true },
    { id: 'museum', label: 'National Museum, Janpath', cost: 150, walk_km: 0.7, minutes: 85, travel_min: 12, note: 'lifts, seats in every gallery', gentle: true },
    { id: 'lunch', label: 'Lunch at Moti Mahal, Daryaganj', cost: 900, walk_km: 0.1, minutes: 60, travel_min: 18, note: 'air-conditioned ground floor', gentle: true },
    { id: 'humayun', label: 'Humayun\u2019s tomb gardens', cost: 300, walk_km: 1.3, minutes: 70, travel_min: 20, note: 'paved forecourt, the tomb itself has steps' },
    { id: 'coffee', label: 'Coffee at Khan Market', cost: 450, walk_km: 0.2, minutes: 40, travel_min: 15, note: 'cool inside', gentle: true },
  ] },
};

function pickCity(t) {
  if (/bhubaneswar|bbsr/.test(t)) return CITY_SETS.bhubaneswar;
  if (/mumbai|bombay/.test(t)) return CITY_SETS.mumbai;
  if (/delhi|ncr|gurgaon|noida/.test(t)) return CITY_SETS.delhi;
  return CITY_SETS.bengaluru;
}

function localSpec(intent, previous) {
  const t = String(intent || '').toLowerCase();
  const set = pickCity(t);
  const party = readParty(t);
  const gentle = /can\u2019?t walk|can'?t walk|knee|wheelchair|walk much|elder|old|tired|slow/.test(t);
  const stated = readBudget(t);
  const budget = stated || (party >= 3 ? 3000 : 2000);

  const scale = Math.max(1, party / 2);
  const pool = set.stops.map((s) => Object.assign({}, s, {
    cost: Math.round((s.cost * scale) / 10) * 10,
    gentle: !!s.gentle,
  }));
  const prefer = gentle ? pool.filter((s) => s.gentle).concat(pool.filter((s) => !s.gentle)) : pool;

  const stops = [];
  let running = 0;
  const cab = set.cab;
  for (const s of prefer) {
    const cabCost = s.travel_min ? Math.max(cab.min_fare, Math.round((1.5 * cab.per_km) / 10) * 10) : 0;
    if (running + s.cost + cabCost > budget) continue;
    running += s.cost + cabCost;
    stops.push({ id: s.id, label: s.label, cost: s.cost, walk_km: s.walk_km, minutes: s.minutes, travel_min: s.travel_min, note: s.note });
    if (stops.length === 5) break;
  }
  if (stops.length < 3) {
    const cheap = pool.filter((s) => s.cost === 0).slice(0, 3);
    cheap.forEach((s) => {
      if (stops.length < 3) stops.push({ id: s.id, label: s.label, cost: s.cost, walk_km: s.walk_km, minutes: s.minutes, travel_min: s.travel_min, note: s.note });
    });
  }
  stops.sort((a, b) => (set.stops.findIndex((x) => x.id === a.id)) - (set.stops.findIndex((x) => x.id === b.id)));

  const title = party >= 3 ? (gentle ? 'An easy day out with your parents' : 'A day out with your parents')
    : party === 1 ? 'A day out on your own' : 'A day out together';

  return {
    title,
    intent_echo: t.replace(/\s+/g, ' ').trim(),
    city: set.city,
    day: { start: '10:00', end: '18:30' },
    cab,
    stops,
    controls: [
      { var: 'budget', type: 'slider', label: 'Budget', unit: '\u20b9', value: budget, min: 800, max: Math.max(6000, Math.round(budget * 1.6 / 100) * 100), step: 100, done: 'budget > 0' },
      { var: 'walk', type: 'chips', label: 'Walking limit', options: [{ value: 1, label: 'under 1 km' }, { value: 3, label: 'under 3 km' }, { value: 99, label: 'no limit' }], value: [gentle ? 1 : 3], done: 'count(walk) > 0' },
      { value: true, var: 'pace', type: 'toggle', label: 'Slow pace', done: 'true' },
    ],
  };
}

/* ---------------- model ---------------- */

async function askModel(intent, previous) {
  const body = { intent };
  if (previous) { body.previous = previous; body.values = state.values; }
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 16000);
  let res;
  try {
    res = await fetch(SPEC_URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: ctl.signal });
  } finally { clearTimeout(timer); }
  if (!res.ok) throw new Error('spec service said ' + res.status);
  const data = await res.json();
  if (!data || !Array.isArray(data.stops) || !data.stops.length) throw new Error('no usable day');
  return data;
}

function normalise(spec) {
  if (!Array.isArray(spec.stops)) spec.stops = [];
  if (!spec.day) spec.day = { start: '09:00', end: '19:00' };
  spec.stops = spec.stops.slice(0, 8).map((s, i) => ({
    id: s.id || 's' + i,
    label: String(s.label || 'Stop ' + (i + 1)),
    cost: Math.max(0, num(s.cost)),
    walk_km: Math.max(0, num(s.walk_km)),
    minutes: Math.max(15, num(s.minutes) || 60),
    travel_min: Math.max(0, num(s.travel_min) || 15),
    note: s.note || '',
  }));
  if (!Array.isArray(spec.controls)) spec.controls = [];
  spec.controls.forEach((c) => {
    if (c.type === 'slider' && typeof c.value !== 'number') c.value = num(c.min) || 0;
    if (c.type === 'chips' && !Array.isArray(c.value)) c.value = c.options && c.options.length ? [c.options[0].value ?? c.options[0]] : [];
    if (c.type === 'toggle') c.value = !!c.value;
    if (c.type === 'number' && typeof c.value !== 'number') c.value = 0;
  });
  return spec;
}

function initValues(spec, previous) {
  const v = {};
  (spec.controls || []).forEach((c) => {
    const prev = previous ? previous[c.var] : undefined;
    v[c.var] = prev !== undefined && Array.isArray(prev) === Array.isArray(c.value) ? prev : c.value;
  });
  state.values = v;
}

function showThinking(text) {
  const host = $('#controls');
  host.hidden = false;
  const t = el('div', 'thinking');
  t.innerHTML = '<i></i><i></i><i></i>';
  t.appendChild(document.createTextNode(' ' + text));
  host.appendChild(t);
  return t;
}

async function buildSpec(intent, previous) {
  const host = $('#controls');
  const prior = previous ? Object.assign({}, state.values) : null;
  const thinking = showThinking(previous ? 're-forming the day' : 'laying out the day');
  if (previous) { host.style.opacity = '.35'; }

  try {
    let raw;
    try { raw = await askModel(intent, previous); }
    catch (e) { console.warn('spec service unavailable, composing locally', e); raw = localSpec(intent, previous); }
    const spec = normalise(raw);
    state.spec = spec;
    initValues(spec, prior);
    thinking.remove();
    renderPlan(false);
    renderControls();
    $('#echo').hidden = false;
    $('#echo').textContent = '';
    $('#echo').appendChild(document.createTextNode(spec.intent_echo || intent));
    $('#moreform').hidden = false;
    pillLabel();
    document.body.classList.add('built');
  } catch (err) {
    thinking.remove();
    host.style.opacity = '';
    const fail = el('div', 'fail');
    fail.appendChild(el('b', '', "Couldn't turn that into a day."));
    fail.appendChild(document.createTextNode('The spec service did not return a day I can draw, so the page stays empty. Nothing was faked in its place.'));
    const retry = el('button', '', 'try that again');
    retry.type = 'button';
    retry.onclick = () => { fail.remove(); buildSpec(intent, previous); };
    fail.appendChild(retry);
    host.appendChild(fail);
    console.warn(err);
  } finally {
    host.style.opacity = '';
    state.busy = false;
  }
}

/* ---------------- sentence ---------------- */

function typeSentence(text) {
  const host = $('#sentence');
  host.textContent = '';
  String(text).trim().split(/\s+/).filter(Boolean).forEach((w, i) => {
    const s = el('span', 'w', w);
    s.style.setProperty('--d', (i * 42) + 'ms');
    host.appendChild(s);
    host.appendChild(document.createTextNode(' '));
  });
  host.hidden = false;
  $('#intent').style.opacity = '0';
  $('#hint').style.opacity = '0';
}

async function start(text) {
  if (state.busy) return;
  state.busy = true;
  state.intent = text;

  if (!state.spec) {
    typeSentence(text);
    const words = document.querySelectorAll('#sentence .w').length;
    requestAnimationFrame(() => document.querySelectorAll('#sentence .w').forEach((w) => w.classList.add('struck')));
    await sleep(words * 42 + 380);
    $('#sentence').classList.add('leaving');
    $('#hero').style.display = 'none';
    $('#echo').hidden = false;
    $('#echo').textContent = '';
    $('#echo').appendChild(document.createTextNode(text));
    await sleep(200);
    await buildSpec(text, null);
  } else {
    await buildSpec(text, state.spec);
  }
}

function reset() {
  Object.assign(state, { spec: null, values: {}, dissolved: [], undo: [], lastPlan: null });
  $('#controls').textContent = ''; $('#controls').hidden = true;
  $('#answer').textContent = ''; $('#answer').hidden = true;
  $('#plan').hidden = true;
  $('#rail').textContent = '';
  $('#why').hidden = true;
  $('#undo').hidden = true;
  $('#echo').hidden = true;
  $('#moreform').hidden = true;
  pillLabel();
  $('#hero').style.display = '';
  $('#sentence').hidden = true;
  $('#sentence').textContent = '';
  $('#sentence').classList.remove('leaving');
  $('#intent').style.opacity = '';
  $('#hint').style.opacity = '';
  $('#intent').value = '';
  $('#intent').focus();
  document.body.classList.remove('built');
}

/* ---------------- voice ---------------- */

function speak(text) {
  if (!window.speechSynthesis || !text) return;
  try {
    const u = new SpeechSynthesisUtterance(text);
    u.rate = 1.02;
    u.pitch = 1;
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(u);
  } catch (e) { /* no voice, no problem */ }
}

const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
if (!SR) $('#mic').hidden = true;
else {
  let rec = null;
  $('#mic').addEventListener('click', () => {
    if (rec) { rec.stop(); return; }
    rec = new SR();
    rec.lang = 'en-IN';
    rec.interimResults = true;
    rec.continuous = false;
    $('#mic').classList.add('live');
    rec.onresult = (ev) => {
      let text = '';
      for (let i = 0; i < ev.results.length; i++) text += ev.results[i][0].transcript;
      $('#more').value = text;
      if (ev.results[ev.results.length - 1].isFinal && text.trim()) {
        const v = text.trim();
        $('#more').value = '';
        if (state.spec) { $('#answer').hidden = true; $('#answer').textContent = ''; $('#controls').hidden = false; }
        start(v);
      }
    };
    rec.onerror = () => { $('#mic').classList.remove('live'); rec = null; };
    rec.onend = () => { $('#mic').classList.remove('live'); rec = null; };
    rec.start();
  });
}

/* ---------------- input ---------------- */

$('#intentform').addEventListener('submit', (ev) => {
  ev.preventDefault();
  let v = $('#intent').value.trim();
  if (!v) { v = ($('#more').value || '').trim(); if (v) $('#more').value = ''; }
  if (!v) return;
  start(v);
});

/* before a day exists the pill is the only send button, so it says so */
function pillLabel() {
  const more = $('#more');
  if (!more) return;
  more.placeholder = state.spec ? 'say more\u2026' : 'say the day\u2026';
}
pillLabel();

$('#moreform').addEventListener('submit', (ev) => {
  ev.preventDefault();
  let v = $('#more').value.trim();
  const fromHero = !v && !!($('#intent').value || '').trim();
  if (fromHero) v = $('#intent').value.trim();
  if (!v) return;
  $('#more').value = '';
  if (fromHero) $('#intent').value = '';
  if (state.spec) {
    $('#answer').hidden = true;
    $('#answer').textContent = '';
    $('#controls').hidden = false;
  }
  start(v);
});

$('#undobtn').addEventListener('click', undoLast);

document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); undoLast(); }
  if (e.key === 'Escape') { const i = document.activeElement; if (i && i.tagName === 'INPUT') i.value = ''; }
});

$('#intent').focus();
