import { randomInt, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';

export const animalSpecies = ['goat', 'chicken', 'cow', 'sheep', 'duck', 'buffalo'] as const;
export type AnimalSpecies = typeof animalSpecies[number];
type Sex = 'female' | 'male';

export const animalPrices: Record<AnimalSpecies, number> = { goat: 12, chicken: 6, cow: 24, sheep: 16, duck: 10, buffalo: 32 };
export const animalCapacity = 8;
export const treatmentPrice = 3;
export const hatcheryPrice = 18;
export const meatProcessorPrice = 20;
export const meatYield = { goat: 2, chicken: 1, cow: 4, sheep: 2, duck: 1, buffalo: 5 } as const;
export const poultryFeedLimit = 6;
export const housing = {
  goat: { name: 'Goat barn', capacity: 4 },
  chicken: { name: 'Chicken coop', capacity: 4 },
  cow: { name: 'Cattle barn', capacity: 3 },
  sheep: { name: 'Sheep barn', capacity: 4 },
  duck: { name: 'Poultry pond', capacity: 4 },
  buffalo: { name: 'Buffalo shelter', capacity: 2 },
} as const;

export function housingOccupancy(animals: Animal[], breeding: Breeding | null, species: AnimalSpecies) {
  return animals.filter((animal) => animal.species === species).length
    + Number(Boolean(breeding && animals.some((animal) => animal.animalId === breeding.motherId && animal.species === species)));
}
export const breedingHealthMinimum = 50;
export const animalProductPrices = { milk: 5, eggs: 3, wool: 6, meat: 7 } as const;
export const animalSaleActions = ['sell_milk', 'sell_eggs', 'sell_wool', 'sell_meat'] as const;
export type AnimalSaleAction = typeof animalSaleActions[number];
export const animalProduction = {
  goat: { product: 'milk', milliseconds: 90_000, baseYield: 1 },
  chicken: { product: 'eggs', milliseconds: 60_000, baseYield: 1 },
  cow: { product: 'milk', milliseconds: 120_000, baseYield: 2 },
  sheep: { product: 'wool', milliseconds: 110_000, baseYield: 1 },
  duck: { product: 'eggs', milliseconds: 75_000, baseYield: 1 },
  buffalo: { product: 'milk', milliseconds: 150_000, baseYield: 2 },
} as const;

export type Animal = {
  animalId: string;
  species: AnimalSpecies;
  sex: Sex;
  acquiredAt: string;
  productReadyAt: string | null;
  motherId: string | null;
  fatherId: string | null;
  matureAt: string | null;
  watered?: true;
  productionTrait?: number;
  producedUnits?: number;
  health?: number;
  bornAt?: string | null;
  purchasePrice?: number | null;
  automatedCycle?: true;
  processedAt?: string;
  traits?: { yield: number; growth: number; resistance: number; temperament: number };
};

export type Breeding = {
  motherId: string;
  fatherId: string;
  readyAt: string;
  startedAt?: string | null;
};

const utc = (column: string) => `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

const animalJson = `jsonb_build_object(
  'animalId', animal_id, 'species', species, 'sex', sex, 'health', health, 'bornAt', ${utc('born_at')}, 'purchasePrice', purchase_price,
  'acquiredAt', ${utc('acquired_at')}, 'productReadyAt', ${utc('product_ready_at')},
  'motherId', mother_id, 'fatherId', father_id, 'matureAt', ${utc('mature_at')})
  || CASE WHEN processed_at IS NOT NULL THEN jsonb_build_object('processedAt', ${utc('processed_at')}) ELSE '{}'::jsonb END
  || CASE WHEN yield_trait + growth_trait + resistance_trait + temperament_trait > 0 THEN
     jsonb_build_object('traits', jsonb_build_object('yield', yield_trait, 'growth', growth_trait,
       'resistance', resistance_trait, 'temperament', temperament_trait)) ELSE '{}'::jsonb END
  || CASE WHEN produced_units > 0 THEN jsonb_build_object('producedUnits', produced_units) ELSE '{}'::jsonb END
  || CASE WHEN automated_cycle THEN '{"automatedCycle":true}'::jsonb ELSE '{}'::jsonb END
  || CASE WHEN watered THEN '{"watered":true}'::jsonb ELSE '{}'::jsonb END
  || CASE WHEN production_trait > 0 THEN jsonb_build_object('productionTrait', production_trait) ELSE '{}'::jsonb END`;

export const animalRosterExpression = `COALESCE((
  SELECT jsonb_agg(${animalJson} ORDER BY acquired_at, animal_id)
  FROM farm_animals WHERE player_uid = player.uid AND processed_at IS NULL
), '[]'::jsonb)`;

export const processedAnimalsExpression = `COALESCE((
  SELECT jsonb_agg(${animalJson} ORDER BY processed_at DESC, animal_id)
  FROM (SELECT * FROM farm_animals WHERE player_uid = player.uid AND processed_at IS NOT NULL
    ORDER BY processed_at DESC, animal_id LIMIT 16) AS recent
), '[]'::jsonb)`;

export const breedingExpression = `(
  SELECT jsonb_build_object('motherId', mother_id, 'fatherId', father_id, 'readyAt', ${utc('ready_at')}, 'startedAt', ${utc('started_at')})
  FROM farm_breeding WHERE player_uid = player.uid
)`;

export async function createAnimal(client: PoolClient | PoolConnection, playerUid: string, species: AnimalSpecies,
  animals: Animal[], parents?: Breeding, now?: Date): Promise<Animal> {
  const sameSpecies = animals.filter((animal) => animal.species === species);
  const females = sameSpecies.filter((animal) => animal.sex === 'female').length;
  const sex = parents ? (randomInt(2) === 0 ? 'female' : 'male')
    : females * 2 <= sameSpecies.length ? 'female' : 'male';
  const parentTraits = parents ? animals.filter((animal) =>
    animal.animalId === parents.motherId || animal.animalId === parents.fatherId) : [];
  const inherited = parentTraits.reduce((total, parent) => total + (parent.productionTrait ?? 0), 0);
  const trait = parents ? Math.max(0, Math.min(4, Math.round(inherited / 2) + randomInt(-1, 2))) : 0;
  const inheritedTrait = (key: keyof NonNullable<Animal['traits']>) => parents
    ? Math.max(0, Math.min(4, Math.round(parentTraits.reduce((sum, parent) => sum + (parent.traits?.[key] ?? 0), 0) / 2)
        + randomInt(-1, 2))) : 0;
  const traits = { yield: inheritedTrait('yield'), growth: inheritedTrait('growth'),
    resistance: inheritedTrait('resistance'), temperament: inheritedTrait('temperament') };
  const matureAt = parents && now ? new Date(now.getTime() + 120_000 - traits.growth * 6_000) : null;
  const values = [playerUid, species, sex, parents?.motherId ?? null, parents?.fatherId ?? null,
    matureAt, trait, parents ? now ?? null : null, parents ? 0 : animalPrices[species],
    traits.yield, traits.growth, traits.resistance, traits.temperament];
  if ('execute' in client) {
    const animalId = randomUUID();
    await client.execute(
      `INSERT INTO farm_animals (animal_id, player_uid, species, sex, mother_id, father_id, mature_at,
       production_trait, born_at, purchase_price, yield_trait, growth_trait, resistance_trait, temperament_trait)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [animalId, ...values]);
    const [[row]] = await client.execute<(RowDataPacket & { acquired_at: Date; health: number })[]>(
      'SELECT acquired_at, health FROM farm_animals WHERE player_uid = ? AND animal_id = ?', [playerUid, animalId]);
    return { animalId, species, sex, health: row.health, acquiredAt: row.acquired_at.toISOString(), productReadyAt: null,
      motherId: parents?.motherId ?? null, fatherId: parents?.fatherId ?? null, matureAt: matureAt?.toISOString() ?? null,
      bornAt: parents ? now?.toISOString() ?? null : null, purchasePrice: parents ? 0 : animalPrices[species],
      ...(trait > 0 ? { productionTrait: trait } : {}),
      ...(Object.values(traits).some(Boolean) ? { traits } : {}) };
  }
  const { rows: [{ animal }] } = await client.query<{ animal: Animal }>(
    `INSERT INTO farm_animals (player_uid, species, sex, mother_id, father_id, mature_at, production_trait, born_at, purchase_price,
       yield_trait, growth_trait, resistance_trait, temperament_trait)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING ${animalJson} AS animal`,
    values,
  );
  return animal;
}

export async function eligiblePair(client: PoolClient | PoolConnection, playerUid: string, first: Animal, second: Animal, now: Date): Promise<boolean> {
  if (first.animalId === second.animalId || first.species !== second.species || first.sex === second.sex ||
      (first.health ?? 80) + (first.traits?.temperament ?? 0) * 2 < breedingHealthMinimum ||
      (second.health ?? 80) + (second.traits?.temperament ?? 0) * 2 < breedingHealthMinimum ||
      (first.matureAt && Date.parse(first.matureAt) > now.getTime()) ||
      (second.matureAt && Date.parse(second.matureAt) > now.getTime())) return false;
  if ('execute' in client) {
    const [related] = await client.execute<RowDataPacket[]>(
      `SELECT 1 FROM farm_animal_ancestors AS first
       JOIN farm_animal_ancestors AS second USING (player_uid, ancestor_id)
       WHERE first.player_uid = ? AND first.animal_id = ? AND second.animal_id = ? LIMIT 1`,
      [playerUid, first.animalId, second.animalId]);
    return related.length === 0;
  }
  const related = await client.query(
    `SELECT 1 FROM farm_animal_ancestors AS first
     JOIN farm_animal_ancestors AS second USING (player_uid, ancestor_id)
     WHERE player_uid = $1 AND first.animal_id = $2 AND second.animal_id = $3 LIMIT 1`,
    [playerUid, first.animalId, second.animalId],
  );
  return related.rowCount === 0;
}

export async function setProductionTimer(client: PoolClient | PoolConnection, playerUid: string, animalId: string, readyAt: Date | null, amount: number, health: number) {
  if ('execute' in client) {
    await client.execute(
      `UPDATE farm_animals SET product_ready_at = ?, watered = FALSE, automated_cycle = FALSE,
         produced_units = produced_units + ?, health = ? WHERE player_uid = ? AND animal_id = ?`,
      [readyAt, amount, health, playerUid, animalId]);
    return;
  }
  await client.query(
    'UPDATE farm_animals SET product_ready_at = $3, watered = false, automated_cycle = false, produced_units = produced_units + $4, health = $5 WHERE player_uid = $1 AND animal_id = $2',
    [playerUid, animalId, readyAt, amount, health],
  );
}

export function animalFeedCost(species: AnimalSpecies) {
  return species === 'cow' || species === 'buffalo' ? 2 : 1;
}

/** Coins for one unit of bought feed, close to what a unit of wheat sells for. */
export const feedPrice = 3;

/** Coins to buy one feeding for [species] instead of using harvested wheat. */
export function boughtFeedPrice(species: AnimalSpecies) {
  return animalFeedCost(species) * feedPrice;
}

export function incubatesEggs(species: AnimalSpecies) {
  return animalProduction[species].product === 'eggs';
}
