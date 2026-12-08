// Bot de Discord: avisa cuando alguno de los perfiles juega una jugada brillante.
// Lo ejecuta GitHub Actions cada 15 minutos (ver .github/workflows/brilliant-bot.yml).
import { Chess } from 'chess.js';
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const USERS = ['luispok', 'xmanutral', 'NoobBacon', 'kirito_kun1'];
const SITE = process.env.SITE_URL || 'https://imluispok.github.io/ajedrez/';
const WEBHOOK = process.env.DISCORD_WEBHOOK || '';
const DEPTH = +(process.env.DEPTH || 14);
const LOOKBACK_H = +(process.env.LOOKBACK_HOURS || 0);
const DRY = process.env.DRY_RUN === '1';
const STATE_FILE = path.join(DIR, 'estado.json');
const UA = 'ajedrez-discord-bot (github.com/Imluispok/ajedrez)';
const fetchJson = async u => { const r = await (globalThis.TEST_FETCH || fetch)(u, { headers: { 'User-Agent': UA } }); if (!r.ok) throw new Error(`${u} -> ${r.status}`); return r.json(); };

/* ---------- motor ---------- */
const require = createRequire(import.meta.url);
const SF = path.join(path.dirname(require.resolve('stockfish/package.json')), 'src', 'stockfish-17.1-lite-single-03e3232.js');
class Engine {
  constructor() {
    this.p = spawn(process.execPath, [SF], { stdio: ['pipe', 'pipe', 'inherit'] });
    this.buf = ''; this.cb = null;
    this.p.stdout.on('data', d => { this.buf += d; let i; while ((i = this.buf.indexOf('\n')) >= 0) { const l = this.buf.slice(0, i).trim(); this.buf = this.buf.slice(i + 1); if (this.cb) this.cb(l); } });
  }
  send(c) { this.p.stdin.write(c + '\n'); }
  wait(tok) { return new Promise(res => { this.cb = l => { if (l.startsWith(tok)) { this.cb = null; res(); } }; }); }
  async init() { const w = this.wait('uciok'); this.send('uci'); await w; this.send('setoption name MultiPV value 2'); this.send('setoption name Hash value 64'); const r = this.wait('readyok'); this.send('isready'); await r; }
  go(fen, depth) { return new Promise(res => { const L = []; this.cb = l => { if (l.startsWith('info') && l.includes(' pv ')) { const o = parseInfo(l); if (!o.bound && o.pv) L[o.mpv - 1] = o; } else if (l.startsWith('bestmove')) { this.cb = null; res(L.filter(Boolean)); } }; this.send('position fen ' + fen); this.send('go depth ' + depth); }); }
  quit() { try { this.send('quit'); } catch (e) { } setTimeout(() => this.p.kill(), 500); }
}
function parseInfo(l) { const t = l.split(' '), o = { mpv: 1 }; for (let i = 0; i < t.length; i++) { const k = t[i];
  if (k === 'depth') o.depth = +t[++i]; else if (k === 'multipv') o.mpv = +t[++i];
  else if (k === 'score') { const ty = t[++i], v = +t[++i]; if (ty === 'cp') o.cp = v; else o.mate = v; if (t[i + 1] === 'lowerbound' || t[i + 1] === 'upperbound') { o.bound = 1; i++; } }
  else if (k === 'pv') { o.pv = t.slice(i + 1); break; } } return o; }
function conv(l, turn) { const s = turn === 'w' ? 1 : -1, o = { pv: l.pv };
  if (l.mate != null) { o.mate = l.mate * s; o.wp = o.mate > 0 ? 1 : 0; } else { o.cp = l.cp * s; o.wp = 1 / (1 + Math.exp(-0.00368208 * o.cp)); } return o; }
async function evalPos(E, fen, depth) { const c = new Chess(fen), turn = c.turn();
  if (c.isCheckmate()) return { wp: turn === 'w' ? 0 : 1, lines: [], end: 1 };
  if (c.isDraw() || c.isStalemate()) return { wp: .5, lines: [], end: 1 };
  const L = (await E.go(fen, depth)).map(l => conv(l, turn));
  return L.length ? { wp: L[0].wp, lines: L, mate: L[0].mate } : { wp: .5, lines: [] }; }

/* ---------- clasificación (la misma lógica que la web) ---------- */
const VAL = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
let BOOK = { book: {} }; try { BOOK = JSON.parse(readFileSync(path.join(DIR, '..', 'openings.json'), 'utf8')); } catch (e) { }
const epd = f => f.split(' ').slice(0, 4).join(' ');
function capGain(ch, sq) { const v = ch.get(sq); if (!v || v.type === 'k') return 0; let best = 0;
  for (const m of ch.moves({ verbose: true }).filter(m => m.to === sq)) { ch.move(m); const re = ch.moves({ verbose: true }).some(r => r.to === sq); ch.undo(); best = Math.max(best, VAL[v.type] - (re ? VAL[m.piece] : 0)); } return best; }
function nullFen(f) { const p = f.split(' '); p[1] = p[1] === 'w' ? 'b' : 'w'; p[3] = '-'; return p.join(' '); }
function sacrifice(m) { const after = new Chess(m.after); if (after.isGameOver()) return 0;
  let before = null; if (!new Chess(m.before).inCheck()) { try { before = new Chess(nullFen(m.before)); } catch (e) { } }
  let sac = 0; for (const row of after.board()) for (const p of row) { if (!p || p.color !== m.color || p.type === 'k') continue;
    let g = capGain(after, p.square); if (g < 2) continue;
    if (p.square === m.to) g -= m.captured ? VAL[m.captured] : 0; else if (before) g -= capGain(before, p.square); sac = Math.max(sac, g); } return sac; }
function judge(m, a, b, prev, prevMove, idx) { const me = m.color === 'w', P = x => me ? x : 1 - x;
  const wb = P(a.wp), wa = P(b.wp), loss = Math.max(0, wb - wa), uci = m.from + m.to + (m.promotion || '');
  const best = a.lines[0], isBest = !!best && best.pv[0] === uci, r = { loss, isBest };
  const bm = best && best.mate != null && (me ? best.mate > 0 : best.mate < 0);
  if (idx < 40 && epd(m.after) in BOOK.book && (idx === 0 || prev?.k === 'book')) { r.k = 'book'; return r; }
  if (new Chess(m.before).moves().length === 1) { r.k = 'best'; return r; }
  if (isBest || loss < .003) r.k = 'best'; else if (loss < .02) r.k = 'excellent'; else if (loss < .05) r.k = 'good';
  else if (loss < .1) r.k = 'inaccuracy'; else if (loss < .2) r.k = 'mistake'; else r.k = 'blunder';
  if (loss <= .02) { const s = sacrifice(m), mateAfter = b.mate != null && (me ? b.mate > 0 : b.mate < 0);
    if (s >= 2 && (mateAfter || (wa >= .5 && wb < .97))) { r.k = 'brilliant'; r.sac = s; return r; } }
  if ((r.k === 'mistake' || r.k === 'blunder') && wa >= .35 && (bm || (prev && ['mistake', 'blunder', 'miss'].includes(prev.k)))) r.k = 'miss';
  return r; }

async function analyzeGame(E, pgn) {
  const c = new Chess(); c.loadPgn(pgn); const mv = c.history({ verbose: true }); if (!mv.length) return { mv, cls: [] };
  const fens = [mv[0].before, ...mv.map(m => m.after)], EV = [], CLS = [];
  E.send('ucinewgame');
  for (let i = 0; i < fens.length; i++) {
    EV[i] = await evalPos(E, fens[i], DEPTH);
    if (i > 0) { const c0 = judge(mv[i - 1], EV[i - 1], EV[i], CLS[i - 2], mv[i - 2], i - 1);
      if (c0.isBest && c0.loss > .08 && !EV[i - 1].end) EV[i - 1] = await evalPos(E, fens[i - 1], DEPTH + 8);
      for (let j = i; j >= Math.max(1, i - 4); j--) { if (EV[j - 1].end) continue; const me = mv[j - 1].color === 'w', P = x => me ? x : 1 - x, s = EV[j];
        if (P(s.wp) > P(EV[j - 1].wp) + .001) { let mate = s.mate; if (s.end) mate = s.wp === .5 ? undefined : (s.wp === 1 ? 1 : -1); else if (mate != null && (fens[j - 1].split(' ')[1] === 'w') === (mate > 0)) mate += mate > 0 ? 1 : -1; EV[j - 1] = { ...EV[j - 1], wp: s.wp, mate }; } }
      for (let k = Math.max(0, i - 6); k < i; k++) CLS[k] = judge(mv[k], EV[k], EV[k + 1], CLS[k - 1], mv[k - 1], k); }
  }
  return { mv, cls: CLS };
}

/* ---------- Discord ---------- */
const TCN = { bullet: 'Bala', blitz: 'Blitz', rapid: 'Rápidas', daily: 'Diaria' };
async function announce(user, g, m, ply) {
  const opp = g.white.username.toLowerCase() === user.toLowerCase() ? g.black : g.white;
  const n = Math.floor(ply / 2) + 1, san = `${n}.${m.color === 'b' ? '..' : ''} ${m.san}!!`;
  const d = new Date(g.end_time * 1000), id = (g.url.match(/(\d+)\/?$/) || [])[1];
  const link = `${SITE}#p-${user}-${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${id}-${ply + 1}`;
  const body = { username: 'Jugadas brillantes', embeds: [{ color: 0x21b3a5,
    title: `💎 ${user} ha jugado una jugada brillante`,
    description: `**${san}** contra **${opp.username}** (${opp.rating}) · ${TCN[g.time_class] || g.time_class}\n\n[▶ Ver la jugada en el análisis](${link}) · [partida en chess.com](${g.url})`,
    timestamp: d.toISOString() }] };
  if (DRY || !WEBHOOK) { console.log('[sin enviar]', JSON.stringify(body)); return; }
  const r = await (globalThis.TEST_FETCH || fetch)(WEBHOOK, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!r.ok) console.log('Discord respondió', r.status);
  await new Promise(r => setTimeout(r, 1200));
}

/* ---------- principal ---------- */
export async function main() {
  const now = Math.floor(Date.now() / 1000);
  const st = existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, 'utf8')) : {};
  st.seen ||= {};
  const since = LOOKBACK_H ? now - LOOKBACK_H * 3600 : (st.since || now);
  const tracked = new Set(USERS.map(u => u.toLowerCase()));
  const games = new Map();
  for (const u of USERS) {
    try { const { archives = [] } = await fetchJson(`https://api.chess.com/pub/player/${u}/games/archives`);
      for (const a of archives.slice(-2)) { const { games: gs = [] } = await fetchJson(a);
        for (const g of gs) if (g.rules === 'chess' && g.end_time > since && !st.seen[g.url]) games.set(g.url, g); } }
    catch (e) { console.log('No pude leer', u, e.message); }
  }
  console.log(`${games.size} partidas nuevas`);
  if (games.size) { const E = new Engine(); await E.init();
    for (const g of [...games.values()].sort((a, b) => a.end_time - b.end_time)) {
      try { const { mv, cls } = await analyzeGame(E, g.pgn);
        for (let i = 0; i < mv.length; i++) { if (cls[i]?.k !== 'brilliant') continue;
          const who = mv[i].color === 'w' ? g.white.username : g.black.username;
          if (tracked.has(who.toLowerCase())) await announce(USERS.find(u => u.toLowerCase() === who.toLowerCase()), g, mv[i], i); }
        console.log('Analizada', g.url); }
      catch (e) { console.log('Error en', g.url, e.message); }
      st.seen[g.url] = g.end_time; }
    E.quit(); }
  for (const [k, t] of Object.entries(st.seen)) if (t < now - 40 * 86400) delete st.seen[k];
  st.since = Math.max(st.since || now, now - 35 * 86400);
  writeFileSync(STATE_FILE, JSON.stringify(st, null, 1));
}
if (process.argv[1] === fileURLToPath(import.meta.url)) main().then(() => process.exit(0), e => { console.error(e); process.exit(1); });
