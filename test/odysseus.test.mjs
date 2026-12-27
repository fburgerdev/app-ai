import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { createOdysseus, odysseusTools } from '../server/odysseus.js';

test('only the linked thread gets browser tools and commands stop when its desktop loses ownership', async () => {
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
  let ownsInbox = true;
  const companion = createOdysseus({
    directory: '/test',
    entry: () => ownsInbox ? { port: service.address().port } : undefined,
  });
  try {
    assert.equal(await odysseusTools(companion, 'unlinked', {}), undefined);
    const server = await odysseusTools(companion, 'linked', {});
    const read = server.tools.find(tool => tool.name === 'read');
    assert.equal(JSON.parse((await read.handler({})).content[0].text).text, 'Example page');
    assert.deepEqual(requests.map(({ thread, action }) => [thread, action]),
      [['unlinked', 'status'], ['linked', 'status'], ['linked', 'read']]);
    assert.ok(auth.every(header => header === 'Bearer ' + companion.environment.ODYSSEUS_TOKEN));

    ownsInbox = false;
    assert.equal((await read.handler({})).isError, true);
    assert.equal(await odysseusTools(companion, 'linked', {}), undefined);
    assert.equal(requests.length, 3);

    ownsInbox = true;
    assert.equal((await odysseusTools(companion, 'linked', {})).name, 'odysseus');
  } finally {
    await new Promise(resolve => service.close(resolve));
  }
});
