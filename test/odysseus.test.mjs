import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { connectOdysseus, createOdysseus, odysseusTools } from '../server/odysseus.js';

test('a fresh thread can create and target tabs through a paired desktop', async () => {
  const calls = [];
  const tabId = 'c0d80aac-1603-43c7-8971-f93014643cff';
  const devices = {
    browserPeers: () => [{ id: 'desktop' }],
    async sendBrowserCommand(device, command) {
      calls.push({ device, ...command });
      return command.action === 'status' ? { connected: false, supportsTabs: true } : { tabId };
    },
  };
  const connect = thread => connectOdysseus(thread, { available: () => false }, devices);
  const server = await odysseusTools({ connect }, 'owner', {});
  const run = (name, args) => server.tools.find(tool => tool.name === name).handler(args);
  await run('create_tab', {});
  await run('list_tabs', {});
  await run('click', { tabId, x: 30, y: 40 });
  await run('close_tab', { tabId });
  assert.deepEqual(calls.map(call => call.action), ['status', 'create_tab', 'list_tabs', 'click', 'close_tab']);
  assert.ok(calls.every(call => call.thread === 'owner' && call.device === 'desktop'));
  assert.equal(calls[3].tabId, tabId);
  assert.equal(calls[4].tabId, tabId);
});

test('a linked tab gets browser tools on the desktop and through the owner’s relay', async () => {
  const requests = [];
  const auth = [];
  const service = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    requests.push(request);
    auth.push(req.headers.authorization);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(request.action === 'status'
      ? { connected: request.thread === 'linked' }
      : { url: 'https://example.org/', text: 'Example page' }));
  });
  service.listen(0, '127.0.0.1');
  await once(service, 'listening');
  const laptop = createOdysseus({
    directory: '/test',
    entry: () => ({ port: service.address().port }),
  });
  const desktop = { connect: thread => connectOdysseus(thread, laptop) };
  let awake = true;
  const hub = { connect: thread => connectOdysseus(thread, { available: () => false }, {
    browserPeers: () => [{ id: 'laptop' }],
    sendBrowserCommand: async (id, { thread, action, ...params }) => {
      assert.equal(id, 'laptop');
      if (!awake) throw new Error('Offline');
      return laptop.run(thread, action, params);
    },
  }) };
  try {
    assert.equal(await odysseusTools(desktop, 'unlinked', {}), undefined);
    const server = await odysseusTools(desktop, 'linked', {});
    const read = server.tools.find(tool => tool.name === 'read');
    assert.equal(JSON.parse((await read.handler({})).content[0].text).text, 'Example page');
    assert.deepEqual(requests.map(({ thread, action }) => [thread, action]),
      [['unlinked', 'status'], ['linked', 'status'], ['linked', 'read']]);
    assert.ok(auth.every(header => header === 'Bearer ' + laptop.environment.ODYSSEUS_TOKEN));

    const hubTools = await odysseusTools(hub, 'linked', {});
    const click = hubTools.tools.find(tool => tool.name === 'click');
    await click.handler({ x: 25, y: 30 });
    assert.deepEqual(requests.at(-1), { thread: 'linked', action: 'click', x: 25, y: 30 });
    awake = false;
    assert.equal((await click.handler({ x: 25, y: 30 })).isError, true);
    assert.equal(await odysseusTools(hub, 'linked', {}), undefined);
  } finally {
    await new Promise(resolve => service.close(resolve));
  }
});
