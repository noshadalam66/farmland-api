import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { access } from 'node:fs/promises';
import { GoogleAuth } from 'google-auth-library';
import pg from 'pg';

const run = promisify(execFile);
const { DATABASE_URL, TERRAIN_ROOT, TERRAIN_BACKUP_BUCKET } = process.env;
if (!DATABASE_URL || !TERRAIN_ROOT || !TERRAIN_BACKUP_BUCKET)
  throw new Error('Set DATABASE_URL, TERRAIN_ROOT, and TERRAIN_BACKUP_BUCKET.');

const pool = new pg.Pool({ connectionString: DATABASE_URL });
const storage = await new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/devstorage.read_write'] }).getClient();
let cursor: string | null = null;
let uploaded = 0;
let failures = 0;
try {
  for (;;) {
    const page: { rows: { world_id: string; artifact_id: string }[] } = await pool.query(
      `SELECT world_id, artifact_id FROM world_requests
       WHERE status = 'ready' AND artifact_id IS NOT NULL AND ($1::uuid IS NULL OR world_id > $1)
       ORDER BY world_id LIMIT 100`, [cursor],
    );
    if (!page.rows.length) break;
    for (const { world_id, artifact_id } of page.rows) {
      const directory = join(TERRAIN_ROOT, world_id, artifact_id);
      try {
        await access(join(directory, 'manifest.json'));
        const { stdout } = await run('tar', ['-C', TERRAIN_ROOT, '-czf', '-', `${world_id}/${artifact_id}`],
          { encoding: 'buffer', maxBuffer: 8 * 1024 * 1024, timeout: 30_000 });
        const url = new URL(`https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(TERRAIN_BACKUP_BUCKET)}/o`);
        url.searchParams.set('uploadType', 'media');
        url.searchParams.set('name', `terrain/${world_id}/${artifact_id}.tar.gz`);
        url.searchParams.set('ifGenerationMatch', '0');
        const response = await storage.request({
          url: url.toString(), method: 'POST', headers: { 'Content-Type': 'application/gzip' },
          data: stdout, timeout: 30_000, validateStatus: (status) => status === 200 || status === 412,
        });
        if (response.status === 200) uploaded++;
      } catch {
        failures++;
      }
    }
    cursor = page.rows.at(-1)!.world_id;
  }
} finally {
  await pool.end();
}
console.log(JSON.stringify({ event: 'terrain_backup', uploaded, failures }));
if (failures) process.exitCode = 1;
