const test = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { startLan } = require('../lan-server');

test('VPN: мастер и игрок в разных браузерных сессиях, без внешней сети', async (t) => {
  const server = await startLan({ host: '127.0.0.2', port: 0 });
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined });
  t.after(() => browser.close());
  const errors = [];
  const blocked = [];
  async function newPage() {
    const context = await browser.newContext();
    await context.route('**/*', (route) => {
      const url = new URL(route.request().url());
      if ([server.masterUrl, server.playerUrl].includes(url.origin)) return route.continue();
      blocked.push(url.origin);
      return route.abort();
    });
    const page = await context.newPage();
    page.on('pageerror', (error) => errors.push(error.message));
    return page;
  }
  const gm = await newPage();
  await gm.goto(server.masterUrl + '/#gm');
  await gm.waitForFunction(() => document.querySelector('#netState')?.textContent.includes('LAN/VPN'));
  const code = await gm.textContent('#roomCode');

  const player = await newPage();
  await player.goto(server.playerUrl + '/');
  assert.equal(await player.locator('[data-role="gm"]').count(), 0);
  await player.goto(server.playerUrl + '/#gm');
  await player.waitForURL('**/#join');
  await player.fill('#joinName', 'Аня');
  await player.fill('#joinCode', code === 'ZZZZZZ' ? 'YYYYYY' : 'ZZZZZZ');
  await player.click('#joinGo');
  await player.waitForFunction(() => /не найден/.test(document.querySelector('#joinMsg').textContent));
  await player.fill('#joinCode', code);
  await player.click('#joinGo');
  await player.waitForSelector('#tbl');

  await gm.click('[data-tab="scenes"]');
  await gm.fill('#sceneName', 'Таверна');
  await gm.setInputFiles('#sceneImage', {
    name: 'map.png', mimeType: 'image/png',
    buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aHyoAAAAASUVORK5CYII=', 'base64'),
  });
  await gm.click('#sceneAdd');
  const hasMap = () => document.querySelector('#mapBg')?.style.backgroundImage.includes('data:image/');
  await player.waitForFunction(hasMap);
  await player.fill('#chatText', 'Открываю дверь');
  await player.click('#chatSend');
  await gm.waitForFunction(() => /Открываю дверь/.test(document.querySelector('#chatLog').textContent));

  gm.once('dialog', (dialog) => dialog.accept());
  await gm.goto(server.masterUrl + '/#join');
  await gm.waitForSelector('#joinForm');
  await player.waitForFunction(() => /связь потеряна/.test(document.querySelector('#netState').textContent));
  await gm.goto(server.masterUrl + '/#gm');
  await gm.waitForFunction(() => document.querySelector('#netState')?.textContent.includes('LAN/VPN'));
  assert.equal(await gm.textContent('#roomCode'), code);
  await player.click('#leave');
  await player.goto(server.playerUrl + '/#join');
  await player.fill('#joinName', 'Аня');
  await player.fill('#joinCode', code);
  await player.click('#joinGo');
  await player.waitForFunction(hasMap);
  assert.deepEqual(blocked, []);
  assert.deepEqual(errors, []);
});
