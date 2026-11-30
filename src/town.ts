import type { PoolClient } from 'pg';

export const buildingKinds = ['road', 'cottage', 'water_tower', 'workshop', 'school', 'clinic', 'road_extension',
  'power_station', 'water_treatment', 'rowhouse', 'park', 'hospital'] as const;
export type BuildingKind = typeof buildingKinds[number];

type Service = 'water' | 'power' | 'wastewater' | 'jobs' | 'education' | 'health' | 'recreation';
type BuildingOption = {
  price: number;
  limit: number;
  housing: number;
  requires: BuildingKind | null;
  service?: Service;
  capacity?: number;
};

const catalog: Record<BuildingKind, BuildingOption> = {
  road: { price: 6, limit: 1, housing: 0, requires: null },
  cottage: { price: 12, limit: 4, housing: 3, requires: 'road' },
  water_tower: { price: 10, limit: 2, housing: 0, requires: 'road', service: 'water', capacity: 12 },
  workshop: { price: 14, limit: 2, housing: 0, requires: 'cottage', service: 'jobs', capacity: 4 },
  school: { price: 18, limit: 2, housing: 0, requires: 'cottage', service: 'education', capacity: 6 },
  road_extension: { price: 12, limit: 1, housing: 0, requires: 'road' },
  power_station: { price: 20, limit: 2, housing: 0, requires: 'road', service: 'power', capacity: 12 },
  water_treatment: { price: 18, limit: 2, housing: 0, requires: 'road', service: 'wastewater', capacity: 12 },
  rowhouse: { price: 30, limit: 2, housing: 6, requires: 'road_extension' },
  park: { price: 16, limit: 2, housing: 0, requires: 'road_extension', service: 'recreation', capacity: 6 },
  hospital: { price: 28, limit: 1, housing: 0, requires: 'clinic', service: 'health', capacity: 12 },
  clinic: { price: 20, limit: 2, housing: 0, requires: 'cottage', service: 'health', capacity: 8 },
};
const residentIntervalSeconds = 60;

export type TownBuilding = { buildingId: string; kind: BuildingKind; builtAt: string; moveInAt?: string | null };
export type TownError = 'town_requires_expansion' | 'town_requires_road' | 'town_requires_cottage' | 'town_requires_road_extension' | 'town_requires_clinic' | 'town_requires_utilities' | 'town_building_limit';

const buildingJson = `jsonb_build_object('buildingId', building_id, 'kind', kind,
  'builtAt', to_char(built_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) || CASE WHEN kind = 'rowhouse' THEN jsonb_build_object(
    'moveInAt', to_char(move_in_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
    ELSE '{}'::jsonb END`;

export const townBuildingsExpression = `COALESCE((
  SELECT jsonb_agg(${buildingJson} ORDER BY built_at, building_id)
  FROM farm_town_buildings WHERE player_uid = player.uid
), '[]'::jsonb)`;

function utilityHousingCapacity(capacities: Record<Service, number>) {
  return Math.min(capacities.water, capacities.power, capacities.wastewater);
}

export function townState(buildings: TownBuilding[], now: Date) {
  let residents = 0;
  let housingCapacity = 0;
  let nextArrival = Infinity;
  let waitingHousingCapacity = 0;
  const cohorts = { cottage: 0, rowhouse: 0 };
  const capacities: Record<Service, number> = { water: 0, power: 0, wastewater: 0, jobs: 0, education: 0, health: 0, recreation: 0 };
  for (const building of buildings) {
    const { housing, service, capacity } = catalog[building.kind];
    if (service && capacity) capacities[service] += capacity;
    housingCapacity += housing;
    if (building.kind === 'cottage' || building.kind === 'rowhouse') {
      if (building.moveInAt === null) {
        waitingHousingCapacity += housing;
        continue;
      }
      const moveInAt = Date.parse(building.moveInAt ?? building.builtAt);
      const elapsedSeconds = (now.getTime() - moveInAt) / 1000;
      const occupants = Math.min(housing, Math.max(0, Math.floor(elapsedSeconds / residentIntervalSeconds)));
      residents += occupants;
      cohorts[building.kind] += occupants;
      if (occupants < housing) nextArrival = Math.min(nextArrival, moveInAt + (occupants + 1) * residentIntervalSeconds * 1000);
    }
  }
  const served = {
    water: Math.min(residents, capacities.water),
    power: Math.min(residents, capacities.power),
    wastewater: Math.min(residents, capacities.wastewater),
    jobs: Math.min(residents, capacities.jobs),
    education: Math.min(residents, capacities.education),
    health: Math.min(residents, capacities.health),
    recreation: Math.min(residents, capacities.recreation),
  };
  const wellbeing = residents === 0 ? 0 : Math.min(100, Math.round(
    40 + (10 / residents) * (served.water + served.power + served.wastewater +
      served.jobs + served.education + served.health + served.recreation),
  ));
  const missingMoveInServices = (['jobs', 'education', 'health'] as const).filter((service) => capacities[service] === 0);
  return { buildings, housingCapacity, residents, residentIntervalSeconds, catalog, capacities, served, wellbeing,
    cohorts, waitingHousingCapacity, missingMoveInServices,
    utilityHousingCapacity: utilityHousingCapacity(capacities),
    nextResidentAt: Number.isFinite(nextArrival) ? new Date(nextArrival).toISOString() : null };
}

export function constructionPrice(kind: BuildingKind, town: ReturnType<typeof townState>, expansionOwned: boolean): number | TownError {
  if (!expansionOwned) return 'town_requires_expansion';
  const option = catalog[kind];
  if (option.requires && !town.buildings.some((building) => building.kind === option.requires)) {
    if (option.requires === 'road_extension') return 'town_requires_road_extension';
    if (option.requires === 'clinic') return 'town_requires_clinic';
    return option.requires === 'road' ? 'town_requires_road' : 'town_requires_cottage';
  }
  if (town.buildings.filter((building) => building.kind === kind).length >= option.limit) return 'town_building_limit';
  const requiresUtilities = kind === 'rowhouse' ||
    (kind === 'cottage' && town.buildings.some((building) => building.kind === 'rowhouse'));
  if (requiresUtilities && town.housingCapacity + option.housing > town.utilityHousingCapacity)
    return 'town_requires_utilities';
  return option.price;
}

export async function constructBuilding(client: PoolClient, playerUid: string, kind: BuildingKind, now: Date) {
  const { rows: [{ building }] } = await client.query<{ building: TownBuilding }>(
    `INSERT INTO farm_town_buildings (player_uid, kind, built_at)
     VALUES ($1, $2, $3) RETURNING ${buildingJson} AS building`,
    [playerUid, kind, now],
  );
  return building;
}


export async function activateRowhouses(client: PoolClient, playerUid: string, buildings: TownBuilding[], now: Date) {
  const town = townState(buildings, now);
  if (!town.waitingHousingCapacity || town.missingMoveInServices.length ||
      town.housingCapacity > town.utilityHousingCapacity) return buildings;

  await client.query(
    "UPDATE farm_town_buildings SET move_in_at = $2 WHERE player_uid = $1 AND kind = 'rowhouse' AND move_in_at IS NULL",
    [playerUid, now],
  );
  return buildings.map((building) => building.kind === 'rowhouse' && building.moveInAt === null
    ? { ...building, moveInAt: now.toISOString() }
    : building);
}
