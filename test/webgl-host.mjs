import assert from 'node:assert/strict';

const files = [
  { name: 'loader', expression: /loader\.src\s*=\s*build\s*\+\s*"([^"]+)"/, extensions: ['.loader.js'] },
  { name: 'framework', expression: /frameworkUrl\s*:\s*build\s*\+\s*"([^"]+)"/, extensions: ['.framework.js'] },
  { name: 'wasm', expression: /codeUrl\s*:\s*build\s*\+\s*"([^"]+)"/, extensions: ['.wasm'] },
  { name: 'data', expression: /dataUrl\s*:\s*build\s*\+\s*"([^"]+)"/, extensions: ['.data'] },
];

const request = (url, method = 'GET') => fetch(url, {
  method, redirect: 'error', signal: AbortSignal.timeout(15_000),
});

function mime(response) {
  return (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
}

export async function verifyWebGlHost(url) {
  const page = await request(url);
  assert.equal(page.status, 200, 'WebGL page status');
  assert.equal(mime(page), 'text/html', 'WebGL page content type');
  const html = await page.text();
  assert.match(html, /createUnityInstance\(/, 'WebGL bootstrap is missing');
  assert.match(html, /const build\s*=\s*"Build\/"/, 'WebGL Build directory declaration is missing');
  assert.doesNotMatch(html, /\{\{\{\s*(?:LOADER|DATA|FRAMEWORK|CODE)_FILENAME/, 'Unity template placeholders remain');

  return Promise.all(files.map(async ({ name, expression, extensions }) => {
    const filename = expression.exec(html)?.[1];
    assert.ok(filename && /^[A-Za-z0-9_.-]+$/.test(filename), `Invalid ${name} filename`);
    const base = filename.replace(/\.(br|gz|unityweb)$/, '');
    assert.ok(extensions.some((extension) => base.endsWith(extension)), `Invalid ${name} extension`);
    const asset = await request(new URL(`Build/${filename}`, url), 'HEAD');
    assert.equal(asset.status, 200, `${name} status`);
    const length = asset.headers.get('content-length');
    if (length !== null) assert.ok(Number(length) > 0, `${name} is empty`);
    assert.ok(mime(asset) && mime(asset) !== 'text/html', `${name} asset returned HTML or no content type`);
    const expectedEncoding = filename.endsWith('.br') ? 'br' : filename.endsWith('.gz') ? 'gzip' : null;
    if (expectedEncoding) assert.equal(asset.headers.get('content-encoding'), expectedEncoding, `${name} Content-Encoding`);
    if (!filename.endsWith('.unityweb') && name === 'wasm')
      assert.equal(mime(asset), 'application/wasm', 'WebAssembly content type');
    if (!filename.endsWith('.unityweb') && (name === 'loader' || name === 'framework'))
      assert.ok(['text/javascript', 'application/javascript'].includes(mime(asset)), `${name} JavaScript content type`);
    return name;
  }));
}
