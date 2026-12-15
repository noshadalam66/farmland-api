import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Pool, PoolClient } from 'pg';

export const worldParcelPrice = 10;

type Parcel = {
  code: string;
  westMeters: number;
  northMeters: number;
  sideMeters: number;
  reserved: boolean;
  eligible: boolean;
  soil?: { sourceId: string; mapUnitId: string; mapUnitName: string } | null;
  nearestRoadMeters?: number | null;
  nearestWaterSampleMeters?: number | null;
  overview: {
    minElevationMeters: number;
    maxElevationMeters: number;
    waterPercent: number | null;
    steepLandPercent: number | null;
  };
};

export async function loadWorldParcels(db: Pool | PoolClient | PoolConnection, terrainRoot: string, playerUid: string, lockWorld = false) {
  if ('execute' in db && 'release' in db) {
    const [[world]] = await db.execute<(RowDataPacket & { world_id: string; artifact_id: string })[]>(
      `SELECT world_id, artifact_id FROM world_requests WHERE player_uid = ? AND status = 'ready'
       ${lockWorld ? 'FOR UPDATE' : ''}`, [playerUid]);
    if (!world) return null;
    const [parcels] = await db.execute<(RowDataPacket & { parcel_code: string })[]>(
      'SELECT parcel_code FROM farm_world_parcels WHERE world_id = ?', [world.world_id]);
    return loadParcelManifest(terrainRoot, world.world_id, world.artifact_id, parcels.map(({ parcel_code }) => parcel_code));
  }
  const { rows: [world] } = await db.query<{ world_id: string; artifact_id: string; owned: string[] }>(
    `SELECT world_id, artifact_id, ARRAY(
       SELECT parcel_code FROM farm_world_parcels WHERE world_id = world.world_id
     ) AS owned FROM world_requests AS world WHERE player_uid = $1 AND status = 'ready'
     ${lockWorld ? 'FOR UPDATE OF world' : ''}`,
    [playerUid],
  );
  return world ? loadParcelManifest(terrainRoot, world.world_id, world.artifact_id, world.owned) : null;
}

export async function loadParcelManifest(terrainRoot: string, worldId: string, artifactId: string, ownedParcels: string[]) {

  let manifest: { parcels?: Parcel[] };
  try {
    manifest = JSON.parse(await readFile(join(terrainRoot, worldId, artifactId, 'manifest.json'), 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const parcels = manifest.parcels ?? [];
  const ownedCodes = new Set(ownedParcels);
  const connectedCodes = new Set(parcels.filter((parcel) => parcel.reserved || ownedCodes.has(parcel.code))
    .map((parcel) => parcel.code));
  const bordersOwnedLand = (code: string) => {
    const [x, y] = code.split('-').map(Number);
    return connectedCodes.has(`${x - 1}-${y}`) || connectedCodes.has(`${x + 1}-${y}`) ||
      connectedCodes.has(`${x}-${y - 1}`) || connectedCodes.has(`${x}-${y + 1}`);
  };
  // Allow a new foothold if water or steep terrain cuts off every neighboring parcel.
  const hasFrontier = parcels.some((parcel) => parcel.eligible && !ownedCodes.has(parcel.code) && bordersOwnedLand(parcel.code));
  return {
    worldId,
    parcels: parcels.map((parcel) => {
      const owned = ownedCodes.has(parcel.code);
      return {
        ...parcel, owned, price: worldParcelPrice,
        available: parcel.eligible && !owned && (!hasFrontier || bordersOwnedLand(parcel.code)),
      };
    }),
  };
}
