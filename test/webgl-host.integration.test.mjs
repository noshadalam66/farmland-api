import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { verifyWebGlHost } from './webgl-host.mjs';

test('WebGL staging checks verify assets, compression, and reject redirects', async (t) => {
  const headers = new Map([
    ['/Build/Farm.loader.js', { 'content-type': 'application/javascript' }],
    ['/Build/Farm.framework.js.br', { 'content-type': 'application/javascript', 'content-encoding': 'br' }],
    ['/Build/Farm.wasm.gz', { 'content-type': 'application/wasm', 'content-encoding': 'gzip' }],
    ['/Build/Farm.data.unityweb', { 'content-type': 'application/octet-stream' }],
  ]);
  let dataName = 'Farm.data.unityweb';
  const server = createServer((req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=UTF-8' });
      return res.end('<script>const build = "Build/"; const config = {' +
        'frameworkUrl: build + "Farm.framework.js.br", codeUrl: build + "Farm.wasm.gz",' +
        `dataUrl: build + "${dataName}"}; loader.src = build + "Farm.loader.js"; createUnityInstance();</script>`);
    }
    if (req.method !== 'HEAD' || !headers.has(req.url)) return res.writeHead(404).end();
    const response = headers.get(req.url);
    res.writeHead(response.status ?? 200, response.headers ?? { ...response, 'content-length': '100' }).end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  assert.deepEqual(await verifyWebGlHost(origin), ['loader', 'framework', 'wasm', 'data']);

  headers.set('/Build/Farm.wasm.gz', { 'content-type': 'application/wasm' });
  await assert.rejects(verifyWebGlHost(origin), /Content-Encoding/);
  headers.set('/Build/Farm.wasm.gz', { status: 302, headers: { location: '/wrong-file' } });
  await assert.rejects(verifyWebGlHost(origin));
  dataName = '../../../outside';
  await assert.rejects(verifyWebGlHost(origin), /Invalid data filename/);
});
