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

export async function loadWorldParcels(db: Pool | PoolClient, terrainRoot: string, playerUid: string) {
  const { rows: [world] } = await db.query<{ world_id: string; artifact_id: string; owned: string[] }>(
    `SELECT world_id, artifact_id, ARRAY(
       SELECT parcel_code FROM farm_world_parcels WHERE world_id = world.world_id
     ) AS owned FROM world_requests AS world WHERE player_uid = $1 AND status = 'ready'`,
    [playerUid],
  );
  if (!world) return null;

  let manifest: { parcels?: Parcel[] };
  try {
    manifest = JSON.parse(await readFile(join(terrainRoot, world.world_id, world.artifact_id, 'manifest.json'), 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  return {
    worldId: world.world_id,
    parcels: (manifest.parcels ?? []).map((parcel) => ({
      ...parcel, owned: world.owned.includes(parcel.code), price: worldParcelPrice,
    })),
  };
}
