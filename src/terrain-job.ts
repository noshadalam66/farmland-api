import { boundaryArguments, type BoundaryPoint } from './world-boundary.js';
import type { TerrainStorage } from './terrain-storage.js';
import { writeBuiltinTerrain } from './terrain-builtin.js';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import type { Pool } from 'pg';
import { geographyArguments, selectTerrainSource, type TerrainSourceConfig } from './terrain-sources.js';

export const terrainGenerationStages = [
  'validating_boundary', 'fetching_datasets', 'generating_heightmap', 'building_chunks', 'placing_starter_farm',
] as const;
export type TerrainGenerationStage = typeof terrainGenerationStages[number];

export type TerrainLease = {
  worldId: string;
  leaseId: string;
  latitude: number;
  longitude: number;
  areaKm2: number;
  sideMeters: number | null; boundary: BoundaryPoint[] | null;
};

/** The built-in generator, for hosts without elevation data or the Python terrain worker. */
export type BuiltinTerrainConfig = { builtin: true };

export type TerrainJobConfig = (TerrainSourceConfig | BuiltinTerrainConfig) &
  { root: string; terrainStorage?: Pick<TerrainStorage, 'publish'> };

const run = promisify(execFile);

async function claim(pool: Pool): Promise<TerrainLease | undefined> {
  const { rows: [job] } = await pool.query<TerrainLease>(
    `WITH candidate AS (
       SELECT world_id FROM world_requests
       WHERE status = 'queued' OR (status = 'generating' AND lease_expires_at <= statement_timestamp())
       ORDER BY created_at, world_id LIMIT 1 FOR UPDATE SKIP LOCKED
     )
     UPDATE world_requests AS world
     SET status = 'generating', lease_id = $1, lease_expires_at = statement_timestamp() + interval '5 minutes'
     FROM candidate WHERE world.world_id = candidate.world_id
     RETURNING world.world_id AS "worldId", world.lease_id AS "leaseId",
       latitude, longitude, area_km2 AS "areaKm2", side_meters AS "sideMeters", boundary`,
    [randomUUID()],
  );
  return job;
}

export async function processTerrainJob(pool: Pool, config: TerrainJobConfig) {
  return processTerrainQueue({
    claim: () => claim(pool),
    complete: (job, result, publish) => complete(pool, job, result, publish),
  }, config);
}

async function complete(pool: Pool, job: TerrainLease, result: TerrainResult, publish: () => Promise<void>) {
  const client = await pool.connect();
  let completed = false;
  try {
    await client.query('BEGIN');
    const lease = await client.query(`SELECT 1 FROM world_requests
      WHERE world_id = $1 AND lease_id = $2 AND status = 'generating'
        AND lease_expires_at > statement_timestamp() FOR UPDATE`, [job.worldId, job.leaseId]);
    if (lease.rowCount) {
      await publish();
      await client.query(
        `UPDATE world_requests SET status = $3, lease_id = NULL, lease_expires_at = NULL,
         artifact_id = CASE WHEN $3 = 'ready' THEN $2::uuid ELSE NULL END, failure_code = $4
         WHERE world_id = $1 AND lease_id = $2`,
        [job.worldId, job.leaseId, result.failureCode ? 'failed' : 'ready', result.failureCode],
      );
      completed = true;
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  return completed;
}

export type TerrainResult = { failureCode: string | null };
export type TerrainQueue = {
  claim(): Promise<TerrainLease | undefined>;
  advance?(job: TerrainLease, stage: TerrainGenerationStage): Promise<void>;
  complete(job: TerrainLease, result: TerrainResult, publish: () => Promise<void>): Promise<boolean>;
};

export async function processTerrainQueue(queue: TerrainQueue, config: TerrainJobConfig) {
  await mkdir(config.root, { recursive: true });
  const job = await queue.claim();
  if (!job) return 'idle';

  const parent = join(config.root, job.worldId);
  const output = join(parent, job.leaseId);
  if ('builtin' in config) return completeJob(queue, config, job, output, await buildBuiltin(queue, job, parent, output));
  const source = selectTerrainSource(config, job.latitude, job.longitude);
  let failureCode: string | null = source ? null : 'terrain_outside_coverage';
  if (source) {
    let progress = Promise.resolve();
    try {
      await mkdir(parent, { recursive: true });
      const advance = queue.advance?.bind(queue);
      const exportTask = run(config.python, [
        config.exporter, source.source, output, '--source-id', source.sourceId,
        '--latitude', String(job.latitude), '--longitude', String(job.longitude),
        '--area-km2', String(job.areaKm2),
        ...(job.sideMeters === null ? [] : ['--side-meters', String(job.sideMeters)]),
        ...geographyArguments(source),
        ...boundaryArguments(job.boundary),
        ...(source.water ? ['--water-source', source.water.source, '--water-source-id', source.water.sourceId] : []),
      ], { timeout: 120_000, killSignal: 'SIGKILL',
        ...(advance ? { env: { ...process.env, FARMLAND_TERRAIN_PROGRESS: '1' } } : {}),
      });
      if (advance && exportTask.child.stdout) {
        let last = 0;
        createInterface({ input: exportTask.child.stdout }).on('line', (line) => {
          const index = terrainGenerationStages.findIndex((stage) => line === 'FARMLAND_STAGE ' + stage);
          if (index <= last) return;
          last = index;
          progress = progress.then(async () => {
            try {
              await advance(job, terrainGenerationStages[index]);
            } catch {
              console.warn(JSON.stringify({ event: 'terrain_progress_update_failed', worldId: job.worldId }));
            }
          });
        });
      }
      await exportTask;
    } catch (error) {
      const exitCode = (error as { code?: number | string }).code;
      failureCode = exitCode === 3 ? 'terrain_outside_coverage' : 'terrain_export_failed';
    } finally {
      await progress;
    }
  }

  return completeJob(queue, config, job, output, failureCode);
}

async function buildBuiltin(queue: TerrainQueue, job: TerrainLease, parent: string, output: string) {
  const advance = async (stage: TerrainGenerationStage) => {
    try {
      await queue.advance?.(job, stage);
    } catch {
      console.warn(JSON.stringify({ event: 'terrain_progress_update_failed', worldId: job.worldId }));
    }
  };
  try {
    await mkdir(parent, { recursive: true });
    await advance('generating_heightmap');
    await writeBuiltinTerrain(job, output, advance);
    return null;
  } catch {
    return 'terrain_export_failed';
  }
}

async function completeJob(queue: TerrainQueue, config: TerrainJobConfig, job: TerrainLease, output: string, failureCode: string | null) {
  const status = failureCode ? 'failed' : 'ready';
  const completed = await queue.complete(job, { failureCode }, async () => {
      if (!failureCode && config.terrainStorage) {
        try {
          await config.terrainStorage.publish(job.worldId, job.leaseId, output);
        } catch {
          console.warn(JSON.stringify({ event: 'terrain_cloud_publish_failed', artifactId: job.leaseId }));
        }
      }
  });
  if (failureCode || !completed) await rm(output, { recursive: true, force: true });
  return completed ? status : 'lease_lost';
}

/**
 * Runs the built-in generator inside the API process, for hosts with no separate
 * terrain worker: every few seconds it builds any queued worlds, one at a time.
 * Several API processes may run it; each world is leased to one of them.
 */
export function startTerrainJobs(process: () => Promise<string>, onError: (error: unknown) => void, everyMs = 3000) {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      for (let built = 0; built < 20; built++) {
        if (await process() === 'idle') break;
      }
    } catch (error) {
      onError(error);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, everyMs);
  timer.unref();
  void tick();
  return () => clearInterval(timer);
}
