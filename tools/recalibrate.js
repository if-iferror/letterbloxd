/* Tests the scores' rulebook (data/rulebook.json) against a store's stars, and
 * refits what each kind of trait is worth. The store itself does the scoring,
 * in a headless browser, so what's tested is what's used.
 *
 *   node tools/recalibrate.js <file>            how the rulebook does now
 *     --fit                                     refit the weights, and compare
 *     --set folder=4 --set few=2                try other settings (weights refitted too)
 *     --rules other.json                        try another rulebook
 *     --meanings new.json                       try other meanings for folders ({ name: "tag tag kind:pattern" }, over the plan's)
 *     --misses "Comedy"                         list the films it gets wrong, in folders matching this
 *     --write                                   save the new weights as the rulebook's next version
 *
 * <file> is what the dev bar saves: a Report, or a downloaded plan. A film is
 * always scored with its own star, and its franchise's, set aside. The fit is
 * tested on films it didn't see (three parts, each franchise in one of them).
 * Keep a change only if it wins by more than the wobble.
 *
 * Needs Playwright (npm i playwright). */
const fs = require("fs"), path = require("path"), { chromium } = require("playwright");
const REPO = path.join(__dirname, ".."), RULES = path.join(REPO, "data/rulebook.json");
const args = process.argv.slice(2), has = (f) => args.includes(f), all = (f) => args.flatMap((a, i) => (a === f ? [args[i + 1]] : [])), one = (f) => all(f)[0];
// The genres that are judgement calls, in folders that aren't huge: every film
// counts. The rest (languages, TV, shorts…) go by facts: a sample of each
// folder, at a quarter of the say.
const JUDGED = ["action", "comedy", "romance", "drama", "crime", "mystery", "thriller", "horror", "fantasy", "science-fiction"], HUGE = 400;

async function openStore(file, book) {
  const d = JSON.parse(fs.readFileSync(file)), plan = d.plan || d, said = one("--meanings") && JSON.parse(fs.readFileSync(one("--meanings"))), browser = await chromium.launch(), page = await browser.newPage();
  if (said) plan.meanings = { ...plan.meanings, ...said };
  page.on("pageerror", (e) => console.error("page:", String(e)));
  await page.route("**/*", (r) => {
    const u = r.request().url(), f = u.includes("raw.githubusercontent.com") && path.join(REPO, "data", path.basename(new URL(u).pathname));
    if (u.startsWith("https://letterboxd.com/films/")) return r.fulfill({ contentType: "text/html", body: "<!doctype html><body></body>" });
    if (f && f.endsWith("rulebook.json")) return r.fulfill({ contentType: "application/json", body: JSON.stringify(book) });
    return f && fs.existsSync(f) ? r.fulfill({ contentType: "application/json", body: fs.readFileSync(f) }) : r.fulfill({ status: 404, body: "" });
  });
  await page.goto("https://letterboxd.com/films/#store");
  const hook = "let catalogue = null;", src = fs.readFileSync(path.join(REPO, "store.js"), "utf8");
  await page.addScriptTag({ content: src.replace(hook, `${hook} window.__store = () => ({ lib, rules, learned, weigh, whyFits, pathOf, folderPath, use(h, fr) { houseLocal = h; if (fr) mine.franchises = fr; refresh(); }, forget() { knowMemo.delete(lib); traits().means.clear(); } });`) });
  await page.waitForFunction(() => window.__store && window.__store().lib && window.__store().rules, null, { timeout: 120000 });
  await page.evaluate(([h, fr]) => window.__store().use(h, fr), [plan, d.franchises || null]);
  return { browser, page };
}

// Runs in the page: the evidence for every tested film, and the fit.
function bench({ JUDGED, HUGE, sets, fit, misses }) {
  const A = window.__store(), { lib, rules: R } = A;
  Object.assign(R, sets);
  A.forget();
  const K = A.learned(), X = K.X, films = X.F.cat.films, k0 = X.kinds.length, NC = 2 * (k0 + 3), names = [...X.kinds.map((k) => k[0]), "size", "meaning", "similar"];
  const at = (i) => lib.place.get(films[i][0]), top = (s) => A.folderPath(s)[0], size = new Map();
  for (const i of K.stars) size.set(at(i), (size.get(at(i)) || 0) + 1);
  const judged = (s) => JUDGED.includes(top(s)) && size.get(s) < HUGE;
  let seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  // the films tested: all the judged ones, a sample of the rest
  const by = new Map(), test = [];
  for (const i of K.stars) { const s = at(i); if (judged(s)) test.push([i, 1]); else (by.get(s) || by.set(s, []).get(s)).push(i); }
  for (const l of by.values()) for (const [, i] of l.map((i) => [rnd(), i]).sort((a, b) => a[0] - b[0]).slice(0, 25 + l.length / 20)) test.push([i, 0.25]);
  const part = new Map(), partOf = (i) => { const u = lib.frOf.get(films[i][0]) || i; if (!part.has(u)) part.set(u, Math.floor(rnd() * 3)); return part.get(u); };
  const leaves = [...K.leaf], step = new Map(leaves.map(([s, q]) => { const l = []; K.upTo(q, (x) => x && l.push(x)); return [s, l]; }));
  // each film's evidence for its 40 likeliest folders, its own first
  const rows = test.map(([i, say]) => {
    const own = at(i), ev = new Map(), { S, n } = A.weigh(i, K, (q, E) => ev.set(q, Float64Array.from(E)));
    const can = leaves.filter(([s, q]) => s !== own && S[q] > -Infinity && (n[q] > 1e-6 || K.means[q])).sort((a, b) => S[b[1]] - S[a[1]]).slice(0, 40), q0 = K.leaf.get(own), open = S[q0] > -Infinity && (n[q0] > 1e-6 || !!K.means[q0]);
    const list = [[own, q0], ...can], M = new Float32Array(list.length * NC);
    list.forEach(([s], r) => { for (const q of step.get(s)) { const e = ev.get(q), deep = K.up[q] ? 1 : 0; if (e) for (let c = 0; c < k0 + 3; c++) M[r * NC + c * 2 + deep] += e[c]; } });
    return { i, own, say: say * K.w[i], judged: say === 1, part: partOf(i), list: list.map(([s]) => s), M, open };
  });
  const chance = (row, w, out) => { let top = -Infinity; const L = row.list.length; for (let r = 0; r < L; r++) { if (!r && !row.open) { out[r] = -Infinity; continue; } let s = 0; for (let c = 0; c < NC; c++) s += w[c] * row.M[r * NC + c]; out[r] = s; if (s > top) top = s; } let all = 0; for (let r = 0; r < L; r++) all += out[r] = Math.exp(out[r] - top); for (let r = 0; r < L; r++) out[r] /= all; return out; };
  const fitTo = (use, from) => {
    const w = Float64Array.from(from), m = new Float64Array(NC), v = new Float64Array(NC), g = new Float64Array(NC), p = new Float64Array(41);
    for (let e = 1; e <= 120; e++) {
      g.fill(0); let W = 0;
      for (const row of use) { W += row.say; if (!row.open) continue; chance(row, w, p); for (let r = 0; r < row.list.length; r++) { const k = row.say * (p[r] - (r ? 0 : 1)); if (Math.abs(k) > 1e-6) for (let c = 0; c < NC; c++) g[c] += k * row.M[r * NC + c]; } }
      for (let c = 0; c < NC; c++) { const d = g[c] / W + 0.002 * (w[c] - 0.3); m[c] = 0.9 * m[c] + 0.1 * d; v[c] = 0.99 * v[c] + 0.01 * d * d; w[c] = off[c] ? 0 : Math.max(0, w[c] - 0.05 * (m[c] / (1 - 0.9 ** e)) / (Math.sqrt(v[c] / (1 - 0.99 ** e)) + 1e-8)); }
    }
    return w;
  };
  // how a set of weights does on some films
  const grade = (pick, wOf) => {
    const t = { films: 0, folder: 0, top3: 0, genre: 0, loss: 0, sure: 0, wrong: 0 }, cal = Array.from({ length: 10 }, () => [0, 0, 0]), each = [], miss = [], p = new Float64Array(41);
    for (const row of rows) {
      if (!pick(row)) continue;
      chance(row, wOf(row), p);
      const L = row.list.length, by = row.say, o = Array.from({ length: L }, (_, r) => r).sort((a, b) => p[b] - p[a]), g = new Map(); let mine = 0;
      for (let r = 0; r < L; r++) g.set(top(row.list[r]), (g.get(top(row.list[r])) || 0) + p[r]);
      const hit = o[0] === 0 && row.open ? 1 : 0, best = [...g].sort((a, b) => b[1] - a[1])[0][0];
      mine = row.open ? p[0] : 0;
      t.films += by; t.folder += by * hit; t.top3 += by * (row.open && o.slice(0, 3).includes(0) ? 1 : 0); t.genre += by * (best === top(row.own) ? 1 : 0); t.loss -= by * Math.log(mine + 1e-6);
      if (mine >= 0.95) t.sure += by; if (!hit && p[o[0]] >= 0.95) t.wrong += by;
      const b = cal[Math.min(9, Math.floor(p[o[0]] * 10))]; b[0] += by; b[1] += by * p[o[0]]; b[2] += by * hit;
      each.push([by, hit, -Math.log(mine + 1e-6)]);
      if (!hit) miss.push([row.i, row.own, mine, row.list[o[0]], p[o[0]]]);
    }
    for (const k of ["folder", "top3", "genre", "loss", "sure", "wrong"]) t[k] /= t.films;
    return { t, cal: cal.map(([n, a, b]) => (n > 3 ? [Math.round(a / n * 100), Math.round(b / n * 100), Math.round(n)] : 0)), each, miss };
  };
  const off = Array.from({ length: NC }, (_, c) => (R.weights[names[c >> 1]] || [0, 0])[c & 1] === null), now = Float64Array.from({ length: NC }, (_, c) => (R.weights[names[c >> 1]] || [0, 0])[c & 1] || 0), out = { version: R.v, stars: K.stars.length, tested: rows.length };
  const lists = [["judged", (r) => r.judged], ["facts", (r) => !r.judged]];
  out.now = Object.fromEntries(lists.map(([k, f]) => [k, grade(f, () => now)]));
  if (fit) {
    const w = [0, 1, 2].map((x) => fitTo(rows.filter((r) => r.part !== x), now));
    out.fit = Object.fromEntries(lists.map(([k, f]) => [k, grade(f, (r) => w[r.part])]));
    const end = fitTo(rows, now), r2 = (x) => Math.round(x * 100) / 100;
    out.weights = Object.fromEntries(names.map((n, c) => [n, [0, 1].map((d) => (off[c * 2 + d] ? null : r2(end[c * 2 + d])))]));
    if (!rows.some((r) => r.list.some((_, q) => r.M[q * NC + (k0 + 2) * 2]))) out.weights.similar = R.weights.similar; // (no similar films in the catalogue yet: nothing to fit it on)
  }
  const say = (s) => A.pathOf(s).filter((x, k) => !k || x !== "General").join(" › ");
  if (misses != null) out.misses = (out.fit || out.now).judged.miss.filter(([, own]) => say(own).toLowerCase().includes(misses.toLowerCase())).map(([i, own, p, best, q]) => `${films[i][1]} — ${say(own)} ${Math.round(p * 100)}, but ${say(best)} ${Math.round(q * 100)} (${A.whyFits(films[i][0], best)})`);
  for (const x of [out.now, out.fit]) if (x) for (const k in x) delete x[k].miss;
  return out;
}

const pc = (x) => `${(x * 100).toFixed(1)}%`;
const line = (g) => `folder ${pc(g.t.folder)} · in its top three ${pc(g.t.top3)} · genre ${pc(g.t.genre)} · loss ${g.t.loss.toFixed(3)} · 95+ and right ${pc(g.t.sure)}, and wrong ${pc(g.t.wrong)}\n             said → was right: ${g.cal.filter(Boolean).map(([a, b, n]) => `${a}→${b} (${n})`).join("  ")}`;
// The gain in loss and in folders right, and how much each would wobble by chance.
function gain(a, b) {
  const W = a.each.reduce((s, e) => s + e[0], 0), of = (k, sign) => { const d = a.each.map((e, x) => [e[0], sign * (b.each[x][k] - e[k])]), m = d.reduce((s, [w, v]) => s + w * v, 0) / W; return [m, Math.sqrt(d.reduce((s, [w, v]) => s + (w * (v - m)) ** 2, 0)) / W]; };
  const [f, fs_] = of(1, 1), [l, ls] = of(2, -1);
  return `folders ${f >= 0 ? "+" : ""}${pc(f)} (wobble ${pc(fs_)}) · loss ${l >= 0 ? "better" : "worse"} by ${Math.abs(l).toFixed(3)} (wobble ${ls.toFixed(3)})`;
}
(async () => {
  if (!args[0] || args[0].startsWith("--")) return console.log(fs.readFileSync(__filename, "utf8").split("*/")[0]);
  const book = JSON.parse(fs.readFileSync(one("--rules") || RULES)), sets = Object.fromEntries(all("--set").map((s) => { const [k, v] = s.split("="); return [k, +v]; }));
  const run = async (book, sets, fit) => { const { browser, page } = await openStore(args[0], book); const r = await page.evaluate(`(${bench})(${JSON.stringify({ JUDGED, HUGE, sets, fit, misses: one("--misses") ?? null })})`); await browser.close(); return r; };
  const fit = has("--fit") || has("--write") || all("--set").length > 0, r = await run(book, sets, fit);
  console.log(`Rulebook ${r.version}, ${r.stars} starred films, ${r.tested} tested`);
  for (const k of ["judged", "facts"]) { console.log(`${k.padEnd(7)} now   ${line(r.now[k])}`); if (r.fit) console.log(`${"".padEnd(7)} fitted ${line(r.fit[k])}\n${"".padEnd(8)}${gain(r.now[k], r.fit[k])}`); }
  if (r.misses) console.log(r.misses.join("\n"));
  if (r.weights) console.log("weights", JSON.stringify(r.weights));
  if (has("--write")) {
    let txt = fs.readFileSync(one("--rules") || RULES, "utf8");
    const put = (k, v) => { txt = txt.replace(new RegExp(`("${k}": )[^\\n]*?(,?\\n)`), `$1${JSON.stringify(v)}$2`); };
    put("v", book.v + 1); put("at", new Date().toISOString().slice(0, 10));
    for (const [k, v] of Object.entries(sets)) put(k, v);
    txt = txt.replace(/"weights": \{[^}]*\}/, `"weights": {\n${Object.entries(r.weights).map(([k, v]) => `    "${k}": ${JSON.stringify(v)}`).join(",\n")}\n  }`);
    JSON.parse(txt);
    fs.writeFileSync(RULES, txt);
    console.log(`Saved as rulebook ${book.v + 1}.`);
  }
})().catch((e) => { console.error(e); process.exit(1); });
