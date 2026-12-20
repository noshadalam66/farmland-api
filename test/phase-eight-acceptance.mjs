import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

assert.ok(process.env.FARM_API_ORIGIN, 'Set FARM_API_ORIGIN.');
const origin = new URL(process.env.FARM_API_ORIGIN);
assert.ok(origin.protocol === 'https:' ||
  (origin.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(origin.hostname)));
assert.ok(!origin.username && !origin.password && !origin.search && !origin.hash,
  'Supply an API base URL without credentials, a query, or a fragment.');
const apiBase = origin.href.replace(/\/+$/, '');
const apiUrl = (path) => apiBase + path;
const webOrigin = process.env.WEB_ORIGIN;
if (origin.protocol === 'https:') assert.ok(webOrigin, 'Set WEB_ORIGIN to the deployed browser origin.');
if (webOrigin) assert.equal(new URL(webOrigin).origin, webOrigin, 'Supply a Web origin without a path.');
const crossOrigin = Boolean(webOrigin && webOrigin !== origin.origin);

const sessions = ['WEB', 'ANDROID', 'IOS'].map((platform) => {
  const token = process.env[`FARMLAND_${platform}_ID_TOKEN`];
  assert.ok(token, `Set FARMLAND_${platform}_ID_TOKEN.`);
  let identity;
  try {
    identity = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
  } catch {
    assert.fail(`${platform} must supply a Firebase ID token.`);
  }
  assert.ok(identity.sub && identity.aud, `${platform} token is missing Firebase identity claims.`);
  return { platform, token, identity };
});
assert.equal(new Set(sessions.map(({ token }) => token)).size, sessions.length,
  'Use independently issued session tokens.');
assert.ok(sessions.every(({ identity }) => identity.sub === sessions[0].identity.sub &&
  identity.aud === sessions[0].identity.aud), 'Use the same Firebase account and project on all platforms.');

async function get(session, path, browser = false) {
  const headers = { authorization: `Bearer ${session.token}` };
  if (browser) headers.origin = webOrigin;
  const response = await fetch(apiUrl(path), {
    headers, redirect: 'error', signal: AbortSignal.timeout(15_000),
  });
  assert.equal(response.status, 200, `${session.platform} ${path}`);
  if (browser) assert.equal(response.headers.get('access-control-allow-origin'), webOrigin);
  return response;
}

async function snapshot(session) {
  const browser = session.platform === 'WEB' && crossOrigin;
  const [farm, world, manifest, profile, parcels] = await Promise.all(
    ['/v1/farm', '/v1/world', '/v1/world/terrain/manifest.json', '/v1/profile', '/v1/world/parcels']
      .map(async (path) => (await get(session, path, browser)).json()),
  );
  assert.equal(world.status, 'ready', 'A generated world is required.');
  assert.ok(farm.plot || farm.expansion?.plot || farm.mill?.readyAt || farm.bakery?.readyAt ||
    farm.livestock?.breeding || farm.industry?.batches?.some((batch) => batch.readyAt) || farm.livestock?.animals?.some((animal) => animal.productReadyAt),
  'Prepare at least one saved timer.');
  assert.equal(manifest.chunks.length, world.areaKm2);
  assert.equal(parcels.worldId, world.worldId);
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
  const { revision, inventory, wallet, plot, starterParcel, expansion, livestock,
    mill, bakery, industry, town, coastal, regionalAdaptation } = farm;
  // Crop condition and town projections can change between reads without a write.
  const stablePlot = (field) => {
    if (!field) return field;
    const { condition, expectedYield, ...persisted } = field;
    return persisted;
  };
  return { world, manifest, tiles, profile, parcels, farm: {
    revision, inventory, wallet, plot: stablePlot(plot), starterParcel,
    expansion: expansion ? { ...expansion, plot: stablePlot(expansion.plot) } : expansion,
    livestock, mill, bakery, industry,
    town: { buildings: town?.buildings, zoning: town?.zoning, networks: town?.networks?.settings },
    regionalAdaptation: regionalAdaptation ? { code: regionalAdaptation.code, owned: regionalAdaptation.owned } : null,
    coastal: coastal ? {
      fishedToday: coastal.fishedToday,
      shellfishOwned: coastal.shellfishOwned,
      shellfishReadyAt: coastal.shellfishReadyAt,
    } : null,
  } };
}

const ready = await fetch(apiUrl('/readyz'), { redirect: 'error', signal: AbortSignal.timeout(15_000) });
assert.equal(ready.status, 200, 'The staging API is not ready.');
if (crossOrigin) {
  const preflight = await fetch(apiUrl('/v1/farm/commands'), {
    method: 'OPTIONS', redirect: 'error', signal: AbortSignal.timeout(15_000),
    headers: { origin: webOrigin, 'access-control-request-method': 'POST',
      'access-control-request-headers': 'authorization,content-type' },
  });
  assert.equal(preflight.status, 204, 'Web command CORS preflight failed.');
  assert.equal(preflight.headers.get('access-control-allow-origin'), webOrigin);
}

const [web, android, ios] = await Promise.all(sessions.map(snapshot));
for (const [platform, snapshot] of [['Android', android], ['iOS', ios]]) {
  for (const field of Object.keys(web))
    assert.ok(isDeepStrictEqual(snapshot[field], web[field]), `${platform} and Web differ in ${field}.`);
}
console.log('Three authenticated sessions returned matching profile, world, terrain, parcels, and farm state including zoning, orientation, and coastal progress where present.');
