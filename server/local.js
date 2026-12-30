// Local-only HTTP/WebSocket relay. Game state stays in the GM browser.
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { networkInterfaces } = require('node:os');
const { createHash } = require('node:crypto');
const { WebSocketServer, WebSocket } = require('ws');
const QRCode = require('qrcode');

const MAX_PLAYERS = 8;
const MAX_PAYLOAD = 32 * 1024 * 1024;
const ROOM = /^[A-Z0-9]{6}$/;
function addresses() {
  try {
    return [...new Set(Object.values(networkInterfaces()).flat()
      .filter(n => n && n.family === 'IPv4' && !n.internal).map(n => n.address)), '127.0.0.1'];
  } catch { return ['127.0.0.1']; }
}
const isLoopback = req => req.socket.remoteAddress === '127.0.0.1' || req.socket.remoteAddress === '::ffff:127.0.0.1' || req.socket.remoteAddress === '::1';
const isObject = x => x && typeof x === 'object' && !Array.isArray(x);

function createLocalServer({ indexPath = path.join(__dirname, '..', 'dist', 'index.html'), getAddresses = addresses } = {}) {
  // Read only the built application, not arbitrary paths on the master's machine.
  const html = fs.readFileSync(indexPath, 'utf8').replace(/<link\b[^>]*https:\/\/fonts\.[^>]*>\s*/g, '');
  let gm = null;
  let room = null;
  const players = new Map();
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD, perMessageDeflate: false });
  const port = () => server.address().port;
  const allowedHost = req => ['localhost', ...getAddresses()].some(a => req.headers.host === a + ':' + port());
  const masterRequest = req => isLoopback(req) && ['127.0.0.1', 'localhost'].some(a => req.headers.host === a + ':' + port());
  const send = (ws, frame) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (ws.bufferedAmount > MAX_PAYLOAD * 2) { ws.terminate(); return; }
    ws.send(JSON.stringify(frame), err => { if (err) ws.terminate(); });
  };
  const refuse = (ws, error) => { send(ws, { t: 'error', error }); ws.close(1008); };
  const invite = (address, code) => 'http://' + address + ':' + port() + '/?room=' + code + '#join';
  const server = http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const reply = (status, content, type = 'text/plain; charset=utf-8') => {
      res.writeHead(status, { 'Content-Type': type }); res.end(content);
    };
    if (!allowedHost(req)) return reply(403, 'Недопустимый адрес сервера');
    if (req.method !== 'GET') return reply(405, 'Только GET');
    let url;
    try { url = new URL(req.url, 'http://' + req.headers.host); } catch { return reply(400, 'Некорректный адрес'); }
    if (url.pathname === '/' || url.pathname === '/index.html') {
      const master = masterRequest(req);
      const config = { master, addresses: master ? getAddresses() : [] };
      // An explicit local marker; the GitHub/Cloudflare static artifact is unchanged.
      const doc = '<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">'
        + '<script>window.RPG_LAN=' + JSON.stringify(config) + ';</script></head><body>' + html + '</body></html>';
      res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' ws://" + req.headers.host + "; object-src 'none'; frame-ancestors 'none'; base-uri 'none'");
      return reply(200, doc, 'text/html; charset=utf-8');
    }
    if (url.pathname === '/local/qr') {
      if (!masterRequest(req)) return reply(403, 'Только на ПК мастера');
      const address = url.searchParams.get('address');
      const code = url.searchParams.get('room');
      if (!getAddresses().includes(address) || !gm || code !== room) return reply(400, 'Стол или адрес недоступен');
      try {
        return reply(200, await QRCode.toBuffer(invite(address, code), { width: 280, margin: 4, errorCorrectionLevel: 'M' }), 'image/png');
      } catch { return reply(500, 'Не удалось создать QR-код'); }
    }
    if (url.pathname === '/favicon.ico') return reply(204, '');
    return reply(404, 'Не найдено');
  });

  server.on('upgrade', (req, socket, head) => {
    // Same-origin only, including exact port; prevents an unrelated website from
    // controlling the localhost master or probing the private network.
    if (!allowedHost(req) || req.url !== '/local/ws' || req.headers.origin !== 'http://' + req.headers.host
      || wss.clients.size >= 32) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return;
    }
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
  });
  wss.on('connection', (ws, req) => {
    let role = null, id = null;
    let joined = false;
    ws.alive = true;
    ws.on('pong', () => { ws.alive = true; });
    ws.on('error', () => ws.terminate());
    let timer = setTimeout(() => refuse(ws, 'Время регистрации истекло'), 5000);
    ws.on('message', (data, binary) => {
      if (binary || (role !== 'gm' && data.length > 64 * 1024)) return refuse(ws, 'Недопустимый размер или формат сообщения');
      let frame;
      try { frame = JSON.parse(data.toString()); } catch { return refuse(ws, 'Некорректное сообщение'); }
      if (!isObject(frame)) return refuse(ws, 'Некорректное сообщение');
      if (!role) {
        if (frame.t !== 'register') return refuse(ws, 'Требуется регистрация');
        if (frame.role === 'probe') {
          clearTimeout(timer); role = 'probe';
          send(ws, { t: 'ready', id: 'probe' }); ws.close(); return;
        }
        if (typeof frame.room !== 'string' || !ROOM.test(frame.room)) return refuse(ws, 'Неверный код стола');
        if (frame.role === 'gm') {
          if (!masterRequest(req)) return refuse(ws, 'Мастер доступен только на ПК мастера (127.0.0.1)');
          if (gm) return refuse(ws, 'Стол мастера уже открыт в другом окне');
          gm = ws; room = frame.room; role = 'gm'; id = 'gm';
        } else if (frame.role === 'player') {
          if (!gm) return refuse(ws, 'Стол мастера не открыт');
          if (room !== frame.room) return refuse(ws, 'Неверный код стола');
          if (typeof frame.identity !== 'string' || !/^[a-f0-9]{32}$/.test(frame.identity)) return refuse(ws, 'Неверный идентификатор игрока');
          // Public actor ID derived from a private device secret. Ignore any
          // identity/from/role supplied in action or hello frames.
          id = 'p-' + createHash('sha256').update(frame.identity).digest('hex').slice(0, 32);
          if (players.has(id)) return refuse(ws, 'Этот игрок уже подключён');
          if (players.size >= MAX_PLAYERS) return refuse(ws, 'Стол заполнен: максимум 8 игроков');
          role = 'player'; players.set(id, ws);
        } else return refuse(ws, 'Неизвестная роль');
        clearTimeout(timer);
        if (role === 'player') timer = setTimeout(() => refuse(ws, 'Игрок не присоединился вовремя'), 10000);
        send(ws, { t: 'ready', id }); return;
      }
      if (frame.t !== 'message' || !isObject(frame.msg)) return refuse(ws, 'Некорректное сообщение');
      const msg = frame.msg;
      if (role === 'gm') {
        if (gm !== ws || !['state', 'asset', 'error'].includes(msg.t)) return;
        if (typeof frame.to === 'string') send(players.get(frame.to), { t: 'message', from: 'gm', msg });
      } else if (role === 'player' && players.get(id) === ws && frame.to === 'gm') {
        if (!gm) return refuse(ws, 'Стол мастера не открыт');
        if (msg.t === 'hello' && !joined) {
          if (typeof msg.name !== 'string' || !msg.name.trim()) return refuse(ws, 'Нужно имя');
          joined = true; clearTimeout(timer);
          send(gm, { t: 'message', from: id, msg: { t: 'hello', name: msg.name.slice(0, 40), key: id } });
        } else if (msg.t === 'action' && joined && isObject(msg.action) && typeof msg.action.type === 'string'
          && /^[a-z]+\.[a-zA-Z]+$/.test(msg.action.type)) {
          send(gm, { t: 'message', from: id, msg: { t: 'action', action: msg.action } });
        }
      }
    });
    ws.on('close', () => {
      clearTimeout(timer);
      if (role === 'gm' && gm === ws) {
        gm = null; room = null;
        const current = [...players.values()]; players.clear();
        current.forEach(p => p.close(1001, 'GM disconnected'));
      } else if (role === 'player' && players.get(id) === ws) {
        players.delete(id); send(gm, { t: 'closed', id });
      }
    });
  });
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.alive) ws.terminate();
      else { ws.alive = false; ws.ping(); }
    }
  }, 15000);
  heartbeat.unref();
  return {
    server,
    start(p = 8787) { return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(p, '0.0.0.0', () => { server.removeListener('error', reject); resolve(); });
    }); },
    async stop() {
      clearInterval(heartbeat);
      for (const ws of wss.clients) ws.terminate();
      await new Promise(resolve => wss.close(resolve));
      await new Promise(resolve => server.close(resolve));
    },
  };
}

if (require.main === module) {
  const { execFile } = require('node:child_process');
  const p = Number(process.env.RPG_PORT || 8787);
  if (!Number.isInteger(p) || p < 1024 || p > 65535) { console.error('Invalid RPG_PORT (1024-65535)'); process.exit(1); }
  const local = createLocalServer();
  local.start(p).then(() => {
    const gm = 'http://127.0.0.1:' + p + '/#gm';
    console.log('GM: ' + gm);
    console.log('Trusted LAN/VPN only. Do not forward the port. Keep this window open.');
    console.log('Player network addresses:', addresses().filter(a => a !== '127.0.0.1').join(', ') || '(no LAN IPv4)');
    if (process.platform === 'win32') execFile('rundll32.exe', ['url.dll,FileProtocolHandler', gm], err => { if (err) console.log('Open GM URL manually.'); });
  }).catch(e => { console.error('Cannot start local server:', e.message); process.exit(1); });
  process.once('SIGINT', () => local.stop().then(() => process.exit(0)));
  process.once('SIGTERM', () => local.stop().then(() => process.exit(0)));
}
module.exports = { createLocalServer, addresses, MAX_PLAYERS };
