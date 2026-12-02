import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createTerrainStorage, signTerrainCdnUrl } from '../dist/terrain-storage.js';

test('cloud publishes immutable tiles before the manifest and signs only ready packages', async (t) => {
  const path = await mkdtemp(join(tmpdir(), 'farmland-cloud-terrain-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  const world = randomUUID();
  const artifact = randomUUID();
  const prefix = `terrain/${world}/${artifact}/`;
  await Promise.all(['manifest.json', 'height-0-0.f32', 'unrelated.txt'].map((name) => writeFile(join(path, name), 'fixture')));

  const uploads = [];
  const storage = createTerrainStorage('fixture-bucket', undefined, {
    bucket: () => ({
      upload: async (_path, options) => {
        assert.equal(options.preconditionOpts.ifGenerationMatch, 0);
        uploads.push(options.destination);
      },
      file: (name) => ({
        exists: async () => [uploads.includes(name)],
        getSignedUrl: async (options) => {
          assert.equal(options.version, 'v4');
          assert.equal(options.action, 'read');
          return ['https://storage.googleapis.com/fixture/' + name];
        },
      }),
    }),
  });
  assert.equal(await storage.links(world, artifact, ['manifest.json']), null);
  await storage.publish(world, artifact, path);
  assert.deepEqual(uploads, [prefix + 'height-0-0.f32', prefix + 'manifest.json']);
  assert.deepEqual(await storage.links(world, artifact, ['manifest.json', '../other']), {
    'manifest.json': 'https://storage.googleapis.com/fixture/' + prefix + 'manifest.json',
  });
});

test('CDN terrain signatures bind the origin, object and expiry', () => {
  const key = Buffer.alloc(16, 7);
  const url = signTerrainCdnUrl({ origin: 'https://api.farmland.example', keyName: 'key1', key }, 'terrain/world/artifact/manifest.json', 1_800_000_000_000);
  const [signed, signature] = url.split('&Signature=');
  assert.equal(signed, 'https://api.farmland.example/terrain/world/artifact/manifest.json?Expires=1800000000&KeyName=key1');
  assert.deepEqual(Buffer.from(signature, 'base64url'), createHmac('sha1', key).update(signed).digest());
});
