// Schach zu zweit: tiny server for two players.
// Serves the static site from ./public and syncs one game per room key
// with Server-Sent Events (GET /events) and plain POSTs (POST /state).
// Game state and the list of finished games (Bestenliste) live in memory; both browsers keep a copy and resend it
// after a server restart, so a game survives the free plan's sleep.
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const PUB = path.join(__dirname, 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' };
const rooms = new Map();

const okKey = k => typeof k === 'string' && /^[a-z0-9]{6,32}$/.test(k);
function room(k) {
  if (!rooms.has(k)) rooms.set(k, { state: null, clients: new Set(), touched: Date.now() });
  const r = rooms.get(k); r.touched = Date.now(); return r;
}
function send(c, obj) { try { c.res.write(`data: ${JSON.stringify(obj)}\n\n`); } catch (e) {} }
function peers(r) { const seats = [...r.clients].map(c => c.seat); for (const c of r.clients) send(c, { type: 'peers', seats }); }

function clean(d) {
  if (!d || typeof d !== 'object') return null;
  const seq = Number.isInteger(d.seq) && d.seq >= 0 ? d.seq : null;
  if (seq === null) return null;
  const str = (v, n) => typeof v === 'string' ? v.slice(0, n) : '';
  const names = d.names && typeof d.names === 'object' ? d.names : {};
  const hist = Array.isArray(d.history) ? d.history.slice(-500).map(cleanGame).filter(Boolean) : [];
  return {
    history: hist,
    game: Number.isInteger(d.game) && d.game >= 0 ? d.game : 0,
    pgn: str(d.pgn, 12000),
    names: { w: str(names.w, 20) || 'Weiß', b: str(names.b, 20) || 'Schwarz' },
    result: d.result ? str(d.result, 120) : null,
    offer: d.offer === 'w' || d.offer === 'b' ? d.offer : null,
    seq,
    at: Date.now()
  };
}

function cleanGame(g) {
  if (!g || typeof g !== 'object' || typeof g.id !== 'string') return null;
  return {
    id: g.id.slice(0, 40),
    at: Number.isFinite(g.at) ? g.at : Date.now(),
    winner: g.winner === 'w' || g.winner === 'b' ? g.winner : null,
    text: typeof g.text === 'string' ? g.text.slice(0, 120) : '',
    names: { w: String((g.names || {}).w || 'Weiß').slice(0, 20), b: String((g.names || {}).b || 'Schwarz').slice(0, 20) },
    plies: Number.isInteger(g.plies) ? g.plies : 0
  };
}
// union of finished games by id, oldest first
function mergeHistory(a, b) {
  const m = new Map();
  for (const g of [...(a || []), ...(b || [])]) if (g && !m.has(g.id)) m.set(g.id, g);
  return [...m.values()].sort((x, y) => x.at - y.at).slice(-500);
}

function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (req.method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '86400' }); return res.end(); }
  const key = url.searchParams.get('room');

  if (url.pathname === '/healthz') return json(res, 200, { ok: true });

  if (url.pathname === '/events' && req.method === 'GET') {
    if (!okKey(key)) return json(res, 400, { error: 'room' });
    const seat = ['w', 'b', 'both'].includes(url.searchParams.get('seat')) ? url.searchParams.get('seat') : '';
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write('retry: 2000\n\n');
    const r = room(key), c = { res, seat };
    r.clients.add(c);
    send(c, { type: 'state', state: r.state });
    peers(r);
    req.on('close', () => { r.clients.delete(c); peers(r); });
    return;
  }

  if (url.pathname === '/state' && req.method === 'POST') {
    if (!okKey(key)) return json(res, 400, { error: 'room' });
    let body = '';
    req.on('data', ch => { body += ch; if (body.length > 200000) req.destroy(); });
    req.on('end', () => {
      let d; try { d = clean(JSON.parse(body)); } catch (e) { d = null; }
      if (!d) return json(res, 400, { error: 'state' });
      const r = room(key);
      if (r.state && d.seq <= r.state.seq) {
        // keep any finished games the client knows about
        const merged = mergeHistory(r.state.history, d.history);
        if (merged.length !== (r.state.history || []).length) { r.state.history = merged; for (const c of r.clients) send(c, { type: 'state', state: r.state }); }
        return json(res, 409, { state: r.state });
      }
      d.history = mergeHistory(r.state && r.state.history, d.history);
      r.state = d;
      for (const c of r.clients) send(c, { type: 'state', state: d });
      json(res, 200, { ok: true, seq: d.seq });
    });
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
  let p = decodeURIComponent(url.pathname);
  if (p === '/') p = '/index.html';
  const file = path.normalize(path.join(PUB, p));
  if (!file.startsWith(PUB + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Nicht gefunden'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': p.endsWith('.html') ? 'no-cache' : 'public, max-age=300' });
    res.end(data);
  });
});

// keep SSE connections open through proxies, forget idle rooms after 30 days
setInterval(() => {
  for (const [k, r] of rooms) {
    for (const c of r.clients) { try { c.res.write(': ping\n\n'); } catch (e) {} }
    if (!r.clients.size && Date.now() - r.touched > 30 * 864e5) rooms.delete(k);
  }
}, 25000);

server.listen(PORT, () => console.log('Schach zu zweit läuft auf Port ' + PORT));
