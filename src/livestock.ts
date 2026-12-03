import { randomInt } from 'node:crypto';
import type { PoolClient } from 'pg';

export const animalSpecies = ['goat', 'chicken', 'cow', 'sheep', 'duck', 'buffalo'] as const;
export type AnimalSpecies = typeof animalSpecies[number];
type Sex = 'female' | 'male';

export const animalPrices: Record<AnimalSpecies, number> = { goat: 12, chicken: 6, cow: 24, sheep: 16, duck: 10, buffalo: 32 };
export const animalCapacity = 8;
export const treatmentPrice = 3;
export const hatcheryPrice = 18;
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
export const animalProductPrices = { milk: 5, eggs: 3, wool: 6 } as const;
export const animalSaleActions = ['sell_milk', 'sell_eggs', 'sell_wool'] as const;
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
  || CASE WHEN produced_units > 0 THEN jsonb_build_object('producedUnits', produced_units) ELSE '{}'::jsonb END
  || CASE WHEN automated_cycle THEN '{"automatedCycle":true}'::jsonb ELSE '{}'::jsonb END
  || CASE WHEN watered THEN '{"watered":true}'::jsonb ELSE '{}'::jsonb END
  || CASE WHEN production_trait > 0 THEN jsonb_build_object('productionTrait', production_trait) ELSE '{}'::jsonb END`;

export const animalRosterExpression = `COALESCE((
  SELECT jsonb_agg(${animalJson} ORDER BY acquired_at, animal_id)
  FROM farm_animals WHERE player_uid = player.uid
), '[]'::jsonb)`;

export const breedingExpression = `(
  SELECT jsonb_build_object('motherId', mother_id, 'fatherId', father_id, 'readyAt', ${utc('ready_at')}, 'startedAt', ${utc('started_at')})
  FROM farm_breeding WHERE player_uid = player.uid
)`;

export async function createAnimal(client: PoolClient, playerUid: string, species: AnimalSpecies,
  animals: Animal[], parents?: Breeding, now?: Date): Promise<Animal> {
  const sameSpecies = animals.filter((animal) => animal.species === species);
  const females = sameSpecies.filter((animal) => animal.sex === 'female').length;
  const sex = parents ? (randomInt(2) === 0 ? 'female' : 'male')
    : females * 2 <= sameSpecies.length ? 'female' : 'male';
  const matureAt = parents && now ? new Date(now.getTime() + 120_000) : null;
  const parentTraits = parents ? animals.filter((animal) =>
    animal.animalId === parents.motherId || animal.animalId === parents.fatherId) : [];
  const inherited = parentTraits.reduce((total, parent) => total + (parent.productionTrait ?? 0), 0);
  const trait = parents ? Math.max(0, Math.min(4, Math.round(inherited / 2) + randomInt(-1, 2))) : 0;
  const { rows: [{ animal }] } = await client.query<{ animal: Animal }>(
    `INSERT INTO farm_animals (player_uid, species, sex, mother_id, father_id, mature_at, production_trait, born_at, purchase_price)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING ${animalJson} AS animal`,
    [playerUid, species, sex, parents?.motherId ?? null, parents?.fatherId ?? null, matureAt, trait, parents ? now : null, parents ? 0 : animalPrices[species]],
  );
  return animal;
}

export function eligiblePair(animals: Animal[], first: Animal, second: Animal, now: Date): boolean {
  if (first.animalId === second.animalId || first.species !== second.species || first.sex === second.sex ||
      (first.health ?? 80) < breedingHealthMinimum || (second.health ?? 80) < breedingHealthMinimum ||
      (first.matureAt && Date.parse(first.matureAt) > now.getTime()) ||
      (second.matureAt && Date.parse(second.matureAt) > now.getTime())) return false;
  const byId = new Map(animals.map((animal) => [animal.animalId, animal]));
  function family(id: string): Set<string> {
    const members = new Set<string>();
    const pending = [id];
    while (pending.length) {
      const member = pending.pop()!;
      if (members.has(member)) continue;
      members.add(member);
      const animal = byId.get(member);
      if (animal?.motherId) pending.push(animal.motherId);
      if (animal?.fatherId) pending.push(animal.fatherId);
    }
    return members;
  }
  const relatives = family(first.animalId);
  return ![...family(second.animalId)].some((id) => relatives.has(id));
}

export async function setProductionTimer(client: PoolClient, playerUid: string, animalId: string, readyAt: Date | null, amount: number, health: number) {
  await client.query(
    'UPDATE farm_animals SET product_ready_at = $3, watered = false, automated_cycle = false, produced_units = produced_units + $4, health = $5 WHERE player_uid = $1 AND animal_id = $2',
    [playerUid, animalId, readyAt, amount, health],
  );
}

export function animalFeedCost(species: AnimalSpecies) {
  return species === 'cow' || species === 'buffalo' ? 2 : 1;
}

export function incubatesEggs(species: AnimalSpecies) {
  return animalProduction[species].product === 'eggs';
}
