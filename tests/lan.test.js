const test = require('node:test');
const assert = require('node:assert/strict');
const { WebSocket } = require('ws');
const http = require('node:http');
const jsQR = require('jsqr');
const { PNG } = require('pngjs');
const get = url => new Promise((resolve,reject) => http.get(url, { agent: false }, r => {
  const chunks = []; r.on('data', d => chunks.push(d)); r.on('end', () => resolve({ status: r.statusCode, headers: r.headers, body: Buffer.concat(chunks) }));
  r.on('error', reject);
}).on('error', reject));
const N = require('../src/net');
const T = require('../src/table');
const { createLocalServer } = require('../server/local');

const room = 'ABC234';
const identity = (i) => i.toString(16).padStart(32, '0');
const waitFor = async (fn) => {
  const end = Date.now() + 3000;
  while (!fn()) {
    if (Date.now() > end) throw new Error('Не дождался состояния');
    await new Promise(r => setTimeout(r, 10));
  }
};
async function env(t) {
  const srv = createLocalServer({ getAddresses: () => ['127.0.0.2', '127.0.0.1'] });
  await srv.start(0);
  t.after(() => srv.stop());
  const port = srv.server.address().port;
  const origin = 'http://127.0.0.1:' + port;
  return { origin, remoteOrigin: 'http://127.0.0.2:' + port };
}
const open = (origin, params) => N.lanTransport(WebSocket, origin.replace('http:', 'ws:') + '/local/ws', params, 1500,
  { origin });
function client(tr, name) {
  return N.createClient(tr, 'gm', { name, key: 'untrusted-key' });
}
test('локальный сервер: 8 игроков, девятый отклонён, повторный вход и обмен действиями', async t => {
  const { origin } = await env(t);
  const gm = await open(origin, { role: 'gm', room });
  const host = N.createHost(gm, T.newState('dnd5e'));
  host.act({ type: 'scene.add', scene: { name: 'Таверна', w: 500, h: 500 } });
  host.act({ type: 'token.add', token: { name: 'Секрет', kind: 'npc', hidden: true } });
  const players = [];
  for (let i = 1; i <= 8; i++) {
    const tr = await open(origin, { role: 'player', room, identity: identity(i) });
    players.push(client(tr, 'Игрок ' + i));
  }
  await waitFor(() => players.every(p => p.view && Object.keys(p.view.players).length === 8));
  assert.equal(new Set(players.map(p => p.you)).size, 8);
  assert.ok(players.every(p => p.you !== 'untrusted-key'), 'сервер не доверяет присланному публичному ключу');
  const a = players[0], b = players[1];
  host.act({ type: 'token.add', token: { name: 'Фишка A', kind: 'pc', owner: a.you, x: 25, y: 25 } });
  await waitFor(() => b.view.scenes[0].tokens.some(x => x.name === 'Фишка A'));
  const token = a.view.scenes[0].tokens.find(x => x.name === 'Фишка A');
  let denied = '';
  b.onError = e => { denied = e; };
  b.act({ type: 'token.move', tokenId: token.id, x: 125, y: 25, actor: a.you });
  await waitFor(() => denied);
  assert.equal(T.activeScene(host.state).tokens.find(x => x.id === token.id).x, 25);
  a.act({ type: 'token.move', tokenId: token.id, x: 125, y: 25 });
  await waitFor(() => b.view.scenes[0].tokens.find(x => x.id === token.id).x === 125);
  assert.ok(players.every(p => !p.view.scenes[0].tokens.some(x => x.name === 'Секрет')));
  await assert.rejects(open(origin, { role: 'player', room, identity: identity(9) }), /8/);
  await assert.rejects(open(origin, { role: 'player', room, identity: identity(1) }), /уже/i);
  players[0].act({ type: 'chat.say', text: 'Привет' });
  await waitFor(() => host.state.chat.some(x => x.text === 'Привет') && players[7].view.chat.some(x => x.text === 'Привет'));
  host.act({ type: 'chat.say', text: 'Ответ мастера' });
  await waitFor(() => players.every(p => p.view.chat.some(x => x.text === 'Ответ мастера')));
  const old = players[0].you;
  players[0].close();
  await waitFor(() => Object.keys(host.peers).length === 7);
  const rejoined = client(await open(origin, { role: 'player', room, identity: identity(1) }), 'Игрок 1');
  await waitFor(() => rejoined.view);
  assert.equal(rejoined.you, old, 'при повторном входе сохраняется идентификатор игрока');
  assert.equal(Object.keys(host.peers).length, 8);
  let lost = '';
  rejoined.onError = e => { lost = e; };
  host.close();
  await waitFor(() => /потеряна/.test(lost));
  await assert.rejects(open(origin, { role: 'player', room, identity: identity(2) }), /не открыт/i);
});
test('локальный сервер: неправильный код, запрет второго мастера и сетевого мастера, проверка связи', async t => {
  const { origin, remoteOrigin } = await env(t);
  const probe = await open(origin, { role: 'probe' });
  probe.close();
  const gm = await open(origin, { role: 'gm', room });
  await assert.rejects(open(origin, { role: 'gm', room }), /уже/i);
  await assert.rejects(open(origin, { role: 'player', room: 'ZZZ234', identity: identity(1) }), /код/i);
  await assert.rejects(open(origin, { role: 'player', room, identity: 'bad' }), /идентификатор/i);
  if (remoteOrigin) {
    await assert.rejects(open(remoteOrigin, { role: 'gm', room }), /ПК мастера/i);
    const p = await open(remoteOrigin, { role: 'player', room, identity: identity(1) });
    p.close();
  }
  // Запрос из другого origin не должен открыть WebSocket.
  await assert.rejects(N.lanTransport(WebSocket, origin.replace('http:', 'ws:') + '/local/ws',
    { role: 'probe' }, 1500, { origin: 'http://evil.test' }));
  gm.close();
});
test('локальный сервер: HTML, QR-код и непубличные файлы', async t => {
  const { origin, remoteOrigin } = await env(t);
  const html = (await get(origin)).body.toString();
  assert.match(html, /RPG_LAN/);
  assert.doesNotMatch(html, /<link[^>]+https:\/\/fonts/);
  assert.equal((await get(origin + '/package.json')).status, 404);
  assert.equal((await get(origin + '/local/qr?address=evil.test&room=' + room)).status, 400);
  const gm = await open(origin, { role: 'gm', room });
  const qr = await get(origin + '/local/qr?address=127.0.0.1&room=' + room);
  assert.equal(qr.status, 200);
  assert.equal(qr.headers['content-type'], 'image/png');
  assert.equal(qr.body.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  const png = PNG.sync.read(qr.body);
  const decoded = jsQR(new Uint8ClampedArray(png.data), png.width, png.height);
  assert.equal(decoded?.data, origin + '/?room=' + room + '#join', 'QR содержит точную ссылку');
  if (remoteOrigin) {
    assert.equal((await get(remoteOrigin + '/local/qr?address=127.0.0.1&room=' + room)).status, 403);
  }
  gm.close();
});
