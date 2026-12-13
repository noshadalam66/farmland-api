import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { verifyWebGlHost } from './webgl-host.mjs';

function origin(name) {
  const input = process.env[name];
  assert.ok(input, `Set ${name} to the staging origin.`);
  const url = URL.parse(input);
  assert.ok(url, `Use a valid origin for ${name}.`);
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  assert.ok((url.protocol === 'https:' || loopback && url.protocol === 'http:') && url.origin === input,
    `Use an HTTPS or loopback HTTP origin for ${name}.`);
  return url;
}

const api = origin('FARM_API_ORIGIN');
const web = origin('WEB_ORIGIN');
assert.equal(api.origin === process.env.FARMLAND_STAGING_ORIGIN, true, 'Confirm the API endpoint with FARMLAND_STAGING_ORIGIN.');
assert.equal(web.origin === process.env.FARMLAND_STAGING_WEB_ORIGIN, true, 'Confirm the Web endpoint with FARMLAND_STAGING_WEB_ORIGIN.');

const revisions = Object.fromEntries(['CLIENT', 'API', 'DB'].map((name) => {
  const revision = process.env[`FARMLAND_${name}_REVISION`] ?? '';
  assert.ok(/^[a-f0-9]{40}$/i.test(revision), `Set FARMLAND_${name}_REVISION to the full deployment commit.`);
  return [name.toLowerCase(), revision];
}));

const run = promisify(execFile);
const report = {
  revisions,
  observedAt: new Date().toISOString(),
  checks: {},
  manualChecksPending: [
    'signed_device_install_and_auth', 'write_handoff_on_all_platforms', 'device_performance_and_balance',
    'live_recovery_and_alert_delivery', 'crash_and_consent', 'world_and_account_deletion', 'release_sign_offs',
  ],
};

async function check(name, operation) {
  try {
    report.checks[name] = { passed: true, details: await operation() };
  } catch {
    // Child output and fetch errors may contain staging data or URLs. Keep evidence summaries safe to share.
    report.checks[name] = { passed: false };
    return false;
  }
  return true;
}

async function runScript(file) {
  return run(process.execPath, [fileURLToPath(new URL(file, import.meta.url))], { timeout: 360_000 });
}

const webOk = await check('webgl_host', () => verifyWebGlHost(web));
const parityOk = await check('save_snapshot_and_cors', async () => {
  await runScript('./phase-eight-acceptance.mjs');
  return 'Three sessions matched.';
});
if (webOk && parityOk) {
  await check('api_load', async () => JSON.parse((await runScript('./phase-twenty-load.mjs')).stdout));
} else {
  report.checks.api_load = { passed: false, skipped: 'staging_preflight_failed' };
}

report.automatedChecksPassed = Object.values(report.checks).every(({ passed }) => passed);
console.log(JSON.stringify(report, null, 2));
if (!report.automatedChecksPassed) process.exitCode = 1;
