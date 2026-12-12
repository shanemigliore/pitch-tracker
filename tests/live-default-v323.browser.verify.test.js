#!/usr/bin/env node
/**
 * Independent browser verification of v3.23 (open on the Live tab while a game is in
 * progress + phone section order on the Live screen). Playwright + headless Chromium;
 * SKIP (exit 0) without playwright. Harness adapted from
 * tests/tourney-rest-v319.browser.verify.test.js (Firebase stubbed, data from window.__cfg),
 * extended with: multiple teams, per-team live-game snapshot delay, a controllable
 * document.hidden / Date.now, a re-triggerable auth callback (to remount App), and a
 * visibilitychange listener counter.
 * Run with: node tests/live-default-v323.browser.verify.test.js
 */
'use strict';
let chromium;
try { ({ chromium } = require('playwright')); }
catch { console.log('SKIP  live-default-v323 browser tests: playwright not installed'); process.exit(0); }
const http = require('http'); const fs = require('fs'); const path = require('path');

const ROOT = path.join(__dirname, '..');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.png': 'image/png' };
const CDN_CACHE = new Map();

// Init script that runs before any page script: fake clock + visibility control +
// visibilitychange listener bookkeeping.
const PRE = `(function(){
  const realNow = Date.now.bind(Date);
  window.__nowOff = 0;
  Date.now = () => realNow() + window.__nowOff;
  window.__hidden = false;
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => window.__hidden });
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => window.__hidden ? 'hidden' : 'visible' });
  window.__visListeners = new Set();
  const add = document.addEventListener.bind(document), rem = document.removeEventListener.bind(document);
  document.addEventListener = function(t, fn, o){ if (t === 'visibilitychange') window.__visListeners.add(fn); return add(t, fn, o); };
  document.removeEventListener = function(t, fn, o){ if (t === 'visibilitychange') window.__visListeners.delete(fn); return rem(t, fn, o); };
  // Go to background for awayMs (fake clock), then come back.
  window.__away = (awayMs) => {
    window.__hidden = true; document.dispatchEvent(new Event('visibilitychange'));
    window.__nowOff += awayMs;
    window.__hidden = false; document.dispatchEvent(new Event('visibilitychange'));
  };
})();`;

// Firebase stub. cfg.teams = { [teamId]: { name, roster, live, liveDelay, liveDate } }
const STUB = `(function(){
  const cfg = window.__cfg || {};
  const local = n => { const x = new Date(); x.setDate(x.getDate()-n); return x.getFullYear()+"-"+String(x.getMonth()+1).padStart(2,"0")+"-"+String(x.getDate()).padStart(2,"0"); };
  window.__d = local;
  const teams = cfg.teams || {};
  const metaOf = id => ({ id, name: teams[id].name || id, rules:{ maxPitches:55, rest1:20, rest2:40, rest3:60 }, seasonId:"2026_fall", createdAt: 1 });
  const user = { email:"admin@prime-pitchtracker.app", isAnonymous:false };
  const R = v => Promise.resolve(v);
  window.__fbCalls = []; window.__sets = [];
  const rec = (n, v) => (...a) => { window.__fbCalls.push(n); return R(v); };
  window.__liveCur = {}; window.__liveCbs = {};
  window.__setLive = (tid, v) => { window.__liveCur[tid] = v; (window.__liveCbs[tid] || []).forEach(cb => cb(v)); };
  Object.assign(window, {
    __fbRoleForUser: u => u ? "admin" : null,
    __fbOnAuthChange: cb => { window.__authCb = cb; setTimeout(()=>cb(user),0); return ()=>{ if (window.__authCb === cb) window.__authCb = null; }; },
    __authUser: user,
    __fbSignOut: rec("signOut"), __fbSignIn: rec("signIn"),
    __fbMigrateIfNeeded: ()=>R(), __fbCreatePrime12U: ()=>R(), __fbCreatePrime10U: ()=>R(), __fbMigrateSeasonIfNeeded: ()=>R(),
    __fbListSeasons: ()=>R([{ id:"2026_fall", term:"Fall", year:2026, createdAt:1 }]),
    __fbCreateSeason: rec("createSeason","2026_fall"), __fbGetRoster: ()=>R([]),
    __fbListTeams: ()=>R(Object.keys(teams).map(metaOf)),
    __fbCreateTeam: rec("createTeam"), __fbUpdateTeamMeta: rec("updateTeamMeta"), __fbDeleteTeam: rec("deleteTeam"),
    __fbSubscribe: (onData, onConn, onOff, tid) => { window.__fbCalls.push("subscribe:"+tid);
      const t = teams[tid] || {}; setTimeout(()=>{ onData({ roster: JSON.parse(JSON.stringify(t.roster||[])), tournaments: [] }); onConn(); },0); return ()=>{}; },
    __fbSet: (k, v, tid) => { window.__sets.push([k, tid]); window.__fbCalls.push("set:"+k); return R(); },
    __fbWatchLiveGame: (tid, cb) => {
      window.__fbCalls.push("watchLive:"+tid);
      (window.__liveCbs[tid] = window.__liveCbs[tid] || []).push(cb);
      const t = teams[tid] || {};
      const init = t.live ? { ...t.live, date: local(t.liveAgo || 0) } : null;
      window.__liveCur[tid] = init;
      let off = false;
      const timer = setTimeout(()=>{ if (!off) cb(window.__liveCur[tid]); }, t.liveDelay || 0);
      return ()=>{ off = true; clearTimeout(timer); window.__liveCbs[tid] = (window.__liveCbs[tid]||[]).filter(f => f !== cb); };
    },
    __fbStartLiveGame: rec("startLive",true),
    __fbMutateLiveGame: (tid, gid, mutate) => { window.__fbCalls.push("mutateLive");
      const next = mutate(window.__liveCur[tid] ? JSON.parse(JSON.stringify(window.__liveCur[tid])) : null);
      if (next !== undefined) setTimeout(() => window.__setLive(tid, next), 0); return R(); },
    __fbClaimLiveGame: (tid) => { window.__fbCalls.push("claimLive"); const c = window.__liveCur[tid]; window.__setLive(tid, null); return R(c); },
  });
  const start = cfg.startTeam || "demo";
  if (start !== "__none__") {
    localStorage.setItem("pt_selected_team_id", start);
    localStorage.setItem("pt_selected_team_meta", JSON.stringify(metaOf(start)));
  }
  localStorage.setItem("pt_coach_name","Tester");
})();`;

let passed = 0, failed = 0;
function check(name, ok, detail) {
  if (ok) { passed++; console.log(`PASS  ${name}`); }
  else { failed++; console.log(`FAIL  ${name}${detail ? '\n      ' + detail : ''}`); }
}

function renderIndex(query) {
  let html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const sim = query.get('sim'); const sa = query.get('sa') === '1';
  const a = html.indexOf('<style>'), b = html.indexOf('</style>');
  let css = html.slice(a, b);
  if (sim) {
    const [t, r, bo, l] = sim.split(',').map(Number);
    css = css.replace(/env\(safe-area-inset-top,\s*0px\)/g, t + 'px').replace(/env\(safe-area-inset-right,\s*0px\)/g, r + 'px')
      .replace(/env\(safe-area-inset-bottom,\s*0px\)/g, bo + 'px').replace(/env\(safe-area-inset-left,\s*0px\)/g, l + 'px');
  }
  if (sa) css = css.replace(/\(display-mode: standalone\)/g, '(min-width: 0px)');
  return html.slice(0, a) + css + html.slice(b);
}
const server = http.createServer((q, r) => {
  const u = new URL(q.url, 'http://x');
  let p = decodeURIComponent(u.pathname); if (p === '/') p = '/index.html';
  if (p === '/index.html') { r.writeHead(200, { 'content-type': 'text/html' }); return r.end(renderIndex(u.searchParams)); }
  const f = path.join(ROOT, p);
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { r.writeHead(404); return r.end(); }
  r.writeHead(200, { 'content-type': TYPES[path.extname(f)] || 'application/octet-stream' }); fs.createReadStream(f).pipe(r);
});

async function openApp(browser, port, { w = 390, h = 844, t = 0, l = 0, r = 0, b = 0, sa = false } = {}, cfg, { waitTeam = true } = {}) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 1, serviceWorkers: 'block' });
  const page = await ctx.newPage();
  const errs = [];
  page.on('pageerror', e => errs.push(e.message));
  page.on('console', m => { if ((m.type() === 'error' || m.type() === 'warning') && !/fonts\.g|Failed to load resource|babel|in-browser Babel|Service Worker registration blocked/i.test(m.text())) errs.push(m.type() + ': ' + m.text()); });
  page.on('dialog', dl => dl.accept());
  await page.addInitScript(PRE);
  await page.addInitScript(c => { window.__cfg = c; }, cfg);
  await page.route('**/firebasejs/**', x => x.fulfill({ contentType: 'text/javascript', body: '' }));
  await page.route('**/lib/firebase-init.js', x => x.fulfill({ contentType: 'text/javascript', body: STUB }));
  await page.route('**/fonts.googleapis.com/**', x => x.fulfill({ contentType: 'text/css', body: '' }));
  await page.route('https://cdnjs.cloudflare.com/**', async x => {
    const u = x.request().url();
    if (!CDN_CACHE.has(u)) CDN_CACHE.set(u, (async () => { const resp = await x.fetch({ timeout: 60000 }); return { body: await resp.body(), status: resp.status(), ct: resp.headers()['content-type'] || 'text/javascript' }; })());
    try { const c = await CDN_CACHE.get(u); if (c.status !== 200) CDN_CACHE.delete(u); await x.fulfill({ status: c.status, contentType: c.ct, body: c.body }); }
    catch (e) { CDN_CACHE.delete(u); await x.continue(); }
  });
  const url = `http://localhost:${port}/?sim=${t},${r},${b},${l}${sa ? '&sa=1' : ''}`;
  try { await page.goto(url, { timeout: 60000 }); } catch (e) { await page.goto(url, { timeout: 60000 }); }
  if (waitTeam) { await page.waitForSelector('button:has-text("TEAM")', { timeout: 30000 }); await page.waitForTimeout(600); }
  return { ctx, page, errs };
}

const tabBtn = (page, label) => page.locator(`button:has(> div + span:text-is("${label.toUpperCase()}"))`).last();
const tab = async (page, label) => { await tabBtn(page, label).click(); await page.waitForTimeout(300); };
// Which tab is active (aria-pressed=true)
const activeTab = page => page.evaluate(() => {
  const labels = ['ROSTER', 'LIVE', 'LOG GAME', 'SEASON', 'SETTINGS'];
  const b = [...document.querySelectorAll('button[aria-pressed="true"] > span')].map(x => x.textContent.trim()).filter(t => labels.includes(t));
  if (b.length !== 1) return 'ACTIVE=' + JSON.stringify(b);
  return { 'ROSTER': 'Roster', 'LIVE': 'Live', 'LOG GAME': 'Log Game', 'SEASON': 'Season', 'SETTINGS': 'Settings' }[b[0]];
});
const bodyText = page => page.locator('#root').innerText();
const isLive = async page => /IN THE GAME|GAME IN PROGRESS/.test(await bodyText(page));
const away = async (page, ms) => { await page.evaluate(m => window.__away(m), ms); await page.waitForTimeout(400); };

const mk = (id, name, jersey) => ({ id, name, jersey, lastPitches: 0, lastGameDate: '', history: [] });
const ROSTER = [mk('w', 'Wyatt', '7'), mk('c', 'Cooper', '8'), mk('d', 'Dana', '9'), mk('r', 'Rex', '10')];
const GAME = { id: 'live1', context: 'regular', opponent: 'Yanks', startedAt: 1, startedBy: 'Tester', pitchers: {
  d: { pitches: 12, status: 'active', order: 0, enteredAt: 1, leftAt: null } } };
const one = (live, extra = {}) => ({ teams: { demo: { name: 'Prime 10U', roster: ROSTER, live, ...extra } } });

(async () => {
  // ── Static checks ──────────────────────────────────────────────────────
  {
    const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    const meta = (html.match(/<meta name="app-version" content="([^"]+)"/) || [])[1];
    const cst = (html.match(/const APP_VERSION = "([^"]+)"/) || [])[1];
    check('version: meta tag and APP_VERSION match and are v3.23', meta === 'v3.23' && cst === 'v3.23', `${meta} / ${cst}`);
    const cm = fs.readFileSync(path.join(ROOT, 'CLAUDE.md'), 'utf8');
    check('CLAUDE.md "Current version" says v3.23', /\*\*Current version:\*\* v3\.23/.test(cm));
    // top-level const/let collisions across all classic scripts (lib + components + index head-shell)
    const files = [...fs.readdirSync(path.join(ROOT, 'components')).map(f => 'components/' + f), 'lib/pitch-logic.js', 'lib/ui-constants.js', 'lib/firebase-init.js'];
    const decl = new Map();
    for (const f of files) {
      const s = fs.readFileSync(path.join(ROOT, f), 'utf8');
      for (const m of s.matchAll(/^(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/gm)) {
        if (!decl.has(m[1])) decl.set(m[1], []); decl.get(m[1]).push(f);
      }
    }
    const shell = html.slice(html.indexOf('<script type="text/babel">'));
    for (const m of shell.matchAll(/^\s*(?:const|let)\s+([A-Za-z_$][\w$]*)/gm)) { if (!decl.has(m[1])) decl.set(m[1], []); decl.get(m[1]).push('index.html'); }
    for (const m of shell.matchAll(/^\s*const\s*\{([^}]*)\}\s*=/gm)) for (const n of m[1].split(',').map(x => x.trim().split(':').pop().trim()).filter(Boolean)) { if (!decl.has(n)) decl.set(n, []); decl.get(n).push('index.html(destructure)'); }
    const dupes = [...decl].filter(([, fs]) => fs.length > 1);
    check('no duplicate top-level declarations across script files (collision rule)', dupes.length === 0, JSON.stringify(dupes));
    check('LIVE_RESUME_MIN_AWAY_MS is not a top-level name anywhere (declared inside App)', !decl.has('LIVE_RESUME_MIN_AWAY_MS'), JSON.stringify(decl.get('LIVE_RESUME_MIN_AWAY_MS')));
    const app = fs.readFileSync(path.join(ROOT, 'components/App.js'), 'utf8');
    const appTop = [...app.matchAll(/^(const|let|function|class)\s+(\w+)/gm)].map(m => m[2]);
    check('App.js top-level names = TABS, TEAM_ID_KEY, TEAM_META_KEY, App (no new globals)', JSON.stringify(appTop) === JSON.stringify(['TABS', 'TEAM_ID_KEY', 'TEAM_META_KEY', 'App']), JSON.stringify(appTop));
    // The live watch callback only uses the normalized value for the jump
    const ws = app.indexOf('window.__fbWatchLiveGame(teamId'); const watch = app.slice(ws, app.indexOf('}, [teamId]);', ws));
    check('auto-jump decides on normalizeLiveGame(raw), not the raw value', /const game = normalizeLiveGame\(raw\)/.test(watch) && /if \(game\)/.test(watch) && !/if \(raw\)/.test(watch));
  }

  await new Promise(res => server.listen(0, res));
  const port = server.address().port;
  const browser = await chromium.launch();
  const PH = { w: 390, h: 844 };
  const allErrs = [];
  try {
    // 1. Today's game -> opens on Live, no writes caused by the jump
    {
      const { ctx, page, errs } = await openApp(browser, port, PH, one(GAME));
      check('load w/ today\'s game: Live tab active', (await activeTab(page)) === 'Live', await activeTab(page));
      check('load w/ today\'s game: Live screen content shown', await isLive(page));
      const calls = await page.evaluate(() => window.__fbCalls);
      check('load w/ game: jump wrote nothing live-related (no mutateLive / startLive / claimLive)', !calls.some(c => /mutateLive|startLive|claimLive/.test(c)), JSON.stringify(calls));
      globalThis.__setsWithGame = calls.filter(c => /^set:/.test(c)).sort();
      // Phone section order
      const order = await page.evaluate(() => {
        const t = document.getElementById('root').innerText;
        const idx = s => t.indexOf(s);
        return { game: idx('IN THE GAME'), avail: idx('AVAILABLE TO PITCH'), na: idx('NOT AVAILABLE'), det: idx('GAME IN PROGRESS'), log: idx('Log Complete Game') };
      });
      check('phone order: IN THE GAME < AVAILABLE TO PITCH < GAME IN PROGRESS < Log Complete Game', order.game >= 0 && order.game < order.avail && order.avail < order.det && order.det < order.log, JSON.stringify(order));
      // DOM order via compareDocumentPosition for the section titles + log button
      const domOrder = await page.evaluate(() => {
        const find = re => [...document.querySelectorAll('#root p, #root button')].find(e => re.test(e.textContent));
        const els = [/^IN THE GAME$/, /^AVAILABLE TO PITCH$/, /^GAME IN PROGRESS$/, /Log Complete Game/].map(find);
        if (els.some(e => !e)) return 'missing ' + els.map(e => !!e);
        for (let i = 0; i < els.length - 1; i++) if (!(els[i].compareDocumentPosition(els[i + 1]) & Node.DOCUMENT_POSITION_FOLLOWING)) return 'bad at ' + i;
        return 'ok';
      });
      check('phone DOM order of section nodes', domOrder === 'ok', domOrder);
      // NOT AVAILABLE requires someone unavailable: make Wyatt rest via a 50p game today? (history) -> use separate case below.
      // Bring in a pitcher: scroll back to IN THE GAME, no errors
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight)); await page.waitForTimeout(200);
      await page.locator('button[aria-label^="Bring in Wyatt"]').click(); await page.waitForTimeout(1200);
      const top = await page.evaluate(() => { const p = [...document.querySelectorAll('#root p')].find(e => e.textContent === 'IN THE GAME'); return p.getBoundingClientRect().top; });
      check('bring in pitcher: IN THE GAME scrolled back into view', top > -5 && top < 844, String(top));
      const txt = await bodyText(page);
      check('bring in pitcher: Wyatt now in the game', /Wyatt/.test(txt.slice(txt.indexOf('IN THE GAME'), txt.indexOf('AVAILABLE TO PITCH'))));
      check('no page errors (case 1)', errs.length === 0, errs.join(' | '));
      await ctx.close();
    }
    // 1b. NOT AVAILABLE ordering with an unavailable pitcher (Rex threw 60 yesterday)
    {
      const roster = ROSTER.map(p => p.id === 'r' ? { ...p, lastPitches: 60, history: [{ gameId: 'gr', ago: 0, pitches: 60, opponent: 'X', isTournament: false, tournamentId: null, tournamentName: null, tourneyDay: null, sharedGameId: null }] } : p);
      // the stub doesn't map ago -> date for history; use an explicit date (yesterday local)
      const y = new Date(); y.setDate(y.getDate() - 1);
      const ys = y.getFullYear() + '-' + String(y.getMonth() + 1).padStart(2, '0') + '-' + String(y.getDate()).padStart(2, '0');
      roster.find(p => p.id === 'r').history[0].date = ys; roster.find(p => p.id === 'r').lastGameDate = ys;
      const { ctx, page, errs } = await openApp(browser, port, PH, { teams: { demo: { name: 'Prime 10U', roster, live: GAME } } });
      const o = await page.evaluate(() => {
        const t = document.getElementById('root').innerText; const idx = s => t.indexOf(s);
        return { game: idx('IN THE GAME'), avail: idx('AVAILABLE TO PITCH'), na: idx('NOT AVAILABLE'), det: idx('GAME IN PROGRESS'), log: idx('Log Complete Game') };
      });
      check('phone order w/ NOT AVAILABLE: game < available < not available < details < log', o.game >= 0 && o.game < o.avail && o.avail < o.na && o.na < o.det && o.det < o.log, JSON.stringify(o));
      check('no page errors (case 1b)', errs.length === 0, errs.join(' | '));
      await ctx.close();
    }
    // 2. Unfinished game from an earlier date -> Live, banner shown
    {
      const { ctx, page, errs } = await openApp(browser, port, PH, one(GAME, { liveAgo: 3 }));
      check('load w/ earlier-date game: Live tab active', (await activeTab(page)) === 'Live', await activeTab(page));
      check('load w/ earlier-date game: "Unfinished game" banner', /Unfinished game from/.test(await bodyText(page)));
      check('no page errors (case 2)', errs.length === 0, errs.join(' | '));
      await ctx.close();
    }
    // 3. No game -> Roster; then a game started remotely does NOT switch
    {
      const { ctx, page, errs } = await openApp(browser, port, PH, one(null));
      const ncalls = (await page.evaluate(() => window.__fbCalls)).filter(c => /^set:/.test(c)).sort();
      check('load: same __fbSet writes with and without a live game (jump adds none; roster/tournaments writes are the pre-existing post-load save)', JSON.stringify(ncalls) === JSON.stringify(globalThis.__setsWithGame), JSON.stringify([ncalls, globalThis.__setsWithGame]));
      check('load w/o game: Roster tab active', (await activeTab(page)) === 'Roster', await activeTab(page));
      await page.evaluate(g => window.__setLive('demo', { ...g, date: window.__d(0) }), GAME); await page.waitForTimeout(500);
      check('remote game start while open: stays on Roster', (await activeTab(page)) === 'Roster', await activeTab(page));
      await tab(page, 'Live');
      check('remote game visible after tapping Live', await isLive(page));
      check('no page errors (case 3)', errs.length === 0, errs.join(' | '));
      await ctx.close();
    }
    // 3b. Malformed live value (no id) -> treated as no game, stays on Roster
    {
      const { ctx, page, errs } = await openApp(browser, port, PH, one({ opponent: '<img src=x onerror="window.__xss=1">', pitchers: { d: { pitches: 5, status: 'active' } } }));
      check('malformed (id-less) live node: stays on Roster', (await activeTab(page)) === 'Roster', await activeTab(page));
      check('malformed live node: no XSS', !(await page.evaluate(() => window.__xss)));
      check('no page errors (case 3b)', errs.length === 0, errs.join(' | '));
      await ctx.close();
    }
    // 4. Snapshot delayed; user taps Season first -> not yanked
    {
      const { ctx, page, errs } = await openApp(browser, port, PH, one(GAME, { liveDelay: 2500 }));
      check('delayed snapshot: initially on Roster', (await activeTab(page)) === 'Roster', await activeTab(page));
      await tab(page, 'Season');
      await page.waitForTimeout(2800);
      check('delayed snapshot + tapped Season first: stays on Season', (await activeTab(page)) === 'Season', await activeTab(page));
      check('delayed snapshot: game still loaded (Live tab shows it)', (await (async () => { await tab(page, 'Live'); return isLive(page); })()));
      check('no page errors (case 4)', errs.length === 0, errs.join(' | '));
      await ctx.close();
    }
    // 4b. Snapshot delayed, user taps Roster (the current tab) first -> still disarmed
    {
      const { ctx, page } = await openApp(browser, port, PH, one(GAME, { liveDelay: 2500 }));
      await tab(page, 'Roster'); await page.waitForTimeout(2800);
      check('delayed snapshot + tapped Roster first: stays on Roster', (await activeTab(page)) === 'Roster', await activeTab(page));
      await ctx.close();
    }
    // 4c. Snapshot delayed, no tap -> jumps when it arrives
    {
      const { ctx, page } = await openApp(browser, port, PH, one(GAME, { liveDelay: 2000 }));
      await page.waitForTimeout(2300);
      check('delayed snapshot, no tap: jumps to Live on arrival', (await activeTab(page)) === 'Live', await activeTab(page));
      await ctx.close();
    }
    // 5. Team switching
    {
      const cfg = { teams: {
        demo: { name: 'Prime 10U', roster: ROSTER, live: null },
        t12: { name: 'Prime 12U', roster: ROSTER.map(p => ({ ...p, id: '12' + p.id })), live: { ...GAME, pitchers: { '12d': { pitches: 3, status: 'active', order: 0, enteredAt: 1, leftAt: null } } } },
        t9: { name: 'Prime 9U', roster: ROSTER.map(p => ({ ...p, id: '9' + p.id })), live: null },
      } };
      const { ctx, page, errs } = await openApp(browser, port, PH, cfg);
      check('team switch: starts on Roster (demo has no game)', (await activeTab(page)) === 'Roster');
      const switchTo = async name => {
        await page.locator('button', { hasText: 'TEAM' }).first().click(); await page.waitForTimeout(500);
        await page.locator('button', { hasText: name }).first().click();
        await page.waitForSelector('button:has-text("TEAM")', { timeout: 15000 }); await page.waitForTimeout(700);
      };
      await tab(page, 'Season');
      await switchTo('Prime 12U');
      check('team switch -> team with game: Live tab', (await activeTab(page)) === 'Live', await activeTab(page));
      check('team switch -> team with game: Live content', await isLive(page));
      await switchTo('Prime 9U');
      check('team switch -> team without game: Roster tab', (await activeTab(page)) === 'Roster', await activeTab(page));
      // Back to 12U, but drill into a pitcher first on 9U -> should close on jump
      await page.locator('#root div[style*="cursor: pointer"]', { hasText: 'Wyatt' }).first().click(); await page.waitForTimeout(400);
      await switchTo('Prime 12U');
      check('team switch -> 12U again: Live (and drill-in closed)', (await activeTab(page)) === 'Live' && await isLive(page));
      // remote game ending while on Live, then switching to demo -> Roster
      await switchTo('Prime 10U');
      check('team switch -> 10U (no game): Roster', (await activeTab(page)) === 'Roster');
      // listeners: exactly one visibilitychange listener after several switches
      const n = await page.evaluate(() => window.__visListeners.size);
      check('one visibilitychange listener after team switches', n === 1, String(n));
      // stale snapshot for the old team must not jump: 12U game changes while on 10U
      await page.evaluate(g => window.__setLive('t12', { ...g, id: 'zz', date: window.__d(0) }), GAME); await page.waitForTimeout(400);
      check('old team\'s live update after switching away: no jump', (await activeTab(page)) === 'Roster');
      const calls = await page.evaluate(() => window.__fbCalls);
      check('team switches: no live-game writes', !calls.some(c => /mutateLive|startLive|claimLive/.test(c)), JSON.stringify(calls));
      check('no page errors (case 5)', errs.length === 0, errs.join(' | '));
      await ctx.close();
    }
    // 6. Drill-in closed on initial jump (delayed snapshot, user never tapped a tab but opened a pitcher)
    {
      const { ctx, page, errs } = await openApp(browser, port, PH, one(GAME, { liveDelay: 2000 }));
      await page.locator('#root div[style*="cursor: pointer"]', { hasText: 'Wyatt' }).first().click(); await page.waitForTimeout(300);
      const drilled = /Back to Roster|Remove from roster|SEASON HISTORY/i.test(await bodyText(page));
      await page.waitForTimeout(2000);
      const t = await activeTab(page);
      check('drill-in opened before snapshot (no tab tap) -> jump to Live closes drill-in', t === 'Live' && await isLive(page), `drilled=${drilled} tab=${t}`);
      // tap Roster: drill-in should not reappear
      await tab(page, 'Roster');
      const bt = await bodyText(page);
      check('after jump, Roster tab shows list not the old drill-in', !/Back to Roster/.test(bt));
      check('no page errors (case 6)', errs.length === 0, errs.join(' | '));
      await ctx.close();
    }
    // 7. visibilitychange
    {
      const { ctx, page, errs } = await openApp(browser, port, PH, one(GAME));
      await tab(page, 'Season');
      check('vis: setup on Season', (await activeTab(page)) === 'Season');
      await away(page, 30 * 1000);
      check('vis: back after 30s -> no switch', (await activeTab(page)) === 'Season', await activeTab(page));
      await away(page, 59 * 1000);
      check('vis: back after 59s -> no switch', (await activeTab(page)) === 'Season', await activeTab(page));
      await away(page, 60 * 1000);
      check('vis: back after exactly 60s -> Live', (await activeTab(page)) === 'Live', await activeTab(page));
      const callsBefore = (await page.evaluate(() => window.__fbCalls)).length;
      // Already on Live: no-op, no errors
      await away(page, 5 * 60 * 1000);
      check('vis: already on Live -> stays Live', (await activeTab(page)) === 'Live');
      // Roster drill-in, then away 2min -> Live and drill-in closed
      await tab(page, 'Roster');
      await page.locator('#root div[style*="cursor: pointer"]', { hasText: 'Wyatt' }).first().click(); await page.waitForTimeout(300);
      await away(page, 2 * 60 * 1000);
      check('vis: from Roster drill-in after 2min -> Live', (await activeTab(page)) === 'Live' && await isLive(page));
      await tab(page, 'Roster');
      check('vis: drill-in closed by the jump', !/Back to Roster/.test(await bodyText(page)));
      // Input focused -> no switch (Log Game opponent field)
      await tab(page, 'Log Game');
      const inp = page.locator('#root input[aria-label="Opponent"]');
      await inp.click(); await inp.type('Half typed');
      await away(page, 5 * 60 * 1000);
      const t1 = await activeTab(page);
      const kept = await inp.inputValue().catch(() => null);
      check('vis: input focused after 5min -> no switch, draft kept', t1 === 'Log Game' && kept === 'Half typed', `${t1} ${kept}`);
      // blur then away -> switch (the deliberate tradeoff: unfocused draft on Log Game is lost)
      await page.evaluate(() => document.activeElement && document.activeElement.blur());
      await away(page, 5 * 60 * 1000);
      check('vis: input blurred after 5min -> Live', (await activeTab(page)) === 'Live');
      await tab(page, 'Log Game');
      const afterVal = await page.locator('#root input[aria-label="Opponent"]').inputValue().catch(() => null);
      console.log(`INFO  (observation) unfocused Log Game draft after a resume jump: opponent field = ${JSON.stringify(afterVal)} (was "Half typed")`);
      // Focused textarea / select / contentEditable checked via a synthetic focused element in the app root
      await tab(page, 'Season');
      for (const kind of ['textarea', 'select', 'ce']) {
        await page.evaluate(k => { const el = document.createElement(k === 'ce' ? 'div' : k); if (k === 'ce') el.contentEditable = 'true'; if (k === 'select') el.innerHTML = '<option>a</option>'; el.id = '__probe'; el.tabIndex = 0; document.body.appendChild(el); el.focus(); }, kind);
        await away(page, 5 * 60 * 1000);
        const tk = await activeTab(page);
        check(`vis: focused ${kind} -> no switch`, tk === 'Season', tk);
        await page.evaluate(() => document.getElementById('__probe').remove());
      }
      // Game ended while away -> no switch
      await page.evaluate(() => window.__setLive('demo', null)); await page.waitForTimeout(300);
      await away(page, 5 * 60 * 1000);
      check('vis: no game -> no switch', (await activeTab(page)) === 'Season', await activeTab(page));
      // Game ends *while hidden* -> no switch
      await page.evaluate(g => window.__setLive('demo', { ...g, date: window.__d(0) }), GAME); await page.waitForTimeout(300);
      check('vis: game restarted remotely while visible -> no switch', (await activeTab(page)) === 'Season');
      await page.evaluate(() => { window.__hidden = true; document.dispatchEvent(new Event('visibilitychange')); window.__nowOff += 300000; window.__setLive('demo', null); });
      await page.waitForTimeout(300);
      await page.evaluate(() => { window.__hidden = false; document.dispatchEvent(new Event('visibilitychange')); }); await page.waitForTimeout(300);
      check('vis: game ended while hidden -> no switch', (await activeTab(page)) === 'Season', await activeTab(page));
      // visible event without a prior hidden (hiddenAt null) -> no switch
      await page.evaluate(g => window.__setLive('demo', { ...g, date: window.__d(0) }), GAME); await page.waitForTimeout(300);
      await page.evaluate(() => { window.__nowOff += 600000; document.dispatchEvent(new Event('visibilitychange')); }); await page.waitForTimeout(300);
      check('vis: visible event with no prior hide -> no switch', (await activeTab(page)) === 'Season');
      // Security: the visibility jumps wrote nothing
      const calls = await page.evaluate(() => window.__fbCalls);
      check('vis jumps: no live-game writes', !calls.some(c => /mutateLive|startLive|claimLive/.test(c)), JSON.stringify(calls));
      check('no page errors (case 7)', errs.length === 0, errs.join(' | '));
      await ctx.close();
    }
    // 8. Remount App (auth null -> user): listener cleaned up, no duplicate jumps, armed again
    {
      const { ctx, page, errs } = await openApp(browser, port, PH, one(GAME));
      check('remount setup: on Live', (await activeTab(page)) === 'Live');
      for (let i = 0; i < 3; i++) {
        await page.evaluate(() => { const cb = window.__authCb; cb(null); });
        await page.waitForTimeout(300);
        await page.evaluate(() => { window.__authCb(window.__authUser); });
        await page.waitForSelector('button:has-text("TEAM")', { timeout: 15000 }); await page.waitForTimeout(500);
      }
      const n = await page.evaluate(() => window.__visListeners.size);
      check('after 3 App remounts: exactly one visibilitychange listener', n === 1, String(n));
      check('after remount: reopened on Live (one-shot re-armed on mount)', (await activeTab(page)) === 'Live', await activeTab(page));
      // Count setTab invocations indirectly: go to Season, away 2min, should be Live; then tap Season; nothing else flips it
      await tab(page, 'Season'); await away(page, 120000);
      check('after remount: visibility jump works once', (await activeTab(page)) === 'Live');
      await tab(page, 'Season'); await page.waitForTimeout(500);
      check('after remount: no delayed duplicate jump', (await activeTab(page)) === 'Season');
      check('no page errors (case 8)', errs.length === 0, errs.join(' | '));
      await ctx.close();
    }
    // 9. Two-pane (unfolded Duo landscape): order unchanged; also opens on Live
    {
      const UL = { w: 951, h: 669, r: 84, b: 34, sa: true };
      const roster = ROSTER.map(p => p.id === 'r' ? { ...p } : p);
      const { ctx, page, errs } = await openApp(browser, port, UL, one(GAME));
      check('two-pane: opens on Live', (await activeTab(page)) === 'Live', await activeTab(page));
      const info = await page.evaluate(() => {
        const find = re => [...document.querySelectorAll('#root p, #root button')].find(e => re.test(e.textContent));
        const g = find(/^IN THE GAME$/), a = find(/^AVAILABLE TO PITCH$/), d = find(/^GAME IN PROGRESS$/), l = find(/Log Complete Game/);
        if (!g || !a || !d || !l) return { missing: [!!g, !!a, !!d, !!l] };
        const r = e => e.getBoundingClientRect();
        const F = Node.DOCUMENT_POSITION_FOLLOWING;
        return { gx: r(g).left, ax: r(a).left, dx: r(d).left, lx: r(l).left, ay: r(a).top, dy: r(d).top, gy: r(g).top, ly: r(l).top,
          aBeforeD: !!(a.compareDocumentPosition(d) & F), gBeforeL: !!(g.compareDocumentPosition(l) & F) };
      });
      check('two-pane: IN THE GAME + Log on the left, AVAILABLE + GAME IN PROGRESS on the right', info.gx < info.ax && Math.abs(info.gx - info.lx) < 40 && Math.abs(info.ax - info.dx) < 40, JSON.stringify(info));
      check('two-pane: right pane order available above details; left pane game above log', info.aBeforeD && info.ay < info.dy && info.gBeforeL && info.gy < info.ly, JSON.stringify(info));
      // bring in a pitcher in two-pane: no throw
      await page.locator('button[aria-label^="Bring in Wyatt"]').click(); await page.waitForTimeout(800);
      check('two-pane: bring in pitcher works', /Wyatt/.test(await bodyText(page)));
      check('no page errors (case 9)', errs.length === 0, errs.join(' | '));
      await ctx.close();
    }
    // 10. Setup screen (no game) on Live phone: untouched sanity - Start form shows
    {
      const { ctx, page, errs } = await openApp(browser, port, PH, one(null));
      await tab(page, 'Live');
      const t = await bodyText(page);
      check('setup screen (no game) still renders a Start control', /Start/i.test(t) && !/IN THE GAME/.test(t), t.slice(0, 300));
      check('no page errors (case 10)', errs.length === 0, errs.join(' | '));
      await ctx.close();
    }
  } catch (e) {
    failed++; console.log('FAIL  harness exception: ' + (e && e.stack || e));
  } finally {
    await browser.close(); server.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
