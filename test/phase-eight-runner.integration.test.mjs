import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const runner = fileURLToPath(new URL('./phase-eight-acceptance.mjs', import.meta.url));

for (const separateWebHost of [false, true]) {
  test(`compares three sessions on a path-mounted API (cross-origin: ${separateWebHost})`, async (t) => {
    const requests = [];
    const mount = '/farmland/api';
    const snapshots = {
      '/readyz': { status: 'ready' },
      '/v1/farm': { revision: 4, plot: { crop: 'wheat' }, wallet: { coins: 50 } },
      '/v1/world': { status: 'ready', worldId: 'f1', areaKm2: 0 },
      '/v1/world/terrain/manifest.json': { chunks: [] },
      '/v1/profile': { farmName: 'Test farm' },
      '/v1/world/parcels': { worldId: 'f1', parcels: [] },
    };
    const server = createServer((request, response) => {
      requests.push([request.method, request.url, request.headers.origin]);
      if (request.headers.origin === 'https://game.example') {
        response.setHeader('Access-Control-Allow-Origin', request.headers.origin);
      }
      if (request.method === 'OPTIONS' && request.url === mount + '/v1/farm/commands') {
        response.writeHead(204).end();
        return;
      }
      const body = request.url.startsWith(mount + '/') && snapshots[request.url.slice(mount.length)];
      response.writeHead(body ? 200 : 404, { 'Content-Type': 'application/json' })
        .end(JSON.stringify(body || {}));
    });
    server.listen(0, '127.0.0.1');
    t.after(() => new Promise((resolve) => server.close(resolve)));
    await once(server, 'listening');
    const origin = `http://127.0.0.1:${server.address().port}`;
    const identity = Buffer.from(JSON.stringify({ sub: 'player', aud: 'test-project' })).toString('base64url');
    const { stdout } = await run(process.execPath, [runner], {
      env: {
        ...process.env,
        FARM_API_ORIGIN: origin + mount + '/',
        WEB_ORIGIN: separateWebHost ? 'https://game.example' : origin,
        FARMLAND_WEB_ID_TOKEN: `mock.${identity}.web`,
        FARMLAND_ANDROID_ID_TOKEN: `mock.${identity}.android`,
        FARMLAND_IOS_ID_TOKEN: `mock.${identity}.ios`,
      },
      timeout: 10_000,
    });

    assert.match(stdout, /Three authenticated sessions returned matching/);
    assert.ok(requests.every(([, url]) => url.startsWith(mount + '/')));
    assert.equal(requests.filter(([method]) => method === 'OPTIONS').length, separateWebHost ? 1 : 0);
    assert.equal(requests.filter(([method, , header]) => method === 'GET' && header).length,
      separateWebHost ? 5 : 0);
  });
}
