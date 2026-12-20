import type { TerrainGenerationStage } from './terrain-job.js';
import type { MySqlWorldStore } from './mysql-world.js';
import type { TownRoute } from './town-geography.js';
import { boundarySchema, validPolygon } from './world-boundary.js';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { TerrainStorage } from './terrain-storage.js';
import { loadWorldParcels } from './world-parcels.js';
import { sendTerrainFile, terrainLinkSeconds, type TerrainLinks } from './terrain-links.js';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import type { createTerrainPreview, PreviewArea } from './terrain-preview.js';

export type WorldSelection = PreviewArea & { requestId: string };

type WorldSubmission = WorldSelection & { replaceFailedRequestId?: string };

export type WorldRequest = Omit<WorldSelection, "sideMeters"> & {
  sideMeters: number | null;
  worldId: string;
  status: 'queued' | 'generating' | 'ready' | 'failed';
  createdAt: Date;
  failureCode: string | null;
  generationStage?: TerrainGenerationStage;
};

const areaProperties = {
    latitude: { type: 'number', minimum: -80, maximum: 80 },
    longitude: { type: 'number', minimum: -180, exclusiveMaximum: 180 },
    sideMeters: { type: 'integer', minimum: 500, maximum: 3000 },
    areaKm2: { type: 'integer', enum: [1, 4, 9] },
} as const;

const selectionSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['requestId', 'latitude', 'longitude', 'areaKm2'],
  properties: {
    requestId: { type: 'string', pattern: '^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$' },
    replaceFailedRequestId: { type: 'string', pattern: '^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$' },
    ...areaProperties,
    boundary: boundarySchema,
  },
} as const;

function validBoundary(area: PreviewArea) {
  if (area.sideMeters === undefined) return area.boundary === undefined;
  return Math.ceil(area.sideMeters / 1000) ** 2 === area.areaKm2 &&
    (area.boundary === undefined || validPolygon(area.boundary, area.sideMeters));
}

const worldColumns = `world_id AS "worldId", request_id AS "requestId",
  latitude, longitude, area_km2 AS "areaKm2", side_meters AS "sideMeters", status, boundary, created_at AS "createdAt", failure_code AS "failureCode"`;

export async function removeWorldTerrain(worldId: string, terrainRoot?: string, storage?: Pick<TerrainStorage, 'removeWorld'>) {
  await storage?.removeWorld(worldId);
  if (terrainRoot) await rm(join(terrainRoot, worldId), { recursive: true, force: true });
}

export class WorldStore {
  constructor(private readonly pool: Pool) {}

  async load(playerUid: string): Promise<WorldRequest | undefined> {
    const { rows } = await this.pool.query<WorldRequest>(
      `SELECT ${worldColumns} FROM world_requests WHERE player_uid = $1`,
      [playerUid],
    );
    return rows[0];
  }

  async loadParcels(playerUid: string, terrainRoot: string) {
    return loadWorldParcels(this.pool, terrainRoot, playerUid);
  }

  async loadArtifact(playerUid: string) {
    const { rows: [artifact] } = await this.pool.query<{
      worldId: string; artifactId: string; areaKm2: number;
    }>(
      `SELECT world_id AS "worldId", artifact_id AS "artifactId", area_km2 AS "areaKm2"
       FROM world_requests WHERE player_uid = $1 AND status = 'ready'`,
      [playerUid],
    );
    return artifact;
  }

  async cancel(playerUid: string, requestId: string): Promise<WorldRequest | undefined> {
    const { rows: [world] } = await this.pool.query<WorldRequest>(
      `UPDATE world_requests
       SET status = 'failed', failure_code = 'terrain_cancelled', lease_id = NULL, lease_expires_at = NULL
       WHERE player_uid = $1 AND request_id = $2 AND status IN ('queued', 'generating')
       RETURNING ${worldColumns}`,
      [playerUid, requestId],
    );
    return world ?? await this.load(playerUid);
  }

  async removeReadyWorld(playerUid: string, worldId: string, removeAssets: () => Promise<void>) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: [world] } = await client.query<{ world_id: string; status: WorldRequest['status'] }>(
        'SELECT world_id, status FROM world_requests WHERE player_uid = $1 FOR UPDATE', [playerUid]);
      if (world?.world_id === worldId) {
        if (world.status !== 'ready') {
          await client.query('ROLLBACK');
          return false;
        }
        await removeAssets();
        await client.query('DELETE FROM world_requests WHERE player_uid = $1 AND world_id = $2', [playerUid, worldId]);
      }
      await client.query('COMMIT');
      return true;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async replaceFailed(playerUid: string, selection: WorldSelection, failedRequestId: string) {
    const { rows: [world] } = await this.pool.query<WorldRequest>(
      `UPDATE world_requests
       SET request_id = $2, latitude = $3, longitude = $4, area_km2 = $5, side_meters = $6, boundary = $8::jsonb,
           status = 'queued', failure_code = NULL, created_at = statement_timestamp()
       WHERE player_uid = $1 AND request_id = $7 AND status = 'failed' AND request_id <> $2
       RETURNING ${worldColumns}`,
      [playerUid, selection.requestId, selection.latitude, selection.longitude, selection.areaKm2, selection.sideMeters ?? null, failedRequestId, selection.boundary ? JSON.stringify(selection.boundary) : null],
    );
    if (world) return { created: true, world };
    return { created: false, world: await this.load(playerUid) };
  }

  async queue(playerUid: string, selection: WorldSelection) {
    const { rows: [created] } = await this.pool.query<WorldRequest>(
      `INSERT INTO world_requests (player_uid, request_id, latitude, longitude, area_km2, side_meters, boundary)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
       ON CONFLICT (player_uid) DO NOTHING
       RETURNING ${worldColumns}`,
      [playerUid, selection.requestId, selection.latitude, selection.longitude, selection.areaKm2, selection.sideMeters ?? null, selection.boundary ? JSON.stringify(selection.boundary) : null],
    );
    if (created) return { created: true, world: created };

    // Read in a separate statement so a concurrent insert that won the conflict is visible.
    return { created: false, world: await this.load(playerUid) };
  }
}

export type WorldRoutes = Pick<WorldStore, keyof WorldStore> &
  Partial<Pick<MySqlWorldStore, 'saveTownRoute'>>;

export function registerWorldRoutes(api: FastifyInstance, store: WorldRoutes, terrainRoot?: string, preview?: ReturnType<typeof createTerrainPreview>, links?: TerrainLinks, storage?: Pick<TerrainStorage, 'links' | 'removeWorld'>) {
  if (preview) {
    api.post<{ Body: PreviewArea }>('/world/preview', {
      schema: { body: {
        type: 'object', additionalProperties: false,
        required: ['latitude', 'longitude', 'areaKm2'], properties: { ...areaProperties, boundary: boundarySchema },
      } },
    }, async (request, reply) => {
      if (!validBoundary(request.body)) return reply.code(400).send({ code: 'invalid_world_boundary' });
      const result = await preview(request.playerUid, request.body);
      if (result.status !== 200) return reply.code(result.status).send({ code: result.code });
      return result.preview;
    });
  }

  api.get('/world', async (request, reply) => {
    const world = await store.load(request.playerUid);
    if (!world) return reply.code(404).send({ code: 'world_not_found' });
    return world;
  });

  if (terrainRoot) {
    api.get('/world/parcels', async (request, reply) => {
      const land = await store.loadParcels(request.playerUid, terrainRoot);
      return land ?? reply.code(404).send({ code: 'world_parcels_unavailable' });
    });

    if (store.saveTownRoute) api.put<{
      Params: { kind: TownRoute['kind'] };
      Body: { worldId: string; expectedRevision: number; points: TownRoute['points'] };
    }>('/world/town/routes/:kind', {
      schema: {
        params: { type: 'object', required: ['kind'], properties: {
          kind: { enum: ['road', 'water', 'power', 'wastewater'] },
        } },
        body: { type: 'object', additionalProperties: false, required: ['worldId', 'expectedRevision', 'points'],
          properties: {
            worldId: selectionSchema.properties.requestId,
            expectedRevision: { type: 'integer', minimum: 0, maximum: 2147483646 },
            points: { type: 'array', maxItems: 24, items: {
              type: 'object', additionalProperties: false, required: ['east', 'north'],
              properties: { east: { type: 'number', minimum: -1500, maximum: 1500 },
                north: { type: 'number', minimum: -1500, maximum: 1500 } },
            } },
          } },
      },
    }, async (request, reply) => {
      const route = await store.saveTownRoute!(request.playerUid, terrainRoot,
        { ...request.body, worldId: request.body.worldId.toLowerCase(), kind: request.params.kind });
      return 'code' in route ? reply.code(409).send(route) : route;
    });

    if (links || storage) {
      api.get('/world/terrain-links', async (request, reply) => {
        const artifact = await store.loadArtifact(request.playerUid);
        if (!artifact) return reply.code(404).send({ code: 'terrain_not_found' });
        const names = ['manifest.json'];
        const axis = Math.sqrt(artifact.areaKm2);
        for (let y = 0; y < axis; y++) {
          for (let x = 0; x < axis; x++) names.push(`height-${x}-${y}.f32`, `water-${x}-${y}.u8`);
        }
        if (storage) {
          try {
            const assets = await storage.links(artifact.worldId, artifact.artifactId, names);
            if (assets) return { expiresInSeconds: terrainLinkSeconds, assets };
          } catch {
            request.log.warn({ event: 'terrain_cloud_link_failed', artifactId: artifact.artifactId });
          }
        }
        if (!links) return reply.code(404).send({ code: 'terrain_not_found' });
        return {
          expiresInSeconds: terrainLinkSeconds,
          assets: Object.fromEntries(names.map((name) => [name, links.issue(artifact.worldId, artifact.artifactId, name)])),
        };
      });
    }

    api.get<{ Params: { filename: string } }>('/world/terrain/:filename', async (request, reply) => {
      const artifact = await store.loadArtifact(request.playerUid);
      const { filename } = request.params;
      const waterFile = filename.startsWith('water-');
      const chunk = (waterFile ? /^water-([0-2])-([0-2])\.u8$/ : /^height-([0-2])-([0-2])\.f32$/).exec(filename);
      const chunksPerAxis = artifact ? Math.sqrt(artifact.areaKm2) : 0;
      const validChunk = chunk && Number(chunk[1]) < chunksPerAxis && Number(chunk[2]) < chunksPerAxis;
      if (!artifact || (filename !== 'manifest.json' && !validChunk)) {
        return reply.code(404).send({ code: 'terrain_not_found' });
      }

      return sendTerrainFile(reply, terrainRoot, artifact, filename);
    });
  }

  api.post<{ Body: { requestId: string } }>('/world/cancel', {
    schema: { body: {
      type: 'object', additionalProperties: false, required: ['requestId'],
      properties: { requestId: selectionSchema.properties.requestId },
    } },
  }, async (request, reply) => {
    const world = await store.cancel(request.playerUid, request.body.requestId);
    if (!world) return reply.code(404).send({ code: 'world_not_found' });
    if (world.requestId === request.body.requestId.toLowerCase() && world.failureCode === 'terrain_cancelled')
      return world;
    return reply.code(409).send({ code: 'world_cannot_cancel', world });
  });

  api.post<{ Body: { worldId: string } }>('/world/delete', {
    schema: { body: {
      type: 'object', additionalProperties: false, required: ['worldId'],
      properties: { worldId: selectionSchema.properties.requestId },
    } },
  }, async (request, reply) => {
    const worldId = request.body.worldId.toLowerCase();
    try {
      const removed = await store.removeReadyWorld(request.playerUid, worldId, () => removeWorldTerrain(worldId, terrainRoot, storage));
      if (removed) return reply.code(204).send();
      return reply.code(409).send({ code: 'world_not_ready_to_delete' });
    } catch (error) {
      request.log.error({ err: error, worldId }, 'World deletion failed');
      return reply.code(503).send({ code: 'world_deletion_unavailable' });
    }
  });

  api.post<{ Body: WorldSubmission }>('/world', {
    schema: { body: selectionSchema },
  }, async (request, reply) => {
    const selection = request.body;
    if (!validBoundary(selection)) return reply.code(400).send({ code: 'invalid_world_boundary' });
    const { created, world } = selection.replaceFailedRequestId
      ? await store.replaceFailed(request.playerUid, selection, selection.replaceFailedRequestId)
      : await store.queue(request.playerUid, selection);
    if (!world) return reply.code(409).send({ code: 'world_selection_changed' });
    if (created) return reply.code(201).send(world);

    if (world.requestId !== selection.requestId.toLowerCase()) {
      return reply.code(409).send({ code: 'world_already_exists', world });
    }
    if (world.latitude !== selection.latitude || world.longitude !== selection.longitude ||
        world.areaKm2 !== selection.areaKm2 || world.sideMeters !== (selection.sideMeters ?? null) ||
        JSON.stringify(world.boundary ?? null) !== JSON.stringify(selection.boundary?.map(({ east, north }) => ({ east, north })) ?? null)) {
      return reply.code(409).send({ code: 'request_id_reused', world });
    }
    return world;
  });
}
