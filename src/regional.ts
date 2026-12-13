const dayMilliseconds = 86_400_000;

const regionalWeather = {
  coastal: { hazard: 'coastal_storm', growthPercent: 115, offset: 0 },
  'river valley': { hazard: 'high_water', growthPercent: 110, offset: 1 },
  arid: { hazard: 'heatwave', growthPercent: 120, offset: 2 },
  'temperate countryside': { hazard: 'cold_snap', growthPercent: 110, offset: 3 },
  'mountain and highland': { hazard: 'frost', growthPercent: 120, offset: 4 },
  tropical: { hazard: 'heavy_rain', growthPercent: 115, offset: 5 },
} as const;

const regionalSpecialties = {
  coastal: { code: 'windbreak', price: 15, crops: ['vegetables', 'fruit'] },
  'river valley': { code: 'drainage', price: 17, crops: ['rice', 'fruit'] },
  arid: { code: 'greenhouse', price: 22, crops: ['vegetables', 'barley'] },
  'temperate countryside': { code: 'row_covers', price: 14, crops: ['wheat', 'barley'] },
  'mountain and highland': { code: 'frost_shelter', price: 18, crops: ['potato', 'fruit'] },
  tropical: { code: 'raised_beds', price: 17, crops: ['rice', 'sugarcane'] },
} as const;
type Biome = keyof typeof regionalSpecialties;

export function regionalAdaptation(biome: string | undefined, ownedCodes: readonly string[], unlocked: boolean) {
  const key = biome?.toLowerCase();
  if (!key || !Object.hasOwn(regionalSpecialties, key)) return undefined;
  const offer = regionalSpecialties[key as Biome];
  return { ...offer, unlocked, owned: ownedCodes.includes(offer.code) };
}

export const coastalActions = ['fish_coast', 'build_shellfish_farm', 'seed_shellfish', 'harvest_shellfish'] as const;
export type CoastalAction = typeof coastalActions[number];
export type CoastalError = 'coast_required' | 'coastal_storm' | 'fishing_limit' | 'shellfish_farm_owned' |
  'shellfish_farm_required' | 'shellfish_in_progress' | 'shellfish_not_ready';

export const fishingIncome = 5;
export const shellfishBuildPrice = 25;
export const shellfishSeedPrice = 3;
export const shellfishIncome = 10;
export const shellfishGrowMilliseconds = 10 * 60_000;

export function regionalForecast(biome: string | undefined, now: Date, protectedCrops = false) {
  const key = biome?.toLowerCase();
  if (!key || !Object.hasOwn(regionalWeather, key)) return undefined;
  const pattern = regionalWeather[key as keyof typeof regionalWeather];
  const day = Math.floor(now.getTime() / dayMilliseconds);
  const severe = (day + pattern.offset) % 7 === 0;
  return {
    condition: severe ? pattern.hazard : 'clear',
    growthPercent: severe && !protectedCrops ? pattern.growthPercent : 100,
    changesAt: new Date((day + 1) * dayMilliseconds).toISOString(),
  };
}

export function coastalState(biome: string | undefined, now: Date, farm: {
  starter_parcel_owned: boolean;
  coast_fished_at: Date | null;
  shellfish_farm_owned: boolean;
  shellfish_ready_at: Date | null;
}) {
  if (biome?.toLowerCase() !== 'coastal') return undefined;
  return {
    unlocked: farm.starter_parcel_owned,
    storm: regionalForecast(biome, now)?.condition === 'coastal_storm',
    fishedToday: farm.coast_fished_at != null &&
      Math.floor(farm.coast_fished_at.getTime() / dayMilliseconds) === Math.floor(now.getTime() / dayMilliseconds),
    fishingIncome,
    shellfishOwned: farm.shellfish_farm_owned ?? false,
    shellfishReadyAt: farm.shellfish_ready_at?.toISOString() ?? null,
    shellfishBuildPrice,
    shellfishSeedPrice,
    shellfishIncome,
  };
}
