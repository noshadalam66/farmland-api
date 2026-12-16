import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import type { Animal, Breeding } from './livestock.js';
import type { TownBuilding } from './town.js';
import type { TownOrderOutcome } from './town-orders.js';
import { utcOrderDate } from './town-orders.js';
import { cityBudgetPeriod } from './town.js';
import { seasonBounds, type ProgressionTracks, type SeasonalMetrics } from './progression.js';
import { readMySqlIndustry } from './industry.js';

type DateValue = Date | null;
type AnimalRow = RowDataPacket & {
  animal_id: string; species: Animal['species']; sex: Animal['sex']; acquired_at: Date;
  product_ready_at: DateValue; born_at: DateValue; mature_at: DateValue; processed_at: DateValue;
  mother_id: string | null; father_id: string | null; purchase_price: number | null;
  health: number; production_trait: number; produced_units: number; watered: number; automated_cycle: number;
  yield_trait: number; growth_trait: number; resistance_trait: number; temperament_trait: number;
};
type BuildingRow = RowDataPacket & {
  building_id: string; kind: TownBuilding['kind']; site_code: string | null; rotation: number;
  tier: number; assigned_staff: number; built_at: Date; move_in_at: DateValue;
};

const iso = (date: DateValue) => date?.toISOString() ?? null;

function toAnimal(row: AnimalRow): Animal {
  const traits = { yield: row.yield_trait, growth: row.growth_trait,
    resistance: row.resistance_trait, temperament: row.temperament_trait };
  return {
    animalId: row.animal_id, species: row.species, sex: row.sex, health: row.health,
    acquiredAt: row.acquired_at.toISOString(), productReadyAt: iso(row.product_ready_at),
    motherId: row.mother_id, fatherId: row.father_id, matureAt: iso(row.mature_at),
    bornAt: iso(row.born_at), purchasePrice: row.purchase_price,
    ...(row.processed_at ? { processedAt: row.processed_at.toISOString() } : {}),
    ...(Object.values(traits).some(Boolean) ? { traits } : {}),
    ...(row.produced_units ? { producedUnits: row.produced_units } : {}),
    ...(row.automated_cycle ? { automatedCycle: true } : {}),
    ...(row.watered ? { watered: true } : {}),
    ...(row.production_trait ? { productionTrait: row.production_trait } : {}),
  };
}

export async function readMySqlProgression(client: PoolConnection, uid: string, now: Date) {
  type TrackRow = RowDataPacket & { track: string; events: number; xp: number };
  type CountRow = RowDataPacket & { track: string; season_events: number; daily_events: number; weekly_events: number };
  type ClaimRow = RowDataPacket & { daily: number; weekly: number; season: number };
  const season = seasonBounds(now);
  const day = utcOrderDate(now);
  const week = cityBudgetPeriod(now);
  const [progress] = await client.execute<TrackRow[]>(
    'SELECT track, events, xp FROM farm_progression_tracks WHERE player_uid = ?', [uid]);
  const [counts] = await client.execute<CountRow[]>(
    `SELECT track, SUM(CASE WHEN day >= ? AND day < ? THEN events ELSE 0 END) AS season_events,
       SUM(CASE WHEN day = ? THEN events ELSE 0 END) AS daily_events,
       SUM(CASE WHEN day >= ? AND day < DATE_ADD(?, INTERVAL 7 DAY) THEN events ELSE 0 END) AS weekly_events
     FROM farm_progression_days WHERE player_uid = ?
       AND day >= LEAST(?, ?) AND day < GREATEST(?, DATE_ADD(?, INTERVAL 7 DAY))
     GROUP BY track`,
    [season.start, season.end, day, week, week, uid, season.start, week, season.end, week]);
  const [[claims]] = await client.execute<ClaimRow[]>(
    `SELECT EXISTS(SELECT 1 FROM starter_farm_commands
          WHERE player_uid = ? AND action = 'claim_daily_quest' AND quest_period = ?) AS daily,
       EXISTS(SELECT 1 FROM starter_farm_commands
          WHERE player_uid = ? AND action = 'claim_weekly_quest' AND quest_period = ?) AS weekly,
       EXISTS(SELECT 1 FROM starter_farm_commands
          WHERE player_uid = ? AND progression_season = ?) AS season`, [uid, day, uid, week, uid, season.start]);
  const totals = (key: 'season_events' | 'daily_events' | 'weekly_events') => Object.fromEntries(
    counts.filter((row) => Number(row[key]) > 0).map((row) => [row.track, Number(row[key])]));
  const seasonal: SeasonalMetrics = {
    events: totals('season_events'), daily: totals('daily_events'), weekly: totals('weekly_events'),
    dailyClaimed: Boolean(claims.daily), weeklyClaimed: Boolean(claims.weekly), claimed: Boolean(claims.season),
  };
  const tracks: ProgressionTracks = Object.fromEntries(
    progress.map(({ track, events, xp }) => [track, { events: Number(events), xp: Number(xp) }]));
  return { tracks, seasonal };
}

// Use the caller's transaction for a consistent snapshot of game state.
export async function readMySqlFarmContext(client: PoolConnection, uid: string, now: Date) {
  const [animals] = await client.execute<AnimalRow[]>(
    'SELECT * FROM farm_animals WHERE player_uid = ? AND processed_at IS NULL ORDER BY acquired_at, animal_id', [uid]);
  const [processed] = await client.execute<AnimalRow[]>(
    'SELECT * FROM farm_animals WHERE player_uid = ? AND processed_at IS NOT NULL ORDER BY processed_at DESC, animal_id LIMIT 16', [uid]);
  const [[pair]] = await client.execute<(RowDataPacket & {
    mother_id: string; father_id: string; ready_at: Date; started_at: DateValue;
  })[]>('SELECT mother_id, father_id, ready_at, started_at FROM farm_breeding WHERE player_uid = ?', [uid]);
  const breeding: Breeding | null = pair ? {
    motherId: pair.mother_id, fatherId: pair.father_id, readyAt: pair.ready_at.toISOString(), startedAt: iso(pair.started_at),
  } : null;
  const [[mill]] = await client.execute<(RowDataPacket & { ready_at: DateValue })[]>(
    'SELECT ready_at FROM farm_grain_mills WHERE player_uid = ?', [uid]);
  const [[bakery]] = await client.execute<(RowDataPacket & { ready_at: DateValue; queued_ready_at: DateValue })[]>(
    'SELECT ready_at, queued_ready_at FROM farm_bakeries WHERE player_uid = ?', [uid]);
  const [town] = await client.execute<BuildingRow[]>(
    'SELECT * FROM farm_town_buildings WHERE player_uid = ? ORDER BY built_at, building_id', [uid]);
  const buildings: TownBuilding[] = town.map((row) => ({
    buildingId: row.building_id, kind: row.kind, site: row.site_code, rotation: row.rotation,
    tier: row.tier, assignedStaff: row.assigned_staff, builtAt: row.built_at.toISOString(),
    ...(['rowhouse', 'apartment'].includes(row.kind) ? { moveInAt: iso(row.move_in_at) } : {}),
  }));
  const [[budget]] = await client.execute<RowDataPacket[]>(
    `SELECT 1 FROM starter_farm_commands WHERE player_uid = ?
     AND action = 'pay_city_services' AND city_budget_period = ? LIMIT 1`, [uid, cityBudgetPeriod(now)]);
  const [orders] = await client.execute<(RowDataPacket & { outcome: TownOrderOutcome })[]>(
    `SELECT IF(action = 'cancel_town_order', CONCAT('cancelled:', town_order_key), town_order_key) AS outcome
     FROM starter_farm_commands
     WHERE player_uid = ? AND action IN ('fulfil_town_order', 'cancel_town_order') AND town_order_date = ?`,
    [uid, utcOrderDate(now)]);
  const [[world]] = await client.execute<(RowDataPacket & { latitude: number; longitude: number })[]>(
    "SELECT latitude, longitude FROM world_requests WHERE player_uid = ? AND status = 'ready'", [uid]);
  const progress = await readMySqlProgression(client, uid, now);
  const industry = await readMySqlIndustry(client, uid, now);
  return {
    animals: animals.map(toAnimal), processed: processed.map(toAnimal), breeding, industry,
    mill: mill ? { readyAt: iso(mill.ready_at) } : null,
    bakery: bakery ? { readyAt: iso(bakery.ready_at), queuedReadyAt: iso(bakery.queued_ready_at) } : null,
    buildings, paid: Boolean(budget), progression: progress.tracks, seasonal: progress.seasonal,
    orderOutcomes: orders.map(({ outcome }) => outcome), latitude: world?.latitude ?? null, longitude: world?.longitude ?? null,
  };
}

const booleanColumns = new Set([
  'watered', 'fertilized', 'rotated', 'irrigated', 'farmhand_used', 'pests_treated',
  'starter_parcel_owned', 'progression_gates', 'tractor_owned', 'meat_processor_owned',
  'hatchery_owned', 'bakery_storage_upgraded', 'shellfish_farm_owned', 'town_network_open',
]);
const jsonColumns = new Set(['town_zoning', 'town_networks', 'regional_adaptations', 'response', 'grades', 'metrics']);

export async function mysqlFarmQuery<Row>(client: PoolConnection, query: string, values: unknown[]) {
  const bindings: unknown[] = [];
  const sql = query.replace(/\$(\d+)(?:::(?:integer|jsonb))?/g, (_, index: string) => {
    const value = values[Number(index) - 1];
    bindings.push(value && typeof value === 'object' && !(value instanceof Date) ? JSON.stringify(value) : value);
    return '?';
  });
  const [result] = await client.execute<RowDataPacket[]>(sql, bindings);
  const rows = Array.isArray(result) ? result.map((row) => {
    for (const field of Object.keys(row)) {
      if (row[field] != null && booleanColumns.has(field)) row[field] = Boolean(row[field]);
      if (typeof row[field] === 'string' && jsonColumns.has(field)) row[field] = JSON.parse(row[field]);
    }
    return row as unknown as Row;
  }) : [];
  return { rows };
}
