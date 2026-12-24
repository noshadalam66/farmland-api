import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createApp } from '../dist/app.js';
import { readLegalConfig } from '../dist/legal-pages.js';

test('the legal pages are served with the configured operator and contact', async (t) => {
  const legal = readLegalConfig({ LEGAL_OPERATOR_NAME: 'Green <Acres> Games', LEGAL_CONTACT_EMAIL: 'help@example.com' });
  const app = createApp(undefined, undefined, '/farmland/api', legal);
  t.after(() => app.close());
  for (const page of ['privacy', 'terms', 'support', 'delete-account']) {
    const response = await app.inject({ url: `/farmland/api/legal/${page}` });
    assert.equal(response.statusCode, 200, page);
    assert.match(response.headers['content-type'], /text\/html/);
    assert.match(response.body, /Green &lt;Acres&gt; Games/);
    assert.doesNotMatch(response.body, /<Acres>/);
  }
  const privacy = (await app.inject({ url: '/farmland/api/legal/privacy' })).body;
  assert.match(privacy, /mailto:help@example\.com/);
  assert.match(privacy, /AdMob/);
  assert.equal((await app.inject({ url: '/farmland/api/legal/other' })).statusCode, 404);
});

test('without a contact address the pages point to the store listing', async () => {
  const legal = readLegalConfig({ LEGAL_CONTACT_EMAIL: 'not an email' });
  assert.equal(legal.contactEmail, undefined);
  assert.equal(legal.operator, 'the FarmLand team');
  const app = createApp(undefined, undefined, '', legal);
  const page = (await app.inject({ url: '/legal/delete-account' })).body;
  assert.match(page, /store page/);
  assert.doesNotMatch(page, /mailto:/);
  await app.close();
});
