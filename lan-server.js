const { randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { createServer } = require('node:http');
const { isIPv4 } = require('node:net');
const path = require('node:path');
const { WebSocket, WebSocketServer } = require('ws');

const LOOPBACK = '127.0.0.1';
const MAX_PACKET = 16 * 1024 * 1024;
const PLAYER_TYPES = new Set(['hello', 'action']);
const MASTER_TYPES = new Set(['asset', 'state', 'error']);

async function startLan({ host = LOOPBACK, port = 8080 } = {}) {
  if (!isIPv4(host) || host === '0.0.0.0') throw new Error('Укажите IPv4-адрес сетевого адаптера мастера.');
  const page = readFileSync(path.join(__dirname, 'dist', 'index.html'), 'utf8')
    .replace(/^<link[^\n]+https:\/\/fonts\.[^\n]+\n/gm, '');
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PACKET });
  const rooms = new Map();
  const servers = [];
  let playerUrl;

  function send(ws, packet) {
    if (ws.readyState !== WebSocket.OPEN) return;
    const data = JSON.stringify(packet);
    if (ws.bufferedAmount + Buffer.byteLength(data) > MAX_PACKET) { ws.terminate(); return; }
    ws.send(data);
  }

  function connect(ws, code, isMaster) {
    ws.on('error', () => {});
    let room = rooms.get(code);
    if ((isMaster && room) || (!isMaster && !room)) {
      ws.close(1008, isMaster ? 'room-busy' : 'room-not-found');
      return;
    }
    if (isMaster) {
      room = { master: ws, players: new Map() };
      rooms.set(code, room);
    }
    const id = isMaster ? 'gm' : randomUUID();
    if (!isMaster) room.players.set(id, ws);
    ws.on('message', (raw, binary) => {
      if (binary) { ws.close(1003); return; }
      let packet;
      try { packet = JSON.parse(raw.toString()); } catch { ws.close(1007); return; }
      const msg = packet?.msg;
      if (!msg || !(isMaster ? MASTER_TYPES : PLAYER_TYPES).has(msg.t)) return;
      const target = isMaster ? room.players.get(packet.to) : room.master;
      if (target) send(target, { from: id, msg });
    });
    ws.once('close', () => {
      if (isMaster) {
        rooms.delete(code);
        for (const player of room.players.values()) player.close(1001, 'master-left');
      } else {
        room.players.delete(id);
        send(room.master, { left: id });
      }
    });
    send(ws, { id });
  }

  async function listen(ip, requestedPort, canHost) {
    let url, authority;
    const server = createServer((req, res) => {
      if (req.headers.host !== authority || !['GET', 'HEAD'].includes(req.method) || !['/', '/index.html'].includes(req.url)) {
        res.writeHead(404).end();
        return;
      }
      const config = JSON.stringify({ canHost, playerUrl });
      const html = page.replace('<!--LAN_CONFIG-->', () => `<script>window.RPG_LAN = ${config};</script>`);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
    });
    server.on('upgrade', (req, socket, head) => {
      if (req.headers.host !== authority || req.headers.origin !== url || !req.url?.startsWith('/rpg-lan?')) {
        socket.destroy();
        return;
      }
      const { searchParams } = new URL(req.url, url);
      const code = searchParams.get('room');
      const role = searchParams.get('role');
      if (!/^[A-Z2-9]{6}$/.test(code || '') || (role !== 'player' && !(role === 'gm' && canHost))) {
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => connect(ws, code, role === 'gm'));
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(requestedPort, ip, resolve);
    });
    servers.push(server);
    authority = `${ip}:${server.address().port}`;
    url = 'http://' + authority;
    return url;
  }

  async function close() {
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  }

  try {
    const masterUrl = await listen(LOOPBACK, port, true);
    playerUrl = host === LOOPBACK ? masterUrl : await listen(host, Number(new URL(masterUrl).port), false);
    return { masterUrl, playerUrl, close };
  } catch (error) {
    await close();
    throw error;
  }
}

if (require.main === module) {
  const [host, portArg] = process.argv.slice(2);
  const port = portArg === undefined ? 8080 : Number(portArg);
  Promise.resolve().then(() => {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Укажите порт от 1 до 65535.');
    return startLan({ host, port });
  }).then(({ masterUrl, playerUrl }) => {
    console.log('Мастер: ' + masterUrl + '/#gm');
    console.log('Игроки: ' + playerUrl + '/#join');
  }).catch((error) => {
    console.error('Не удалось запустить LAN/VPN: ' + error.message);
    process.exitCode = 1;
  });
}

module.exports = { startLan };
