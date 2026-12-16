import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { loadParcelManifest } from './world-parcels.js';
import type { WorldRequest, WorldRoutes, WorldSelection } from './world.js';

type WorldRow = RowDataPacket & Omit<WorldRequest, 'boundary'> & { boundary: WorldRequest['boundary'] | string | null };
type Artifact = RowDataPacket & { worldId: string; artifactId: string; areaKm2: number };

async function readWorld(client: Pool | PoolConnection, uid: string) {
  const [[row]] = await client.execute<WorldRow[]>(
    `SELECT world_id AS worldId, request_id AS requestId, latitude, longitude, area_km2 AS areaKm2,
     side_meters AS sideMeters, status, boundary, created_at AS createdAt, failure_code AS failureCode
     FROM world_requests WHERE player_uid = ?`, [uid]);
  if (!row) return undefined;
  return { ...row, boundary: typeof row.boundary === 'string' ? JSON.parse(row.boundary) : row.boundary };
}

export class MySqlWorldStore implements WorldRoutes {
  constructor(private readonly pool: Pool) {}

  load(uid: string) {
    return readWorld(this.pool, uid);
  }

  async loadArtifact(uid: string) {
    const [[artifact]] = await this.pool.execute<Artifact[]>(
      `SELECT world_id AS worldId, artifact_id AS artifactId, area_km2 AS areaKm2
       FROM world_requests WHERE player_uid = ? AND status = 'ready'`, [uid]);
    return artifact;
  }

  async loadParcels(uid: string, terrainRoot: string) {
    const [[world]] = await this.pool.execute<(Artifact & { owned: string | string[] })[]>(
      `SELECT world_id AS worldId, artifact_id AS artifactId,
       COALESCE((SELECT JSON_ARRAYAGG(parcel_code) FROM farm_world_parcels
         WHERE world_id = world.world_id), JSON_ARRAY()) AS owned
       FROM world_requests AS world WHERE player_uid = ? AND status = 'ready'`, [uid]);
    if (!world) return null;
    const owned = typeof world.owned === 'string' ? JSON.parse(world.owned) : world.owned;
    return loadParcelManifest(terrainRoot, world.worldId, world.artifactId, owned);
  }

  private async transaction<T>(work: (client: PoolConnection) => Promise<T>): Promise<T> {
    const client = await this.pool.getConnection();
    try {
      await client.beginTransaction();
      const result = await work(client);
      await client.commit();
      return result;
    } catch (error) {
      await client.rollback();
      throw error;
    } finally {
      client.release();
    }
  }

  cancel(uid: string, requestId: string) {
    return this.transaction(async (client) => {
      await client.execute(
        `UPDATE world_requests SET status = 'failed', failure_code = 'terrain_cancelled',
           lease_id = NULL, lease_expires_at = NULL
         WHERE player_uid = ? AND request_id = ? AND status IN ('queued', 'generating')`, [uid, requestId]);
      return readWorld(client, uid);
    });
  }

  removeReadyWorld(uid: string, worldId: string, removeAssets: () => Promise<void>) {
    return this.transaction(async (client) => {
      const [[row]] = await client.execute<(RowDataPacket & { world_id: string; status: string })[]>(
        'SELECT world_id, status FROM world_requests WHERE player_uid = ? FOR UPDATE', [uid]);
      if (row?.world_id !== worldId) return true;
      if (row.status !== 'ready') return false;
      await removeAssets();
      await client.execute('DELETE FROM world_requests WHERE player_uid = ? AND world_id = ?', [uid, worldId]);
      return true;
    });
  }

  replaceFailed(uid: string, selection: WorldSelection, failedRequestId: string) {
    return this.transaction(async (client) => {
      const [update] = await client.execute<ResultSetHeader>(
        `UPDATE world_requests SET request_id = ?, latitude = ?, longitude = ?, area_km2 = ?, side_meters = ?,
           boundary = ?, status = 'queued', failure_code = NULL, created_at = UTC_TIMESTAMP(6)
         WHERE player_uid = ? AND request_id = ? AND status = 'failed' AND request_id <> ?`,
        [selection.requestId, selection.latitude, selection.longitude, selection.areaKm2,
          selection.sideMeters ?? null, selection.boundary ? JSON.stringify(selection.boundary) : null,
          uid, failedRequestId, selection.requestId]);
      return { created: update.affectedRows > 0, world: await readWorld(client, uid) };
    });
  }

  async queue(uid: string, selection: WorldSelection) {
    try {
      return await this.transaction(async (client) => {
        await client.execute(
          `INSERT INTO world_requests (player_uid, request_id, latitude, longitude, area_km2, side_meters, boundary)
           VALUES (?, ?, ?, ?, ?, ?, ?)`, [uid, selection.requestId, selection.latitude, selection.longitude,
            selection.areaKm2, selection.sideMeters ?? null, selection.boundary ? JSON.stringify(selection.boundary) : null]);
        return { created: true, world: await readWorld(client, uid) };
      });
    } catch (error) {
      if ((error as { code?: string }).code !== 'ER_DUP_ENTRY') throw error;
      const world = await this.load(uid);
      if (!world) throw error;
      return { created: false, world };
    }
  }
}
