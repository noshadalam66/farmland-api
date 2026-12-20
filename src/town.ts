import { randomUUID } from 'node:crypto';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { roadAccess, townNetworkState, type TownDistrict, type TownNetworks } from './town-networks.js';
import type { PoolClient } from 'pg';
import type { TownPoint } from './town-geography.js';
import { allocateTownServices, geographicServiceKinds, serviceRadii, type GeographicService,
  type ServiceHome, type ServiceProvider } from './town-service-coverage.js';

export const buildingKinds = ['road', 'cottage', 'water_tower', 'workshop', 'school', 'clinic', 'road_extension',
  'power_station', 'water_treatment', 'rowhouse', 'park', 'hospital', 'apartment', 'grocery', 'restaurant', 'pharmacy', 'college', 'logistics_yard', 'fire_station', 'community_center', 'bridge', 'utility_hub', 'waste_center'] as const;
export type BuildingKind = typeof buildingKinds[number];

export const townServiceActions = ['upgrade_town_service', 'assign_town_staff', 'release_town_staff'] as const;
export type TownServiceAction = typeof townServiceActions[number];

type Service = 'water' | 'power' | 'wastewater' | 'jobs' | 'education' | 'health' | 'recreation' | 'safety' | 'retail';
type Zone = 'residential' | 'commercial' | 'education' | 'healthcare' | 'industrial' | 'infrastructure' | 'recreation';
type BuildingOption = {
  zone: Zone;
  requiresSite?: boolean;
  minimumResidents?: number;
  price: number;
  limit: number;
  housing: number;
  requires: BuildingKind | null;
  service?: Service;
  capacity?: number;
};

const catalog: Record<BuildingKind, BuildingOption> = {
  road: { zone: 'infrastructure', price: 6, limit: 1, housing: 0, requires: null },
  cottage: { zone: 'residential', price: 12, limit: 4, housing: 3, requires: 'road' },
  water_tower: { zone: 'infrastructure', price: 10, limit: 2, housing: 0, requires: 'road', service: 'water', capacity: 12 },
  workshop: { zone: 'industrial', price: 14, limit: 2, housing: 0, requires: 'cottage', service: 'jobs', capacity: 4 },
  school: { zone: 'education', price: 18, limit: 2, housing: 0, requires: 'cottage', service: 'education', capacity: 6 },
  road_extension: { zone: 'infrastructure', price: 12, limit: 1, housing: 0, requires: 'road' },
  power_station: { zone: 'infrastructure', price: 20, limit: 2, housing: 0, requires: 'road', service: 'power', capacity: 12 },
  water_treatment: { zone: 'infrastructure', price: 18, limit: 2, housing: 0, requires: 'road', service: 'wastewater', capacity: 12 },
  rowhouse: { zone: 'residential', price: 30, limit: 2, housing: 6, requires: 'road_extension' },
  park: { zone: 'recreation', price: 16, limit: 2, housing: 0, requires: 'road_extension', service: 'recreation', capacity: 6 },
  hospital: { zone: 'healthcare', price: 28, limit: 1, housing: 0, requires: 'clinic', service: 'health', capacity: 12 },
  apartment: { requiresSite: true, zone: 'residential', price: 52, limit: 3, housing: 8, requires: 'road_extension', minimumResidents: 6 },
  grocery: { requiresSite: true, zone: 'commercial', price: 23, limit: 2, housing: 0, requires: 'road_extension', service: 'retail', capacity: 8, minimumResidents: 3 },
  restaurant: { requiresSite: true, zone: 'commercial', price: 31, limit: 2, housing: 0, requires: 'grocery', service: 'retail', capacity: 10, minimumResidents: 6 },
  pharmacy: { requiresSite: true, zone: 'healthcare', price: 24, limit: 2, housing: 0, requires: 'clinic', service: 'health', capacity: 8, minimumResidents: 3 },
  college: { requiresSite: true, zone: 'education', price: 42, limit: 1, housing: 0, requires: 'school', service: 'education', capacity: 16, minimumResidents: 6 },
  logistics_yard: { requiresSite: true, zone: 'industrial', price: 36, limit: 2, housing: 0, requires: 'road_extension', service: 'jobs', capacity: 12, minimumResidents: 6 },
  fire_station: { requiresSite: true, zone: 'infrastructure', price: 30, limit: 2, housing: 0, requires: 'road_extension', service: 'safety', capacity: 20, minimumResidents: 4 },
  community_center: { requiresSite: true, zone: 'recreation', price: 28, limit: 2, housing: 0, requires: 'park', service: 'recreation', capacity: 12, minimumResidents: 6 },
  bridge: { requiresSite: true, zone: 'infrastructure', price: 32, limit: 1, housing: 0, requires: 'road_extension', minimumResidents: 6 },
  utility_hub: { requiresSite: true, zone: 'infrastructure', price: 46, limit: 2, housing: 0, requires: 'bridge', minimumResidents: 8 },
  waste_center: { requiresSite: true, zone: 'infrastructure', price: 31, limit: 2, housing: 0, requires: 'bridge', service: 'wastewater', capacity: 16, minimumResidents: 8 },
  clinic: { zone: 'healthcare', price: 20, limit: 2, housing: 0, requires: 'cottage', service: 'health', capacity: 8 },
};
const siteCounts: Record<Zone, number> = {
  residential: 10, commercial: 6, education: 5, healthcare: 6, industrial: 6, infrastructure: 14, recreation: 6,
};
export const townZones = ['default', ...(Object.keys(siteCounts) as Zone[])] as const;
export type TownZone = Zone | 'default';
export type TownZoning = Partial<Record<string, Zone>>;

const bridgeSite = 'infrastructure:8';

function citySites(buildings: TownBuilding[], zoning: TownZoning) {
  const occupied = new Map(buildings.filter((item) => item.site).map((item) => [item.site, item]));
  const connected = buildings.some((item) => item.kind === 'bridge');
  return (Object.entries(siteCounts) as [Zone, number][]).flatMap(([zone, count]) =>
    Array.from({ length: count }, (_, index) => {
      const site = `${zone}:${index + 1}`;
      const east = index >= Math.ceil(count / 2);
      return { site, zone: zoning[site] ?? zone, baseZone: zone, district: (east ? 'east' : 'west') as TownDistrict, connected: !east || connected || site === bridgeSite,
        occupiedBy: occupied.get(site)?.kind ?? null, rotation: occupied.get(site)?.rotation ?? 0, bridgeOnly: site === bridgeSite };
    }));
}

export function cityBudgetPeriod(now: Date): string {
  const monday = new Date(now);
  monday.setUTCDate(monday.getUTCDate() - (monday.getUTCDay() + 6) % 7);
  return monday.toISOString().slice(0, 10);
}

export function cityOperatingBudget(buildings: TownBuilding[], now: Date, paid: boolean) {
  const cost = buildings.reduce((total, building) => building.site
    ? total + Math.max(1, Math.floor(catalog[building.kind].price / 15)) * (building.tier ?? 1) : total, 0);
  return { period: cityBudgetPeriod(now), cost, paid, due: paid ? 0 : cost };
}

export function cityBudgetPaidExpression(day: string) {
  return `EXISTS (SELECT 1 FROM starter_farm_commands WHERE player_uid = player.uid
    AND city_budget_period = ${day})`;
}

const residentIntervalSeconds = 60;

export type TownBuilding = { buildingId: string; kind: BuildingKind; builtAt: string; tier?: number; upgradePrice?: number; assignedStaff?: number; staffLimit?: number; moveInAt?: string | null; site?: string | null; rotation?: number };
export type TownError = 'town_requires_expansion' | 'town_requires_road' | 'town_requires_cottage' | 'town_requires_road_extension' | 'town_requires_clinic' | 'town_requires_utilities' | 'town_building_limit' | 'town_requires_building' | 'town_requires_residents' | 'town_site_required' | 'town_site_invalid' | 'town_site_occupied' | 'town_site_disconnected' | 'city_budget_already_paid' | 'city_budget_empty' | 'town_service_not_found' | 'town_service_max_tier' | 'town_staff_unavailable' | 'town_staff_full' | 'town_staff_empty';

const buildingJson = `jsonb_build_object('buildingId', building_id, 'kind', kind, 'site', site_code, 'rotation', rotation, 'tier', tier, 'assignedStaff', assigned_staff,
  'builtAt', to_char(built_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) || CASE WHEN kind IN ('rowhouse', 'apartment') THEN jsonb_build_object(
    'moveInAt', to_char(move_in_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
    ELSE '{}'::jsonb END`;

export const townBuildingsExpression = `COALESCE((
  SELECT jsonb_agg(${buildingJson} ORDER BY built_at, building_id)
  FROM farm_town_buildings WHERE player_uid = player.uid
), '[]'::jsonb)`;

function utilityHousingCapacity(capacities: Record<Service, number>) {
  return Math.min(capacities.water, capacities.power, capacities.wastewater);
}

export function townState(buildings: TownBuilding[], now: Date, paid = false, zoning: TownZoning = {}, networkSettings: TownNetworks = {}, positions?: ReadonlyMap<string, TownPoint>) {
  let residents = 0;
  let housingCapacity = 0;
  let nextArrival = Infinity;
  let waitingHousingCapacity = 0;
  const cohorts = { cottage: 0, rowhouse: 0, apartment: 0 };
  const capacities: Record<Service, number> = { water: 0, power: 0, wastewater: 0, jobs: 0, education: 0, health: 0, recreation: 0, safety: 0, retail: 0 };
  const sites = citySites(buildings, zoning);
  const siteDistricts = new Map(sites.map((site) => [site.site, site.district]));
  const road = buildings.some((building) => building.kind === 'road');
  const bridge = buildings.some((building) => building.kind === 'bridge');
  const usingNetworkControls = Object.keys(networkSettings).length > 0;
  const coverage = { west: { demand: 0, residents: 0 }, east: { demand: 0, residents: 0 } };
  const homes: ServiceHome[] = [], providers: ServiceProvider[] = [];
  for (const building of buildings) {
    const { housing, service, capacity } = catalog[building.kind];
    const district = building.site ? siteDistricts.get(building.site) ?? 'west' : 'west';
    const connected = roadAccess(networkSettings, district, road, bridge);
    const point = building.site ? positions?.get(building.site) : undefined;
    if (!usingNetworkControls || connected) {
      if (building.kind === 'utility_hub') {
        capacities.water += 16;
        capacities.power += 16;
      }
      if (service && capacity) {
        const staffedCapacity = capacity + (building.tier === 2 ? Math.ceil(capacity / 2) : 0) + 2 * (building.assignedStaff ?? 0);
        capacities[service] += staffedCapacity;
        if (positions && connected && Object.hasOwn(serviceRadii, building.kind)) {
          providers.push({ kind: service as GeographicService, capacity: staffedCapacity,
            radius: serviceRadii[building.kind as keyof typeof serviceRadii], point });
        }
      }
    }
    coverage[district].demand += housing;
    housingCapacity += housing;
    if (building.kind === 'cottage' || building.kind === 'rowhouse' || building.kind === 'apartment') {
      if (building.moveInAt === null) {
        waitingHousingCapacity += housing;
        continue;
      }
      const moveInAt = Date.parse(building.moveInAt ?? building.builtAt);
      const elapsedSeconds = (now.getTime() - moveInAt) / 1000;
      const occupants = Math.min(housing, Math.max(0, Math.floor(elapsedSeconds / residentIntervalSeconds)));
      residents += occupants;
      coverage[district].residents += occupants;
      if (positions && occupants > 0) homes.push({ site: building.site, district, residents: occupants, connected, point });
      cohorts[building.kind] += occupants;
      if (occupants < housing) nextArrival = Math.min(nextArrival, moveInAt + (occupants + 1) * residentIntervalSeconds * 1000);
    }
  }
  const geography = positions ? allocateTownServices(homes, providers) : undefined;
  const networks = townNetworkState(networkSettings, road, bridge, coverage, capacities, geography?.districts);
  const connectedUtility = (kind: 'water' | 'power' | 'wastewater') => usingNetworkControls
    ? networks.districts.reduce((total, district) => total + Math.min(district.services.jobs.demand, district.utilities[kind].supplied), 0)
    : Math.min(residents, capacities[kind]);
  const connectedService = (kind: GeographicService) => usingNetworkControls || geography
    ? networks.districts.reduce((total, district) => total + district.services[kind].supplied, 0)
    : Math.min(residents, capacities[kind]);
  const served = {
    water: connectedUtility('water'),
    power: connectedUtility('power'),
    wastewater: connectedUtility('wastewater'),
    jobs: connectedService('jobs'),
    education: connectedService('education'),
    health: connectedService('health'),
    recreation: Math.min(residents, capacities.recreation),
    safety: Math.min(residents, capacities.safety),
    retail: Math.min(residents, capacities.retail),
  };
  const wellbeing = residents === 0 ? 0 : Math.min(100, Math.round(
    40 + (10 / residents) * (served.water + served.power + served.wastewater +
      served.jobs + served.education + served.health + served.recreation + 0.5 * (served.safety + served.retail)),
  ));
  const missingMoveInServices = (['jobs', 'education', 'health'] as const).filter((service) => capacities[service] === 0);
  const waitingApartments = buildings.filter((entry) => entry.kind === 'apartment' && entry.moveInAt === null);
  const cityHousing = buildings.filter((entry) => entry.kind === 'apartment').length * catalog.apartment.housing;
  const missingCityServices = (['jobs', 'education', 'health', 'safety'] as const)
    .filter((service) => waitingApartments.length > 0 && capacities[service] < cityHousing);
  const assignedStaff = buildings.reduce((total, building) => total + (building.assignedStaff ?? 0), 0);
  return { buildings: buildings.map((building) => ({ ...building, upgradePrice: serviceUpgradePrice(building),
    staffLimit: staffLimit(building) })), availableStaff: Math.max(0, residents - assignedStaff), sites, zoning, networks, budget: cityOperatingBudget(buildings, now, paid),
    waitingForCityBudget: !paid && waitingApartments.some((building) => Boolean(building.site)), missingCityServices, housingCapacity, residents, residentIntervalSeconds, catalog, capacities, served, wellbeing,
    ...(geography ? { geographicServices: { kinds: geographicServiceKinds, radii: serviceRadii,
      homes: geography.coverage } } : {}),
    cohorts, waitingHousingCapacity, missingMoveInServices,
    utilityHousingCapacity: utilityHousingCapacity(capacities),
    nextResidentAt: Number.isFinite(nextArrival) ? new Date(nextArrival).toISOString() : null };
}

export function constructionPrice(kind: BuildingKind, town: ReturnType<typeof townState>, expansionOwned: boolean, siteCode?: string): number | TownError {
  if (!expansionOwned) return 'town_requires_expansion';
  const option = catalog[kind];
  if (!siteCode && option.requiresSite) return 'town_site_required';
  let district: TownDistrict = 'west';
  if (siteCode) {
    const site = town.sites.find((entry) => entry.site === siteCode);
    if (!site || site.zone !== option.zone || site.bridgeOnly !== (kind === 'bridge')) return 'town_site_invalid';
    if (site.occupiedBy !== null) return 'town_site_occupied';
    if (!site.connected) return 'town_site_disconnected';
    district = site.district;
  }
  if (kind !== 'road' && kind !== 'bridge' && Object.keys(town.networks.settings).length > 0 &&
      !town.networks.districts.find((network) => network.district === district)?.road.connected)
    return 'town_site_disconnected';
  if (option.requires && !town.buildings.some((building) => building.kind === option.requires)) {
    if (option.requires === 'road_extension') return 'town_requires_road_extension';
    if (option.requires === 'clinic') return 'town_requires_clinic';
    if (option.requires === 'road') return 'town_requires_road';
    return option.requires === 'cottage' ? 'town_requires_cottage' : 'town_requires_building';
  }
  if (town.residents < (option.minimumResidents ?? 0)) return 'town_requires_residents';
  if (town.buildings.filter((building) => building.kind === kind).length >= option.limit) return 'town_building_limit';
  const requiresUtilities = kind === 'rowhouse' || kind === 'apartment' ||
    (kind === 'cottage' && town.buildings.some((building) => building.kind === 'rowhouse' || building.kind === 'apartment'));
  if (requiresUtilities && town.housingCapacity + option.housing > town.utilityHousingCapacity)
    return 'town_requires_utilities';
  return option.price;
}

export function staffLimit(building: TownBuilding) {
  const service = catalog[building.kind].service;
  return service === 'health' || service === 'education' ? building.tier ?? 1 : 0;
}

export function serviceUpgradePrice(building: TownBuilding) {
  return staffLimit(building) === 1
    ? Math.ceil(catalog[building.kind].price * 0.75) : undefined;
}

export async function setTownStaff(client: PoolClient | PoolConnection, playerUid: string, buildingId: string, count: number) {
  if ('execute' in client) {
    await client.execute('UPDATE farm_town_buildings SET assigned_staff = ? WHERE player_uid = ? AND building_id = ?',
      [count, playerUid, buildingId]);
    return;
  }
  await client.query('UPDATE farm_town_buildings SET assigned_staff = $3 WHERE player_uid = $1 AND building_id = $2',
    [playerUid, buildingId, count]);
}

export async function upgradeTownService(client: PoolClient | PoolConnection, playerUid: string, buildingId: string) {
  if ('execute' in client) {
    await client.execute('UPDATE farm_town_buildings SET tier = 2 WHERE player_uid = ? AND building_id = ?',
      [playerUid, buildingId]);
    return;
  }
  await client.query('UPDATE farm_town_buildings SET tier = 2 WHERE player_uid = $1 AND building_id = $2',
    [playerUid, buildingId]);
}

export async function constructBuilding(client: PoolClient | PoolConnection, playerUid: string, kind: BuildingKind, now: Date, site?: string, rotation = 0) {
  if ('execute' in client) {
    const buildingId = randomUUID();
    await client.execute(
      `INSERT INTO farm_town_buildings (building_id, player_uid, kind, built_at, site_code, rotation)
       VALUES (?, ?, ?, ?, ?, ?)`, [buildingId, playerUid, kind, now, site ?? null, rotation]);
    const [[row]] = await client.execute<(RowDataPacket & { tier: number; assigned_staff: number })[]>(
      'SELECT tier, assigned_staff FROM farm_town_buildings WHERE player_uid = ? AND building_id = ?',
      [playerUid, buildingId]);
    return { buildingId, kind, site: site ?? null, rotation, builtAt: now.toISOString(),
      tier: row.tier, assignedStaff: row.assigned_staff,
      ...(kind === 'rowhouse' || kind === 'apartment' ? { moveInAt: null } : {}) };
  }
  const { rows: [{ building }] } = await client.query<{ building: TownBuilding }>(
    `INSERT INTO farm_town_buildings (player_uid, kind, built_at, site_code, rotation)
     VALUES ($1, $2, $3, $4, $5) RETURNING ${buildingJson} AS building`,
    [playerUid, kind, now, site ?? null, rotation],
  );
  return building;
}


export function planTownMoveIns(buildings: TownBuilding[], now: Date, paid: boolean,
  networkSettings: TownNetworks, town: ReturnType<typeof townState>,
  positions?: ReadonlyMap<string, TownPoint>) {
  const moving = new Set<string>();
  const coverageBlockers: { site: string; services: GeographicService[] }[] = [];
  if (!town.waitingHousingCapacity || town.housingCapacity > town.utilityHousingCapacity) {
    return { moving, coverageBlockers };
  }
  const districts = new Map(town.sites.map((site) => [site.site, site.district]));
  const usingNetworkControls = Object.keys(networkSettings).length > 0;
  const candidates = buildings.filter((building) => {
    if (building.moveInAt !== null) return false;
    if (building.kind === 'rowhouse') {
      if (town.missingMoveInServices.length) return false;
    } else if (building.kind === 'apartment') {
      if (town.missingCityServices.length || (building.site && !paid)) return false;
    } else return false;
    const district = town.networks.districts.find((entry) =>
      entry.district === (building.site ? districts.get(building.site) ?? 'west' : 'west'));
    const mapped = building.site && positions?.has(building.site);
    return (!usingNetworkControls && !mapped) ||
      (district?.road.connected && Object.values(district.utilities).every((utility) => utility.shortfall === 0));
  });
  const openedSites = new Set<string>();
  for (const building of candidates) {
    if (building.site && positions?.has(building.site)) {
      // Reserve service against the eventual cohort size, including homes
      // already opened by this command and homes still filling up.
      const projected = buildings.map((entry) => {
        if (!catalog[entry.kind].housing ||
            (entry.moveInAt === null && entry !== building && !moving.has(entry.buildingId))) return entry;
        return { ...entry, moveInAt: new Date(0).toISOString() };
      });
      const homes = townState(projected, now, paid, {}, networkSettings, positions).geographicServices?.homes ?? [];
      const services = geographicServiceKinds.filter((kind) => homes.some((home) =>
        home.kind === kind && (home.site === building.site || openedSites.has(home.site)) &&
        home.supplied < home.demand));
      if (services.length) {
        coverageBlockers.push({ site: building.site, services });
        continue;
      }
    }
    moving.add(building.buildingId);
    if (building.site) openedSites.add(building.site);
  }
  return { moving, coverageBlockers };
}

export async function activateTownHousing(client: PoolClient | PoolConnection, playerUid: string,
  buildings: TownBuilding[], now: Date, paid: boolean, networkSettings: TownNetworks = {},
  positions?: ReadonlyMap<string, TownPoint>) {
  const town = townState(buildings, now, paid, {}, networkSettings, positions);
  const { moving } = planTownMoveIns(buildings, now, paid, networkSettings, town, positions);
  if (!moving.size) return buildings;
  if ('execute' in client) {
    const ids = [...moving];
    await client.execute(
      `UPDATE farm_town_buildings SET move_in_at = ? WHERE player_uid = ?
       AND building_id IN (${ids.map(() => '?').join(', ')})`, [now, playerUid, ...ids]);
  } else await client.query(
    'UPDATE farm_town_buildings SET move_in_at = $2 WHERE player_uid = $1 AND building_id = ANY($3::uuid[])',
    [playerUid, now, [...moving]],
  );
  return buildings.map((building) => moving.has(building.buildingId) ? { ...building, moveInAt: now.toISOString() } : building);
}
