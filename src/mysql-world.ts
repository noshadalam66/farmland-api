import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { loadParcelManifest, loadWorldParcels } from './world-parcels.js';
import { mappedTownSites, routeFitsTerrain, type TownRoute } from './town-geography.js';
import type { townState } from './town.js';
import type { WorldRequest, WorldRoutes, WorldSelection } from './world.js';

type WorldRow = RowDataPacket & Omit<WorldRequest, 'boundary'> & { boundary: WorldRequest['boundary'] | string | null };
type Artifact = RowDataPacket & { worldId: string; artifactId: string; areaKm2: number };

async function readWorld(client: Pool | PoolConnection, uid: string) {
  const [[row]] = await client.execute<WorldRow[]>(
    `SELECT world_id AS worldId, request_id AS requestId, latitude, longitude, area_km2 AS areaKm2,
     side_meters AS sideMeters, status, boundary, created_at AS createdAt, failure_code AS failureCode, generation_stage AS generationStage
     FROM world_requests WHERE player_uid = ?`, [uid]);
  if (!row) return undefined;
  const { generationStage, ...world } = row;
  return { ...world, boundary: typeof world.boundary === 'string' ? JSON.parse(world.boundary) : world.boundary,
    ...(world.status === 'generating' && generationStage ? { generationStage } : {}) };
}

export class MySqlWorldStore implements WorldRoutes {
  constructor(private readonly pool: Pool,
    private readonly readTown?: (uid: string) => Promise<ReturnType<typeof townState>>) {}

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
    const land = await loadParcelManifest(terrainRoot, world.worldId, world.artifactId, owned);
    if (!land) return null;
    const [rows] = await this.pool.execute<(RowDataPacket & Omit<TownRoute, 'points'> & { points: TownRoute['points'] | string })[]>(
      'SELECT kind, points, revision FROM world_town_routes WHERE world_id = ? ORDER BY kind', [world.worldId]);
    const routes = rows.map(({ kind, points, revision }) => ({
      kind, points: typeof points === 'string' ? JSON.parse(points) as TownRoute['points'] : points, revision,
    }));
    const town = await this.readTown?.(uid);
    const states = new Map(town?.sites.map((site) => [site.site, site]));
    const sites = mappedTownSites(land.parcels).map((site) => {
      const current = states.get(site.site);
      return { ...site, occupiedBy: current?.occupiedBy ?? null, rotation: current?.rotation ?? 0 };
    });
    // Render the service allocation the town simulation actually reports.
    // Coverage denotes a district's served mapped home sites, not a measured radius.
    const coverage = (town?.networks.districts ?? []).flatMap((district) =>
      (['health', 'education', 'jobs'] as const).flatMap((kind) =>
        district.services[kind].supplied === 0 || district.services[kind].shortfall > 0 ? [] : sites.filter(({ site, occupiedBy }) =>
          states.get(site)?.district === district.district && occupiedBy !== null &&
          (town?.catalog[occupiedBy].housing ?? 0) > 0).map(({ points }) => ({ kind, points }))));
    return { ...land, townGeography: {
      version: 1, sites, coverage,
      networks: routes.filter(({ points }) => points.length > 0),
      routeRevisions: Object.fromEntries(routes.map(({ kind, revision }) => [kind, revision])),
    } };
  }

  saveTownRoute(uid: string, terrainRoot: string, route: Omit<TownRoute, 'revision'> & {
    worldId: string; expectedRevision: number;
  }) {
    return this.transaction(async (client) => {
      await client.execute('CALL lock_live_account(?)', [uid]);
      const [[expansion]] = await client.execute<RowDataPacket[]>(
        'SELECT player_uid FROM farm_expansion_plots WHERE player_uid = ? FOR UPDATE', [uid]);
      if (!expansion) return { code: 'town_requires_expansion' } as const;
      const land = await loadWorldParcels(client, terrainRoot, uid, true);
      if (!land || land.worldId !== route.worldId) return { code: 'town_world_changed' } as const;
      if (!routeFitsTerrain(route.points, land.parcels)) return { code: 'town_route_invalid' } as const;
      const [[current]] = await client.execute<(RowDataPacket & { revision: number })[]>(
        'SELECT revision FROM world_town_routes WHERE world_id = ? AND kind = ?',
        [land.worldId, route.kind]);
      const revision = current?.revision ?? 0;
      if (revision !== route.expectedRevision) return { code: 'town_route_conflict', revision } as const;
      const points = JSON.stringify(route.points);
      if (current) {
        await client.execute('UPDATE world_town_routes SET points = ?, revision = revision + 1 WHERE world_id = ? AND kind = ?',
          [points, land.worldId, route.kind]);
      } else {
        await client.execute('INSERT INTO world_town_routes (world_id, kind, points) VALUES (?, ?, ?)',
          [land.worldId, route.kind, points]);
      }
      return { worldId: land.worldId, kind: route.kind, points: route.points, revision: revision + 1 } as const;
    });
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
        `UPDATE world_requests SET status = 'failed', failure_code = 'terrain_cancelled', generation_stage = NULL,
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
           boundary = ?, status = 'queued', generation_stage = NULL, failure_code = NULL, created_at = UTC_TIMESTAMP(6)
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
