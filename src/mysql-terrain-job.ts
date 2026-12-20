import { randomUUID } from 'node:crypto';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { processTerrainQueue, type TerrainJobConfig, type TerrainLease, type TerrainQueue } from './terrain-job.js';

type LeaseRow = RowDataPacket & Omit<TerrainLease, 'boundary' | 'leaseId'> & { boundary: TerrainLease['boundary'] | string };

export function createMySqlTerrainQueue(pool: Pool): TerrainQueue {
  return {
    async claim() {
      const client = await pool.getConnection();
      try {
        await client.beginTransaction();
        const [[job]] = await client.execute<LeaseRow[]>(
          `SELECT world_id AS worldId, latitude, longitude, area_km2 AS areaKm2, side_meters AS sideMeters, boundary
           FROM world_requests
           WHERE status = 'queued' OR (status = 'generating' AND lease_expires_at <= UTC_TIMESTAMP(6))
           ORDER BY created_at, world_id LIMIT 1 FOR UPDATE SKIP LOCKED`);
        if (!job) {
          await client.commit();
          return undefined;
        }
        const leaseId = randomUUID();
        await client.execute(
          `UPDATE world_requests SET status = 'generating', generation_stage = 'validating_boundary', lease_id = ?,
           lease_expires_at = UTC_TIMESTAMP(6) + INTERVAL 5 MINUTE WHERE world_id = ?`,
          [leaseId, job.worldId],
        );
        const boundary = typeof job.boundary === 'string' ? JSON.parse(job.boundary) : job.boundary;
        await client.commit();
        return { ...job, leaseId, boundary };
      } catch (error) {
        await client.rollback();
        throw error;
      } finally {
        client.release();
      }
    },
    async advance(job, stage) {
      await pool.execute(
        `UPDATE world_requests SET generation_stage = ?
         WHERE world_id = ? AND lease_id = ? AND status = 'generating'
           AND lease_expires_at > UTC_TIMESTAMP(6)`, [stage, job.worldId, job.leaseId]);
    },
    async complete(job, result, publish) {
      const client = await pool.getConnection();
      try {
        await client.beginTransaction();
        const [rows] = await client.execute<RowDataPacket[]>(
          `SELECT 1 FROM world_requests WHERE world_id = ? AND lease_id = ? AND status = 'generating'
           AND lease_expires_at > UTC_TIMESTAMP(6) FOR UPDATE`, [job.worldId, job.leaseId]);
        if (rows.length) {
          await publish();
          await client.execute(
            `UPDATE world_requests SET status = ?, generation_stage = NULL, lease_id = NULL, lease_expires_at = NULL,
             artifact_id = ?, failure_code = ? WHERE world_id = ? AND lease_id = ?`,
            [result.failureCode ? 'failed' : 'ready', result.failureCode ? null : job.leaseId,
              result.failureCode, job.worldId, job.leaseId],
          );
        }
        await client.commit();
        return rows.length > 0;
      } catch (error) {
        await client.rollback();
        throw error;
      } finally {
        client.release();
      }
    },
  };
}

export function processMySqlTerrainJob(pool: Pool, config: TerrainJobConfig) {
  return processTerrainQueue(createMySqlTerrainQueue(pool), config);
}
