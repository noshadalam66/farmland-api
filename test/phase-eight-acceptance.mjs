import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

const origin = new URL(process.env.FARM_API_ORIGIN);
assert.ok(origin.protocol === 'https:' ||
  (origin.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(origin.hostname)));
assert.equal(origin.origin, process.env.FARM_API_ORIGIN, 'Supply an API origin without a path.');

const sessions = ['WEB', 'ANDROID', 'IOS'].map((platform) => {
  const token = process.env[`FARMLAND_${platform}_ID_TOKEN`];
  assert.ok(token, `Set FARMLAND_${platform}_ID_TOKEN.`);
  return { platform, token };
});
assert.equal(new Set(sessions.map(({ token }) => token)).size, sessions.length,
  'Use independently issued session tokens.');

async function get(session, path, browser = false) {
  const webOrigin = process.env.WEB_ORIGIN;
  const headers = { authorization: `Bearer ${session.token}` };
  if (browser) headers.origin = webOrigin;
  const response = await fetch(origin.origin + path, {
    headers, redirect: 'error', signal: AbortSignal.timeout(15_000),
  });
  assert.equal(response.status, 200, `${session.platform} ${path}`);
  if (browser) assert.equal(response.headers.get('access-control-allow-origin'), webOrigin);
  return response;
}

async function snapshot(session) {
  const browser = session.platform === 'WEB' && Boolean(process.env.WEB_ORIGIN);
  const [farm, world, manifest] = await Promise.all(
    ['/v1/farm', '/v1/world', '/v1/world/terrain/manifest.json']
      .map(async (path) => (await get(session, path, browser)).json()),
  );
  assert.equal(world.status, 'ready', 'A generated world is required.');
  assert.ok(farm.plot || farm.expansion?.plot || farm.mill?.readyAt || farm.bakery?.readyAt ||
    farm.livestock?.breeding || farm.livestock?.animals?.some((animal) => animal.productReadyAt),
  'Prepare at least one saved timer.');
  assert.equal(manifest.chunks.length, world.areaKm2);
  const tiles = {};
  for (const tile of manifest.chunks) {
    const { x, y } = tile;
    assert.ok(Number.isInteger(x) && Number.isInteger(y));
    assert.equal(tile.file, `height-${x}-${y}.f32`);
    if (manifest.waterMask) assert.equal(tile.waterFile, `water-${x}-${y}.u8`);
    for (const [name, expected] of [[tile.file, tile.sha256], [tile.waterFile, tile.waterSha256]]) {
      if (!name) continue;
      assert.ok(!Object.hasOwn(tiles, name), 'Duplicate tile.');
      const response = await get(session, '/v1/world/terrain/' + name, browser);
      const bytes = Buffer.from(await response.arrayBuffer());
      const digest = createHash('sha256').update(bytes).digest('hex');
      if (expected) assert.equal(digest, expected, name);
      tiles[name] = digest;
    }
  }
  const { revision, inventory, wallet, plot, starterParcel, expansion, livestock, mill, bakery } = farm;
  return { world, manifest, tiles, farm: { revision, inventory, wallet, plot, starterParcel, expansion, livestock, mill, bakery } };
}

const [web, android, ios] = await Promise.all(sessions.map(snapshot));
assert.deepEqual(android, web, 'Android and Web session state diverged.');
assert.deepEqual(ios, web, 'iOS and Web session state diverged.');
console.log('Three authenticated sessions returned matching world, terrain, inventory, wallet, and timers.');
