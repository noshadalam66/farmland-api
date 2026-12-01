import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createTerrainLinks, terrainLinkSeconds } from '../dist/terrain-links.js';

test('signed terrain tickets expire and cannot be changed to address another terrain file', () => {
  let time = 1_800_000_000_000;
  const links = createTerrainLinks(Buffer.alloc(32, 7), () => time);
  const worldId = randomUUID();
  const artifactId = randomUUID();
  const filename = 'height-0-0.f32';
  const ticket = links.issue(worldId, artifactId, filename).split('/').at(-1);
  assert.deepEqual(links.verify(ticket), { worldId, artifactId, filename });

  const [encoded, mac] = ticket.split('.');
  const changed = Buffer.from(encoded, 'base64url').toString().replace(filename, 'height-1-0.f32');
  assert.equal(links.verify(Buffer.from(changed).toString('base64url') + '.' + mac), null);
  assert.equal(links.verify('invalid.ticket'), null);
  assert.throws(() => links.issue(worldId, artifactId, '../manifest.json'));
  time += terrainLinkSeconds * 1000;
  assert.equal(links.verify(ticket), null);
});
