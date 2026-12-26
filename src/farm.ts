import { dailyRewardState, type DailyReward } from './daily-reward.js';
import { applyKitchenCommand, kitchenRequest, kitchenState, orderLimits, orderPool, orderSlots, readKitchen, readOrders,
  type FarmGood, type KitchenAction, type KitchenError, type KitchenProduct, type OrderAction } from './farm-kitchen.js';
import { applyLayoutCommand, fieldBlocks, layoutRequest, layoutState, readLayout, scaleHarvest, type FarmLayout, type LayoutAction, type LayoutError, type LayoutItem } from './farm-layout.js';
import { ProductionStock, isMaterial, materialPrices, maximumPurchase, maximumStock, type Material, type SupplyCode } from './production-stock.js';
import { mappedTownSites, townSitePositions, type TownPoint } from './town-geography.js';
import type { Pool as MySqlPool, PoolConnection } from 'mysql2/promise';
import { mysqlFarmQuery, readMySqlFarmContext, readMySqlProgression } from './mysql-farm-state.js';
import { appendMySqlWalletEntry, insertMySqlFarmReceipt, readMySqlEconomyMetrics, saveMySqlFarmResponse } from './mysql-farm-receipt.js';
import { createMySqlRewardPurchase } from './mysql-reward-purchase.js';
import { farmReceipt } from './farm-receipt.js';
import { executeRewardPurchase, quoteRewardPurchase } from './reward-purchase.js';
import { type TownNetworkKey, type TownNetworks } from './town-networks.js';
import { coastalState, regionalAdaptation, regionalForecast, shellfishGrowMilliseconds, type CoastalAction, type CoastalError } from './regional.js';
import { selectTerrainSource, type TerrainSourceConfig } from './terrain-sources.js';
import { progressionExpression, progressionState, progressionUnlock, seasonBounds, seasonalExpression, seasonReward, type SeasonalMetrics, type ProgressionTracks } from './progression.js';
import { cropDemand, economyTotals, localCropPrices, type EconomyMetrics } from './economy.js';
import { applyIndustryAction, consumeFactoryStock, industryExpression, readMySqlIndustry, industryState, type Industry, type IndustryAction, type IndustryError } from './industry.js';
import { loadWorldParcels } from './world-parcels.js';
import type { Pool, PoolClient } from 'pg';
import { animalCapacity, animalFeedCost, boughtFeedPrice, feedPrice, incubatesEggs, housing, housingOccupancy, hatcheryPrice, poultryFeedLimit, meatProcessorPrice, meatYield, processedAnimalsExpression, treatmentPrice, breedingHealthMinimum, animalProductPrices, animalPrices, animalProduction, animalRosterExpression, breedingExpression, createAnimal, eligiblePair, setProductionTimer,
  type Animal, type AnimalSaleAction, type AnimalSpecies, type Breeding } from './livestock.js';

import { bakeryExpression, bakeryState, planBakeryAction, type Bakery, type BakeryAction, type BakeryError } from './bakery.js';
import { millExpression, millState, planMillAction, type Mill, type MillAction, type MillError } from './mill.js';

import { activateTownHousing, cityBudgetPaidExpression, cityBudgetPeriod, constructBuilding, constructionPrice, planTownMoveIns, serviceUpgradePrice, upgradeTownService, setTownStaff, staffLimit, type TownServiceAction, townBuildingsExpression, townState,
  type BuildingKind, type TownBuilding, type TownError, type TownZone, type TownZoning } from './town.js';

import { orderOutcomesExpression, openTownOrder, orderState, planTownOrder, utcOrderDate,
  type TownOrderError, type TownOrderKey, type TownOrderOutcome } from './town-orders.js';

const extraCrops = ['vegetables', 'potato', 'barley', 'soybean', 'cotton', 'sugarcane', 'fruit'] as const;
export const crops = ['wheat', 'corn', 'rice', ...extraCrops] as const;
export type Crop = typeof crops[number];
type Product = 'milk' | 'eggs' | 'flour' | 'bread';
type CropGrade = 'low' | 'standard' | 'high';
type CropGrades = Partial<Record<Crop, CropGrade>>;
export type PlotId = 'starter' | 'expansion';

export type FarmCommand = {
  commandId: string;
  industryCode?: string;
  townSite?: string;
  townZone?: TownZone;
  townRotation?: number;
  expectedRevision: number;
  partnerId?: string;
  /** With feed_animal: pay coins for the feed instead of using harvested wheat. */
  buyFeed?: boolean;
  building?: BuildingKind;
  orderKey?: TownOrderKey;
  orderDate?: string;
} & (
  | { action: TownServiceAction; townBuildingId: string; crop?: never; plotId?: never; species?: never; animalId?: never }
  | { action: IndustryAction; industryCode: string; crop?: never; plotId?: never; species?: never; animalId?: never }
  | { action: 'buy_supply'; supplyCode: SupplyCode; quantity: number; crop?: never; plotId?: never; species?: never; animalId?: never }
  | { action: 'plant'; species?: never; animalId?: never; crop?: Crop; plotId?: PlotId }
  | { action: 'plant_both'; species?: never; animalId?: never; crop: Crop; plotId?: never }
  | { action: 'harvest_both'; species?: never; animalId?: never; crop?: never; plotId?: never }
  | { action: 'queue_crop'; species?: never; animalId?: never; crop: Crop; plotId?: PlotId }
  | { action: 'harvest' | 'clear_withered' | 'water' | 'fertilize' | 'clear_crop_queue' | 'install_irrigation' | 'hire_farmhand' | 'treat_pests'; species?: never; animalId?: never; crop?: never; plotId?: PlotId }
  | { action: 'sell'; species?: never; animalId?: never; crop: Crop; plotId?: never }
  | { action: 'buy_world_parcel'; parcelCode: string; crop?: never; plotId?: never; species?: never; animalId?: never }
  | { action: 'buy_parcel' | 'buy_starter_parcel' | 'buy_tractor' | 'pay_city_services' | 'claim_season' | 'claim_daily_quest' | 'claim_daily_reward' | 'claim_weekly_quest' | 'claim_prestige' | 'buy_regional_adaptation' | CoastalAction; crop?: never; plotId?: never; species?: never; animalId?: never }
  | { action: 'buy_animal'; crop?: never; plotId?: never; species: AnimalSpecies; animalId?: never }
  | { action: 'feed_animal' | 'water_animal' | 'treat_animal' | 'collect_animal' | 'process_animal'; crop?: never; plotId?: never; species?: never; animalId: string }
  | { action: 'start_breeding'; crop?: never; plotId?: never; species?: never; animalId: string; partnerId: string }
  | { action: 'collect_offspring' | 'build_hatchery' | 'queue_poultry_feed' | 'build_meat_processor' | MillAction | AnimalSaleAction | BakeryAction; crop?: never; plotId?: never; species?: never; animalId?: never }
  | { action: 'set_town_network'; townNetworkKey: TownNetworkKey; townNetworkOpen: boolean; crop?: never; plotId?: never; species?: never; animalId?: never }
  | { action: 'zone_town_site'; townSite: string; townZone: TownZone; crop?: never; plotId?: never; species?: never; animalId?: never }
  | { action: 'build_town'; crop?: never; plotId?: never; species?: never; animalId?: never; building: BuildingKind }
  | { action: 'fulfil_town_order' | 'cancel_town_order'; crop?: never; plotId?: never; species?: never; animalId?: never; orderKey: TownOrderKey; orderDate: string }
  | { action: KitchenAction | OrderAction; kitchenRecipe?: KitchenProduct; orderId?: number; crop?: never; plotId?: never; species?: never; animalId?: never }
  | { action: LayoutAction; plotId?: PlotId; fieldCols?: number; fieldRows?: number; farmItem?: LayoutItem; placeX?: number; placeY?: number; crop?: never; species?: never; animalId?: never }
);

type FarmRow = PlotRow & Record<Crop, number> & {
  farm_layout?: unknown;
  farm_kitchen?: unknown;
  farm_orders?: unknown;
  town_zoning: TownZoning | null;
  town_networks: TownNetworks | null;
  regional_adaptations: string[] | null;
  coast_fished_at: Date | null;
  shellfish_farm_owned: boolean;
  shellfish_ready_at: Date | null;
  starter_parcel_owned: boolean;
  progression_gates: boolean;
  prestige: number;
  tractor_owned: boolean;
  revision: number;
  coins: number;
  milk: number;
  eggs: number;
  flour: number;
  bread: number;
  wool: number;
  meat: number;
  hides: number;
  meat_processor_owned: boolean;
  hatchery_owned: boolean;
  poultry_feed: number;
  bakery_storage_upgraded: boolean;
};

type PlotRow = {
  planted_crop: Crop | null;
  queued_crop: Crop | null;
  planted_at: Date | null;
  ready_at: Date | null;
  watered: boolean;
  fertilized: boolean;
  rotated: boolean;
  irrigated: boolean;
  last_crop: Crop | null;
  seed_batch_id: string | null;
  queued_seed_batch_id: string | null;
  reserved_seed_coins: number;
  farmhand_used: boolean;
  soil_nutrients: number;
  pests_treated: boolean;
};

export type FarmState = {
  dailyReward?: DailyReward;
  progression?: ReturnType<typeof progressionState>;
  finance?: ReturnType<typeof economyTotals>;
  productionDetails?: {
    version: 1;
    crops: Record<string, { waterUnits: number }>;
    demand: Record<string, { units: number; sold: number; remaining: number }>;
    hatchery: { incubatorSlots: number; occupiedSlots: number };
    factories: Record<string, { utilities: Record<string, { supplied: number; demand: number }> }>;
    seeds?: Record<string, number>;
    materials?: Record<string, number>;
    reservedSeeds?: Partial<Record<PlotId, Crop>>;
    supplyShop?: {
      seeds: Record<string, { price: number; unlocksAt: number }>;
      materials: typeof materialPrices;
      maxPurchase: number; capacity: number;
    };
    construction?: Record<string, { required: Partial<Record<Material, number>>; coins: number }>;
    valuation: { total: number; wallet: number; inventory: number; assets: number; basis: 'catalogue_replacement_cost' };
  };
  industry?: ReturnType<typeof industryState>;
  revision: number;
  inventory: Record<'wheat' | 'corn' | 'rice' | Product, number> & Partial<Record<typeof extraCrops[number] | 'wool' | 'meat', number>>;
  wallet: { coins: number };
  market: { history?: EconomyMetrics['history']; sellPrices: Record<Crop, number>; nextSalePrices?: Record<Crop, number> };
  cropGrowthMilliseconds: Record<Crop, number>;
  cropBiome?: string;
  regionalWeather?: ReturnType<typeof regionalForecast>;
  regionalAdaptation?: ReturnType<typeof regionalAdaptation>;
  coastal?: ReturnType<typeof coastalState>;
  cropBiomeGrowthPercent?: Partial<Record<Crop, number>>;
  fieldQueueEnabled: true;
  bulkFieldsEnabled: true;
  farmhand: { unlocked: boolean; price: number; maxSeconds: number };
  tractor?: { owned: boolean; unlocked: boolean; price: number; reductionPercent: number };
  soil?: { starter: number; expansion: number | null };
  cropSeedPrices: Record<Crop, number>;
  irrigation: { starter: boolean; expansion: boolean; price: number };
  plot: PlotState;
  /** Field shapes, places of fields, pasture and buildings, fences, and the limits for changing them. */
  layout: ReturnType<typeof layoutState>;
  kitchen?: ReturnType<typeof kitchenState>;
  orders?: ReturnType<typeof readOrders> & { slots: number; deliveredWait: number; discardedWait: number; values: typeof orderLimits.values };
  starterParcel: { owned: boolean; price: number; voucherBalance: number };
  expansion: { owned: boolean; price: number; plot: PlotState };
  livestock: { animals: Animal[]; prices: Record<AnimalSpecies, number>; capacity: number; treatmentPrice?: number; feedPrice?: number; housing?: typeof housing; processor?: { owned: boolean; price: number; yields: typeof meatYield }; processedAnimals?: Animal[]; hatchery?: { owned: boolean; price: number; feed: number; feedLimit: number }; breeding: Breeding | null; productPrices: typeof animalProductPrices };
  mill: ReturnType<typeof millState>;
  bakery: ReturnType<typeof bakeryState>;
  town: ReturnType<typeof townState>;
  townOrders: ReturnType<typeof orderState>;
  serverTime: string;
};

type PlotState = { crop: Crop; plantedAt: string; readyAt: string; witherAt: string; withered?: true; watered?: true; fertilized?: true; expectedYield?: number; queuedCrop?: Crop; rotated?: true; seedBatchId?: string; reservedSeedCoins?: number; farmhandUsed?: true; condition?: ReturnType<typeof fieldCondition> } | null;

type CommandResult =
  | { ok: true; state: FarmState }
  | { ok: false; code: 'supply_unavailable' | 'supply_capacity' | 'invalid_supply' | 'progression_locked' | 'quest_not_ready' | 'quest_already_claimed' | 'daily_reward_claimed' | 'season_not_ready' | 'season_already_claimed' | 'prestige_not_ready' | 'processor_owned' | 'processor_required' | 'animal_processing_busy' | 'hatchery_owned' | 'hatchery_required' | 'poultry_feed_full' | 'animal_housing_full' | 'animal_treatment_unneeded' | 'animal_facility_required' | 'tractor_owned' | 'no_active_pests' | 'farmhand_unavailable' | 'farmhand_used' | 'command_id_reused' | 'stale_revision' | 'plot_occupied' | 'irrigation_already_installed' | 'plot_empty' | 'plot_queue_empty' | 'plot_queue_unchanged' | 'crop_not_ready' | 'crop_withered' | 'crop_not_withered' | 'crop_already_tended' | 'crop_already_mature' | 'insufficient_crop' | 'insufficient_coins' | 'parcel_already_owned' | 'parcel_not_owned' | 'world_parcel_unavailable' | 'world_parcel_disconnected' | 'livestock_capacity' | 'animal_not_owned' | 'animal_not_mature' | 'insufficient_animal_product' | 'animal_already_fed' | 'animal_already_watered' | 'animal_product_ready' | 'animal_not_fed' | 'product_not_ready' | 'breeding_in_progress' | 'breeding_not_started' | 'offspring_not_ready' | 'invalid_breeding_pair' | IndustryError | BakeryError | MillError | TownError | TownOrderError | CoastalError | 'regional_adaptation_unavailable' | 'regional_adaptation_owned' | LayoutError | KitchenError; state: FarmState };

const starterParcelPrice = 5;
const expansionPrice = 7;
const irrigationPrice = 12;
const tractorPrice = 18;
const tractorReductionPercent = 20;
const farmhandPrice = 3;
const farmhandMaxSeconds = 30;

function farmhandState(unlocked: boolean) {
  return { unlocked, price: farmhandPrice, maxSeconds: farmhandMaxSeconds };
}

function starterParcelState(owned: boolean) {
  return { owned, price: starterParcelPrice, voucherBalance: owned ? 0 : starterParcelPrice };
}
const sellPrices: Record<Crop, number> = {
  wheat: 3, corn: 5, rice: 7, vegetables: 2, potato: 4, barley: 6, soybean: 8, cotton: 9, sugarcane: 10, fruit: 11,
};
function cropSalePrice(crop: Crop, grade: CropGrade | undefined): number {
  return sellPrices[crop] + (grade === 'high' ? 1 : grade === 'low' ? -1 : 0);
}

function nextSalePrices(grades: CropGrades): Record<Crop, number> {
  return { ...sellPrices, ...Object.fromEntries(crops.map((crop) => [
    crop, cropSalePrice(crop, grades[crop]),
  ])) };
}
/** How long a ripe crop stays fresh: after this it withers and gives no harvest. */
export const cropFreshMilliseconds = 6 * 60 * 60 * 1000;
export const witherTime = (readyAt: Date) => new Date(readyAt.getTime() + cropFreshMilliseconds);
const withered = (plot: Pick<PlotRow, 'ready_at'> | null | undefined, now: Date) =>
  Boolean(plot?.ready_at && now >= witherTime(plot.ready_at));

const growthMilliseconds: Record<Crop, number> = {
  wheat: 60_000, corn: 90_000, rice: 120_000, vegetables: 45_000, potato: 75_000,
  barley: 105_000, soybean: 135_000, cotton: 150_000, sugarcane: 165_000, fruit: 180_000,
};
const cropSeedPrices: Record<Crop, number> = {
  wheat: 0, corn: 0, rice: 0, vegetables: 1, potato: 1, barley: 2, soybean: 2, cotton: 3, sugarcane: 3, fruit: 4,
};
const cropStockColumns = crops.map((crop) => `COALESCE(farm.${crop}, 0) AS ${crop}`).join(', ');
const sellStockColumns = crops.map((crop) =>
  `${crop} = ${crop} - CASE WHEN $2 = '${crop}' THEN 1 ELSE 0 END`).join(', ');
const harvestStockColumns = crops.map((crop) =>
  `${crop} = ${crop} + CASE WHEN $2 = '${crop}' THEN $9::integer ELSE 0 END`).join(', ');

type SavedFarmState = Omit<FarmState, 'farmhand' | 'cropSeedPrices' | 'irrigation' | 'bulkFieldsEnabled' | 'fieldQueueEnabled' | 'cropGrowthMilliseconds' | 'inventory' | 'starterParcel' | 'plot' | 'wallet' | 'market' | 'expansion' | 'livestock' | 'mill' | 'bakery' | 'town' | 'townOrders'> & {
  farmhand?: FarmState['farmhand'];
  inventory: Partial<FarmState['inventory']> & { wheat: number };
  irrigation?: FarmState['irrigation'];
  cropGrowthMilliseconds?: FarmState['cropGrowthMilliseconds'];
  wallet?: FarmState['wallet'];
  starterParcel?: FarmState['starterParcel'];
  market?: FarmState['market'];
  expansion?: FarmState['expansion'];
  livestock?: Omit<FarmState['livestock'], 'productPrices'> & Pick<Partial<FarmState['livestock']>, 'productPrices'>;
  mill?: FarmState['mill'];
  bakery?: FarmState['bakery'];
  town?: FarmState['town'];
  townOrders?: FarmState['townOrders'];
  plot: { crop?: Crop; plantedAt: string; readyAt: string } | null;
};

function readSavedState(state: SavedFarmState): FarmState {
  return {
    ...state,
    inventory: { corn: 0, rice: 0, milk: 0, eggs: 0, flour: 0, bread: 0, ...state.inventory },
    mill: state.mill ?? millState(null),
    bakery: state.bakery ? { ...state.bakery, queuedReadyAt: state.bakery.queuedReadyAt ?? null } : bakeryState(null, state.mill?.owned === true),
    town: state.town?.geographicServices ? state.town : townState(state.town?.buildings ?? [], new Date(state.serverTime), state.town?.budget?.paid, state.town?.zoning, state.town?.networks?.settings),
    townOrders: state.townOrders ?? orderState(new Date(state.serverTime), state.town ?? { residents: 0 }, []),
    wallet: state.wallet ?? { coins: 0 },
    market: { ...state.market, sellPrices: { ...sellPrices, ...state.market?.sellPrices } },
    fieldQueueEnabled: true,
    bulkFieldsEnabled: true,
    farmhand: state.farmhand ?? farmhandState(state.expansion?.owned === true),
    cropSeedPrices,
    irrigation: state.irrigation ?? { starter: false, expansion: false, price: irrigationPrice },
    cropGrowthMilliseconds: { ...growthMilliseconds, ...state.cropGrowthMilliseconds },
    starterParcel: state.starterParcel ?? starterParcelState(true),
    expansion: state.expansion ?? { owned: false, price: expansionPrice, plot: null },
    livestock: state.livestock ? {
      ...state.livestock,
      productPrices: state.livestock.productPrices ?? animalProductPrices,
      breeding: state.livestock.breeding ?? null,
      animals: state.livestock.animals.map((animal) => ({ ...animal, productReadyAt: animal.productReadyAt ?? null })),
    } : { animals: [], prices: animalPrices, capacity: animalCapacity, breeding: null, productPrices: animalProductPrices },
    plot: state.plot ? { ...state.plot, crop: state.plot.crop ?? 'wheat',
      witherAt: witherTime(new Date(state.plot.readyAt)).toISOString() } : null,
  };
}

function seasonAt(time: Date) {
  const month = time.getUTCMonth();
  if (month < 2 || month === 11) return 'winter';
  if (month < 5) return 'spring';
  if (month < 8) return 'summer';
  return 'autumn';
}

const biomeGrowthPercent: Record<string, Partial<Record<Crop, number>>> = {
  coastal: { vegetables: 90, sugarcane: 110 },
  'temperate countryside': { wheat: 90, barley: 90, sugarcane: 115 },
  'river valley': { rice: 85, fruit: 90 },
  arid: { rice: 120, sugarcane: 120 },
  'mountain and highland': { potato: 90, fruit: 90, sugarcane: 120 },
  tropical: { rice: 90, sugarcane: 85, fruit: 90, barley: 115 },
};

function growthDuration(crop: Crop, now: Date, biome: string | undefined, protection = false, ratoon = false) {
  const winterPenalty = seasonAt(now) === 'winter' && (crop === 'cotton' || crop === 'sugarcane') ? 1.2 : 1;
  const biomePercent = biomeGrowthPercent[biome?.toLowerCase() ?? '']?.[crop] ?? 100;
  return Math.round((ratoon ? 90_000 : growthMilliseconds[crop]) * winterPenalty * biomePercent / 100
    * (regionalForecast(biome, now, protection)?.growthPercent ?? 100) / 100);
}

function fieldCondition(plot: PlotRow, now: Date) {
  const planted = plot.planted_at ?? now;
  const finish = plot.ready_at ?? now;
  const evaluationTime = Math.min(now.getTime(), finish.getTime());
  const season = seasonAt(planted);
  const pestRisk = season === 'summer' && plot.planted_crop !== 'wheat';
  const pestActive = pestRisk && !plot.pests_treated && evaluationTime >= planted.getTime() + 15_000;
  const health = Math.max(0, Math.min(100, plot.soil_nutrients + (plot.watered ? 15 : 0)
    + (plot.fertilized ? 10 : 0) - (pestActive ? 25 : 0)));
  const age = evaluationTime - planted.getTime();
  const stage = plot.ready_at && withered(plot, now) ? 'withered' : now >= finish ? 'mature' : age >= 15_000 ? 'growing' : 'germinating';
  return { season, pestRisk, pestActive, health, stage, nutrients: plot.soil_nutrients,
    quality: health >= 85 ? 'high' : health >= 60 ? 'standard' : 'low' };
}

function newPlot(crop: Crop | null, now: Date, previous: PlotRow, harvested: boolean, commandId: string, tractorOwned: boolean, biome: string | undefined, protection: boolean): PlotRow {
  const lastCrop = harvested ? previous.planted_crop : previous.last_crop;
  const nutrients = harvested ? Math.max(0, Math.min(100, previous.soil_nutrients
    + (previous.fertilized ? 15 : 0) + (previous.rotated ? 10 : 0)
    + (previous.planted_crop === 'soybean' ? 10 : -10))) : previous.soil_nutrients;
  const baseGrowth = crop ? growthDuration(crop, now, biome, protection, crop === 'fruit' && harvested && lastCrop === 'fruit') : 0;
  const growth = tractorOwned ? baseGrowth * (100 - tractorReductionPercent) / 100 : baseGrowth;
  return {
    planted_at: crop ? now : null,
    ready_at: crop ? new Date(now.getTime() + growth) : null,
    planted_crop: crop, queued_crop: null, watered: Boolean(crop && previous.irrigated), fertilized: false,
    seed_batch_id: crop ? (harvested
      ? previous.queued_crop ? previous.queued_seed_batch_id : previous.seed_batch_id : commandId) : null,
    queued_seed_batch_id: null, reserved_seed_coins: 0, farmhand_used: false,
    soil_nutrients: nutrients, pests_treated: false,
    irrigated: previous.irrigated, last_crop: lastCrop, rotated: Boolean(crop && lastCrop && lastCrop !== crop),
  };
}

function nextCropAfterHarvest(plot: PlotRow) {
  return plot.queued_crop ?? (plot.planted_crop === 'fruit' ? 'fruit' : null);
}

/** What a harvest yields: the standard 10 x 10 amount scaled by the field's blocks. */
function harvestAmount(plot: PlotRow | undefined, now: Date, blocks = 100) {
  if (!plot?.watered || !plot.fertilized) return scaleHarvest(1, blocks);
  const penalty = fieldCondition(plot, now).health < 60 ? 1 : 0;
  return scaleHarvest((plot.rotated ? 3 : 2) - penalty, blocks);
}

function plotState(plot: PlotRow | undefined, now: Date, blocks = 100): PlotState {
  if (!plot?.planted_at || !plot.ready_at || !plot.planted_crop) return null;
  return { condition: fieldCondition(plot, now), crop: plot.planted_crop, plantedAt: plot.planted_at.toISOString(), readyAt: plot.ready_at.toISOString(),
    witherAt: witherTime(plot.ready_at).toISOString(), ...(withered(plot, now) ? { withered: true as const } : {}),
    ...(plot.watered ? { watered: true } : {}), ...(plot.fertilized ? { fertilized: true } : {}),
    ...(plot.queued_crop ? { queuedCrop: plot.queued_crop } : {}),
    ...(plot.seed_batch_id ? { seedBatchId: plot.seed_batch_id } : {}),
    ...(plot.reserved_seed_coins ? { reservedSeedCoins: plot.reserved_seed_coins } : {}),
    ...(plot.farmhand_used ? { farmhandUsed: true } : {}),
    ...(plot.rotated ? { rotated: true } : {}),
    ...(plot.watered && plot.fertilized ? { expectedYield: harvestAmount(plot, now, blocks) } : {}),
  };
}

function snapshot(farm: FarmRow, now: Date, animals: Animal[], breeding: Breeding | null, mill: Mill | null, bakery: Bakery | null, buildings: TownBuilding[], orderOutcomes: TownOrderOutcome[], expansion?: PlotRow, grades: CropGrades = {}, processedAnimals: Animal[] = [], industry?: Industry, paid = false, biome?: string, townPositions?: ReadonlyMap<string, TownPoint>): FarmState {
  const layout = readLayout(farm.farm_layout);
  const networkSettings = farm.town_networks ?? {};
  const townStateAtRead = townState(buildings, now, paid, farm.town_zoning ?? {}, networkSettings, townPositions);
  const town = townPositions && townStateAtRead.waitingHousingCapacity ? {
    ...townStateAtRead,
    coverageBlockers: planTownMoveIns(buildings, now, paid, networkSettings, townStateAtRead, townPositions).coverageBlockers,
  } : townStateAtRead;
  const adaptation = regionalAdaptation(biome, farm.regional_adaptations ?? [], Boolean(expansion) && farm.starter_parcel_owned);
  const regionalWeather = regionalForecast(biome, now, adaptation?.owned);
  const coastal = coastalState(biome, now, farm);
  return {
    revision: farm.revision,
    ...(industry ? { industry: industryState(industry, Boolean(expansion), farm) } : {}),
    inventory: {
      wheat: farm.wheat, corn: farm.corn, rice: farm.rice, milk: farm.milk, eggs: farm.eggs, flour: farm.flour, bread: farm.bread,
      ...(farm.wool > 0 ? { wool: farm.wool } : {}),
      ...(farm.meat > 0 ? { meat: farm.meat } : {}),
      ...Object.fromEntries(extraCrops.filter((crop) => farm[crop] > 0).map((crop) => [crop, farm[crop]])),
    },
    wallet: { coins: farm.coins },
    market: { sellPrices, nextSalePrices: nextSalePrices(grades) },
    fieldQueueEnabled: true,
    bulkFieldsEnabled: true,
    tractor: { owned: farm.tractor_owned, unlocked: Boolean(expansion), price: tractorPrice, reductionPercent: tractorReductionPercent },
    soil: { starter: farm.soil_nutrients ?? 75, expansion: expansion?.soil_nutrients ?? null },
    farmhand: farmhandState(Boolean(expansion)),
    cropSeedPrices,
    irrigation: { starter: farm.irrigated ?? false, expansion: expansion?.irrigated ?? false, price: irrigationPrice },
    cropGrowthMilliseconds: Object.fromEntries(crops.map((crop) => [crop, growthDuration(crop, now, biome, adaptation?.owned)])) as Record<Crop, number>,
    ...(regionalWeather ? { regionalWeather } : {}),
    ...(adaptation ? { regionalAdaptation: adaptation } : {}),
    ...(coastal ? { coastal } : {}),
    ...(biome ? { cropBiome: biome, cropBiomeGrowthPercent: biomeGrowthPercent[biome.toLowerCase()] ?? {} } : {}),
    plot: plotState(farm, now, fieldBlocks(layout, 'starter')),
    layout: layoutState(layout),
    livestock: { animals, prices: animalPrices, capacity: animalCapacity, treatmentPrice, feedPrice, housing, processedAnimals,
      processor: { owned: farm.meat_processor_owned, price: meatProcessorPrice, yields: meatYield },
      hatchery: { owned: farm.hatchery_owned, price: hatcheryPrice, feed: farm.poultry_feed, feedLimit: poultryFeedLimit }, breeding, productPrices: animalProductPrices },
    starterParcel: starterParcelState(farm.starter_parcel_owned),
    expansion: { owned: expansion !== undefined, price: expansionPrice, plot: plotState(expansion, now, fieldBlocks(layout, 'expansion')) },
    mill: millState(mill),
    bakery: bakeryState(bakery, mill !== null, farm.bakery_storage_upgraded),
    town,
    townOrders: orderState(now, town, orderOutcomes),
    serverTime: now.toISOString(),
  };
}

/** Adds the kitchen and the order board, which depend on the player's level and animals. */
function attachKitchen(state: FarmState, farm: FarmRow, playerUid: string) {
  const level = state.progression?.level ?? 1;
  state.kitchen = kitchenState(readKitchen(farm.farm_kitchen));
  state.orders = {
    ...readOrders(farm.farm_orders, playerUid, level, orderPool(state.livestock.animals.map((animal) => animal.species))),
    slots: orderSlots(level), deliveredWait: orderLimits.deliveredWait, discardedWait: orderLimits.discardedWait,
    values: orderLimits.values,
  };
}

function applyEconomy(state: FarmState, farm: FarmRow, metrics: EconomyMetrics, now: Date, stock?: ProductionStock) {
  const quotes = localCropPrices(sellPrices, state.market.nextSalePrices ?? sellPrices, metrics, state.town, farm, now, state.regionalAdaptation?.crops);
  state.market.nextSalePrices = quotes;
  state.market.history = metrics.history;
  const localValue = crops.reduce((total, crop) => total + farm[crop] * quotes[crop], 0);
  const animalGoodsValue = farm.milk * animalProductPrices.milk + farm.eggs * animalProductPrices.eggs
    + farm.wool * animalProductPrices.wool + farm.meat * animalProductPrices.meat;
  const industry = state.industry;
  const factoryValue = industry ? Object.entries(industry.stock).reduce((total, [code, amount]) =>
    total + amount * (industry.prices[code as keyof typeof industry.prices] ?? 0), 0) : 0;
  const supplyValue = stock ?
    crops.reduce((total, crop) => total + stock.count(crop) * cropSeedPrices[crop], 0) +
    (Object.entries(materialPrices) as [Material, number][])
      .reduce((total, [code, price]) => total + stock.count(code) * price, 0) : 0;
  const inventory = localValue + animalGoodsValue + factoryValue + supplyValue +
    farm.flour * state.mill.flourPrice + farm.bread * state.bakery.breadPrice;
  state.finance = economyTotals(metrics, inventory, state.townOrders.offers);
  const buildingsValue = state.town.buildings.reduce(
    (total, building) => total + state.town.catalog[building.kind].price, 0);
  const industryValue = industry ?
    industry.owned.reduce((total, code) => total + industry.factories[code].price, 0) +
    industry.services.reduce((total, code) => total + industry.serviceOffers[code].price, 0) : 0;
  const assets = buildingsValue + industryValue +
    state.livestock.animals.reduce((total, animal) => total + animalPrices[animal.species], 0) +
    Number(state.starterParcel.owned) * state.starterParcel.price +
    Number(state.expansion.owned) * state.expansion.price +
    Number(state.mill.owned) * state.mill.price + Number(state.bakery.owned) * state.bakery.price +
    Number(farm.tractor_owned) * tractorPrice + Number(farm.hatchery_owned) * hatcheryPrice +
    Number(farm.meat_processor_owned) * meatProcessorPrice +
    (Number(state.irrigation.starter) + Number(state.irrigation.expansion)) * irrigationPrice;
  const mother = state.livestock.animals.find((animal) => animal.animalId === state.livestock.breeding?.motherId);
  const hasUtilities = industry?.services.includes('utilities') ?? false;
  state.productionDetails = {
    version: 1,
    ...(stock ? {
      ...stock.details(),
      supplyShop: {
        seeds: Object.fromEntries(crops.map((crop) => [crop, {
          price: cropSeedPrices[crop], unlocksAt: farm.progression_gates ? progressionUnlock('plant', { crop }) : 0,
        }])),
        materials: materialPrices, maxPurchase: maximumPurchase, capacity: maximumStock,
      },
      construction: Object.fromEntries(Object.entries(state.town.catalog)
        .map(([kind, entry]) => [kind, stock.constructionQuote(entry.zone, entry.price)])),
    } : {}),
    // Water is counted in care actions, not as a physical volume.
    crops: Object.fromEntries(crops.map((crop) => [crop, { waterUnits: 1 }])),
    demand: Object.fromEntries(crops.map((crop) => {
      const units = cropDemand(crop, state.town, state.regionalAdaptation?.crops);
      const sold = metrics.sold[crop] ?? 0;
      return [crop, { units, sold, remaining: Math.max(0, units - sold) }];
    })),
    hatchery: {
      incubatorSlots: Number(farm.hatchery_owned),
      occupiedSlots: Number(Boolean(farm.hatchery_owned && mother && incubatesEggs(mother.species))),
    },
    factories: Object.fromEntries((industry?.owned ?? []).map((code) => {
      const demand = Number(industry?.factories[code].requires.some((requirement) => requirement === 'utilities'));
      const service = { demand, supplied: hasUtilities ? demand : 0 };
      return [code, { utilities: { water: service, power: service } }];
    })),
    valuation: { total: state.wallet.coins + inventory + assets, wallet: state.wallet.coins,
      inventory, assets, basis: 'catalogue_replacement_cost' },
  };
  return state;
}

type FarmConnection = PoolClient | PoolConnection;

/** The UTC days the player claimed the daily reward on, newest first; enough for any streak worth showing. */
async function dailyRewardClaims(client: FarmConnection, playerUid: string): Promise<string[]> {
  const mysql = 'execute' in client;
  const { rows } = await farmQuery<{ day: string }>(client,
    `SELECT ${mysql ? "DATE_FORMAT(quest_period, '%Y-%m-%d')" : "to_char(quest_period, 'YYYY-MM-DD')"} AS day
     FROM starter_farm_commands WHERE player_uid = $1 AND action = 'claim_daily_reward'
     ORDER BY quest_period DESC LIMIT 400`, [playerUid]);
  return rows.map((row) => row.day);
}

async function farmQuery<Row extends object = Record<string, unknown>>(
  client: FarmConnection, sql: string, values: unknown[] = [],
) {
  if (!('execute' in client)) return client.query<Row>(sql, values);
  if (sql.endsWith(' RETURNING *')) {
    const table = /^(?:UPDATE|INSERT INTO) (starter_farms|farm_expansion_plots)\b/.exec(sql)?.[1];
    if (!table) throw new Error('Unsupported returning farm update.');
    await mysqlFarmQuery(client, sql.slice(0, -' RETURNING *'.length), values);
    return mysqlFarmQuery<Row>(client, `SELECT * FROM ${table} WHERE player_uid = $1`, values);
  }
  return mysqlFarmQuery<Row>(client, sql, values);
}

export class FarmStore {
  constructor(private readonly pool: Pool | MySqlPool, private readonly terrainRoot?: string, private readonly terrainSources?: TerrainSourceConfig) {}

  private biome(latitude: number | null, longitude: number | null) {
    if (!this.terrainSources || latitude === null || longitude === null) return undefined;
    return selectTerrainSource(this.terrainSources, latitude, longitude)?.geography?.biome;
  }

  private async townPositions(client: FarmConnection, uid: string, needed: boolean) {
    if (!needed || !this.terrainRoot || !('execute' in client)) return undefined;
    const land = await loadWorldParcels(client, this.terrainRoot, uid);
    return land ? townSitePositions(land.parcels) : undefined;
  }

  async load(playerUid: string): Promise<FarmState> {
    if ('getConnection' in this.pool) {
      const client = await this.pool.getConnection();
      try {
        await client.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');
        const now = new Date();
        const { rows: [stored] } = await farmQuery<FarmRow>(client, 'SELECT * FROM starter_farms WHERE player_uid = $1', [playerUid]);
        const farm = stored ?? this.emptyFarm();
        const { rows: [expansion] } = await farmQuery<PlotRow>(client, 'SELECT * FROM farm_expansion_plots WHERE player_uid = $1', [playerUid]);
        const context = await readMySqlFarmContext(client, playerUid, now);
        const grades = await this.cropGrades(client, playerUid, farm);
        const economy = await this.economyMetrics(client, playerUid, now);
        const stock = await ProductionStock.load(client, playerUid);
        const state = applyEconomy(snapshot(farm, now, context.animals, context.breeding, context.mill, context.bakery,
          context.buildings, context.orderOutcomes, expansion, grades, context.processed, context.industry,
          context.paid, this.biome(context.latitude, context.longitude),
          await this.townPositions(client, playerUid, context.buildings.some((building) => Boolean(building.site)))), farm, economy, now, stock);
        state.progression = progressionState(context.progression, context.seasonal, now, farm.progression_gates, farm.prestige);
        attachKitchen(state, farm, playerUid);
        state.dailyReward = dailyRewardState(await dailyRewardClaims(client, playerUid), now);
        await client.commit();
        return state;
      } catch (error) {
        await client.rollback();
        throw error;
      } finally {
        client.release();
      }
    }
    const { rows: [farm] } = await this.pool.query<FarmRow & { grades: CropGrades; economy: EconomyMetrics; progression: ProgressionTracks; seasonal: SeasonalMetrics; latitude: number | null; longitude: number | null; server_time: Date; expansion_owned: boolean; expansion_crop: Crop | null;
      expansion_queued_crop: Crop | null; expansion_seed_batch_id: string | null; expansion_queued_seed_batch_id: string | null; expansion_reserved_seed_coins: number; expansion_farmhand_used: boolean; expansion_soil_nutrients: number; expansion_pests_treated: boolean; expansion_last_crop: Crop | null; expansion_irrigated: boolean; expansion_rotated: boolean; expansion_watered: boolean; expansion_fertilized: boolean; expansion_planted_at: Date | null; expansion_ready_at: Date | null; animals: Animal[]; industry: Industry; processed: Animal[]; breeding: Breeding | null; mill: Mill | null; bakery: Bakery | null; buildings: TownBuilding[]; paid: boolean; orderOutcomes: TownOrderOutcome[] }>(
      `SELECT COALESCE(farm.revision, 0) AS revision, ${cropStockColumns}, farm.town_zoning, farm.town_networks, farm.regional_adaptations, farm.farm_layout, farm.farm_kitchen, farm.farm_orders, farm.coast_fished_at, farm.shellfish_farm_owned, farm.shellfish_ready_at,
              COALESCE(farm.progression_gates, true) AS progression_gates, COALESCE(farm.prestige, 0) AS prestige,
              COALESCE(farm.starter_parcel_owned, false) AS starter_parcel_owned,
              COALESCE(farm.milk, 0) AS milk, COALESCE(farm.eggs, 0) AS eggs,
              COALESCE(farm.flour, 0) AS flour, COALESCE(farm.bread, 0) AS bread, COALESCE(farm.wool, 0) AS wool, COALESCE(farm.meat, 0) AS meat, COALESCE(farm.hides, 0) AS hides,
              COALESCE(farm.meat_processor_owned, false) AS meat_processor_owned,
              COALESCE(farm.hatchery_owned, false) AS hatchery_owned, COALESCE(farm.poultry_feed, 0) AS poultry_feed,
              COALESCE(farm.tractor_owned, false) AS tractor_owned, COALESCE(farm.bakery_storage_upgraded, false) AS bakery_storage_upgraded, COALESCE(farm.coins, 0) AS coins, farm.planted_at, farm.ready_at, farm.planted_crop, farm.queued_crop, farm.watered, farm.fertilized, farm.rotated, farm.irrigated, farm.last_crop, farm.seed_batch_id, farm.queued_seed_batch_id, farm.reserved_seed_coins, farm.farmhand_used, farm.soil_nutrients, farm.pests_treated,
              statement_timestamp() AS server_time, world.latitude, world.longitude,
              ${seasonalExpression("date_trunc('quarter', statement_timestamp() AT TIME ZONE 'UTC')::date",
                "(date_trunc('quarter', statement_timestamp() AT TIME ZONE 'UTC') + interval '3 months')::date")} AS seasonal,
              ${progressionExpression} AS progression, farm_economy_metrics(player.uid, statement_timestamp()) AS economy, farm_next_crop_grades(player.uid, to_jsonb(farm)) AS grades,
              expansion.player_uid IS NOT NULL AS expansion_owned, expansion.planted_crop AS expansion_crop, expansion.queued_crop AS expansion_queued_crop,
              expansion.planted_at AS expansion_planted_at, expansion.ready_at AS expansion_ready_at, expansion.watered AS expansion_watered,
              expansion.fertilized AS expansion_fertilized, expansion.rotated AS expansion_rotated,
              expansion.irrigated AS expansion_irrigated, expansion.last_crop AS expansion_last_crop, expansion.seed_batch_id AS expansion_seed_batch_id,
              expansion.queued_seed_batch_id AS expansion_queued_seed_batch_id, expansion.reserved_seed_coins AS expansion_reserved_seed_coins, expansion.farmhand_used AS expansion_farmhand_used, expansion.soil_nutrients AS expansion_soil_nutrients, expansion.pests_treated AS expansion_pests_treated,
              ${animalRosterExpression} AS animals, ${industryExpression} AS industry, ${processedAnimalsExpression} AS processed, ${breedingExpression} AS breeding, ${millExpression} AS mill, ${bakeryExpression} AS bakery, ${townBuildingsExpression} AS buildings,
              ${cityBudgetPaidExpression("date_trunc('week', statement_timestamp() AT TIME ZONE 'UTC')::date")} AS paid,
              ${orderOutcomesExpression('statement_timestamp')} AS "orderOutcomes"
       FROM (VALUES ($1::text)) AS player(uid)
       LEFT JOIN starter_farms AS farm ON farm.player_uid = player.uid
       LEFT JOIN farm_expansion_plots AS expansion ON expansion.player_uid = player.uid
       LEFT JOIN world_requests AS world ON world.player_uid = player.uid AND world.status = 'ready'`,
      [playerUid],
    );
    const expansion = farm.expansion_owned ? {
      planted_crop: farm.expansion_crop, queued_crop: farm.expansion_queued_crop, planted_at: farm.expansion_planted_at, ready_at: farm.expansion_ready_at,
      watered: farm.expansion_watered, fertilized: farm.expansion_fertilized, rotated: farm.expansion_rotated,
      irrigated: farm.expansion_irrigated, last_crop: farm.expansion_last_crop, seed_batch_id: farm.expansion_seed_batch_id,
      queued_seed_batch_id: farm.expansion_queued_seed_batch_id, reserved_seed_coins: farm.expansion_reserved_seed_coins, farmhand_used: farm.expansion_farmhand_used,
      soil_nutrients: farm.expansion_soil_nutrients, pests_treated: farm.expansion_pests_treated,
    } : undefined;
    const state = applyEconomy(snapshot(farm, farm.server_time, farm.animals, farm.breeding, farm.mill, farm.bakery,
      farm.buildings, farm.orderOutcomes, expansion, farm.grades, farm.processed, farm.industry, farm.paid, this.biome(farm.latitude, farm.longitude)), farm, farm.economy, farm.server_time);
    state.progression = progressionState(farm.progression, farm.seasonal, farm.server_time, farm.progression_gates, farm.prestige);
    attachKitchen(state, farm, playerUid);
    const client = await this.pool.connect();
    try {
      state.dailyReward = dailyRewardState(await dailyRewardClaims(client, playerUid), farm.server_time);
    } finally {
      client.release();
    }
    return state;
  }

  private emptyFarm(): FarmRow {
    const stock = Object.fromEntries(crops.map((crop) => [crop, 0])) as Record<Crop, number>;
    return {
      ...stock, town_zoning: null, town_networks: null, regional_adaptations: null,
      coast_fished_at: null, shellfish_farm_owned: false, shellfish_ready_at: null, starter_parcel_owned: false,
      progression_gates: true, prestige: 0, tractor_owned: false, revision: 0, coins: 0, milk: 0, eggs: 0,
      flour: 0, bread: 0, wool: 0, meat: 0, hides: 0, meat_processor_owned: false, hatchery_owned: false,
      poultry_feed: 0, bakery_storage_upgraded: false, planted_crop: null, queued_crop: null, planted_at: null,
      ready_at: null, watered: false, fertilized: false, rotated: false, irrigated: false, last_crop: null,
      seed_batch_id: null, queued_seed_batch_id: null, reserved_seed_coins: 0, farmhand_used: false,
      soil_nutrients: 75, pests_treated: false, farm_layout: null, farm_kitchen: null, farm_orders: null,
    };
  }

  async execute(playerUid: string, command: FarmCommand): Promise<CommandResult> {
    if ('getConnection' in this.pool) {
      const client = await this.pool.getConnection();
      try {
        await client.beginTransaction();
        const result = await this.executeLocked(client, playerUid, command);
        await client.commit();
        return result;
      } catch (error) {
        await client.rollback();
        throw error;
      } finally {
        client.release();
      }
    }
    const client = await this.pool.connect();
    let discardConnection = false;
    try {
      await client.query('BEGIN');
      const result = await this.executeLocked(client, playerUid, command);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        discardConnection = true;
      }
      throw error;
    } finally {
      client.release(discardConnection);
    }
  }

  // Probe the exact command under the farm lock and roll back all changes, including its receipt.
  async quoteRewardPurchase(client: FarmConnection, uid: string, command: FarmCommand) {
    return quoteRewardPurchase((candidate, funding) =>
      this.executeRewardPurchase(client, uid, candidate, funding, true), command);
  }

  async executeRewardPurchase(client: FarmConnection, uid: string, command: FarmCommand, funding: number, preview = false): Promise<CommandResult> {
    if ('execute' in client) {
      return createMySqlRewardPurchase((connection, playerUid, candidate, sponsored) =>
        this.executeLocked(connection, playerUid, candidate, sponsored))
        .executeRewardPurchase(client, uid, command, funding, preview);
    }
    return executeRewardPurchase({
      savepoint: () => client.query('SAVEPOINT reward_purchase'),
      fund: (playerUid, coins) => client.query(
        'UPDATE starter_farms SET coins = coins + $2 WHERE player_uid = $1', [playerUid, coins]),
      rollback: () => client.query('ROLLBACK TO SAVEPOINT reward_purchase'),
      release: () => client.query('RELEASE SAVEPOINT reward_purchase'),
    }, (sponsored) => this.executeLocked(client, uid, command, sponsored), uid, funding, preview);
  }

  private async executeLocked(client: FarmConnection, playerUid: string, command: FarmCommand, sponsored = false): Promise<CommandResult> {
    const seedBatchId = command.commandId.toLowerCase();
    const mysql = 'execute' in client;
    if (mysql) {
      await client.execute(
        `INSERT INTO starter_farms (player_uid, starter_parcel_owned, progression_gates) VALUES (?, FALSE, TRUE)
         ON DUPLICATE KEY UPDATE player_uid = ?`, [playerUid, playerUid]);
    } else await farmQuery(client, 'INSERT INTO starter_farms (player_uid, starter_parcel_owned, progression_gates) VALUES ($1, false, true) ON CONFLICT DO NOTHING', [playerUid]);
    const { rows: [farm] } = await farmQuery<FarmRow>(client,
      'SELECT * FROM starter_farms WHERE player_uid = $1 FOR UPDATE',
      [playerUid],
    );
    const { rows: [{ server_time: now }] } = await farmQuery<{ server_time: Date }>(client,
      mysql ? 'SELECT UTC_TIMESTAMP(6) AS server_time' : 'SELECT clock_timestamp() AS server_time',
    );
    await farmQuery(client, mysql ? 'CALL expire_farm_factory_stock($1, $2)' : 'SELECT expire_farm_factory_stock($1, $2)', [playerUid, now]);
    const { rows: [expansion] } = await farmQuery<PlotRow>(client,
      'SELECT planted_crop, queued_crop, planted_at, ready_at, watered, fertilized, rotated, irrigated, last_crop, seed_batch_id, queued_seed_batch_id, reserved_seed_coins, farmhand_used, soil_nutrients, pests_treated FROM farm_expansion_plots WHERE player_uid = $1',
      [playerUid],
    );
    const season = seasonBounds(now);
    const { animals, industry, processed, breeding, mill, bakery, buildings, paid, progression, seasonal, orderOutcomes, latitude, longitude } = mysql ? await readMySqlFarmContext(client, playerUid, now) : (
      await farmQuery<{ animals: Animal[]; industry: Industry; processed: Animal[]; breeding: Breeding | null; mill: Mill | null; bakery: Bakery | null; buildings: TownBuilding[]; paid: boolean; progression: ProgressionTracks; seasonal: SeasonalMetrics; latitude: number | null; longitude: number | null; orderOutcomes: TownOrderOutcome[] }>(client,
      `SELECT ${animalRosterExpression} AS animals, ${industryExpression} AS industry, ${processedAnimalsExpression} AS processed, ${breedingExpression} AS breeding, ${millExpression} AS mill, ${bakeryExpression} AS bakery, ${townBuildingsExpression} AS buildings, ${cityBudgetPaidExpression('$3::date')} AS paid, ${progressionExpression} AS progression, ${seasonalExpression('$4::date', '$5::date', '$6::timestamptz')} AS seasonal, ${orderOutcomesExpression('parameter')} AS "orderOutcomes", world.latitude, world.longitude FROM (VALUES ($1::text)) AS player(uid)
       LEFT JOIN world_requests AS world ON world.player_uid = player.uid AND world.status = 'ready'`, [playerUid, utcOrderDate(now), cityBudgetPeriod(now), season.start, season.end, now],
    )
    ).rows[0];
    const biome = this.biome(latitude, longitude);
    const grades = await this.cropGrades(client, playerUid, farm);
    const economy = await this.economyMetrics(client, playerUid, now);
    const stock = mysql ? await ProductionStock.load(client, playerUid) : undefined;
    const townPositions = await this.townPositions(client, playerUid,
      buildings.some((building) => Boolean(building.site)) || command.action === 'build_town' && Boolean(command.townSite));
    const state = applyEconomy(snapshot(farm, now, animals, breeding, mill, bakery, buildings, orderOutcomes,
      expansion, grades, processed, industry, paid, biome, townPositions), farm, economy, now, stock);
    const progressAtStart = progressionState(progression, seasonal, now, farm.progression_gates, farm.prestige);
    state.progression = progressAtStart;
    attachKitchen(state, farm, playerUid);
    const rewardClaims = await dailyRewardClaims(client, playerUid);
    state.dailyReward = dailyRewardState(rewardClaims, now);
    const { rows: [previous] } = await farmQuery<{
      action: FarmCommand['action'];
      expected_revision: number;
      crop: Crop | null;
      plot_id: PlotId | null;
      animal_species: AnimalSpecies | null;
      animal_id: string | null;
      partner_id: string | null;
      building_kind: BuildingKind | null;
      town_order_key: TownOrderKey | null;
      town_order_date: string | null;
      parcel_code: string | null;
      industry_code: string | null;
      town_site: string | null;
      town_zone: TownZone | null;
      town_network_key: TownNetworkKey | null;
      town_network_open: boolean | null;
      town_rotation: number;
      town_building_id: string | null;
      layout_request: string | null;
      response: SavedFarmState;
    }>(client,
      `SELECT action, expected_revision, crop, plot_id, animal_species, animal_id, partner_id, building_kind,
         town_order_key, ${mysql ? "DATE_FORMAT(town_order_date, '%Y-%m-%d')" : "to_char(town_order_date, 'YYYY-MM-DD')"} AS town_order_date, parcel_code, industry_code, town_site, town_zone, town_rotation, town_network_key, town_network_open, town_building_id, ${mysql ? 'layout_request' : 'NULL AS layout_request'}, response
       FROM starter_farm_commands WHERE player_uid = $1 AND command_id = $2`,
      [playerUid, command.commandId],
    );

    const townBuildingId = 'townBuildingId' in command ? command.townBuildingId.toLowerCase() : null;
    const networkKey = command.action === 'set_town_network' ? command.townNetworkKey : null;
    const networkOpen = command.action === 'set_town_network' ? command.townNetworkOpen : null;
    const commandCrop = command.action === 'plant' ? command.crop ?? 'wheat' : command.crop ?? null;
    const isCareCommand = command.action === 'water' || command.action === 'fertilize' || command.action === 'treat_pests';
    const isQueueCommand = command.action === 'queue_crop' || command.action === 'clear_crop_queue';
    const isPlotCommand = command.action === 'plant' || command.action === 'harvest' || command.action === 'clear_withered' || isCareCommand || isQueueCommand || command.action === 'install_irrigation' || command.action === 'hire_farmhand';
    const plotId = isPlotCommand ? command.plotId ?? 'starter' : null;
    const animalId = command.animalId?.toLowerCase() ?? null;
    const partnerId = command.partnerId?.toLowerCase() ?? null;
    const parcelCode = command.action === 'buy_world_parcel' ? command.parcelCode : null;
    const isLayoutCommand = command.action === 'shape_field' || command.action === 'place_farm_item' || command.action === 'build_fence';
    const isKitchenCommand = ['buy_kitchen', 'cook', 'collect_kitchen', 'deliver_order', 'discard_order'].includes(command.action);
    // Layout, kitchen and order commands keep what they asked for with the receipt.
    const layoutRequestText = isLayoutCommand ? layoutRequest(command as Parameters<typeof layoutRequest>[0])
      : isKitchenCommand ? kitchenRequest(command as Parameters<typeof kitchenRequest>[0]) : null;
    if (previous) {
      const previousCrop = previous.crop ?? (previous.action === 'plant' ? 'wheat' : null);
      const previousPlot = previous.plot_id ?? (['plant', 'harvest', 'clear_withered', 'water', 'fertilize', 'queue_crop', 'clear_crop_queue', 'install_irrigation', 'hire_farmhand', 'treat_pests'].includes(previous.action) ? 'starter' : null);
      if (previous.action !== command.action || previous.expected_revision !== command.expectedRevision ||
          previousCrop !== commandCrop || previousPlot !== plotId || previous.animal_species !== (command.species ?? null) ||
          previous.animal_id !== animalId || previous.partner_id !== partnerId ||
          previous.building_kind !== (command.building ?? null) || previous.town_order_key !== (command.orderKey ?? null) ||
          previous.town_order_date !== (command.orderDate ?? null) || previous.parcel_code !== parcelCode || previous.industry_code !== (command.industryCode ?? null) || previous.town_site !== (command.townSite ?? null) || previous.town_building_id !== townBuildingId ||
          previous.town_zone !== (command.townZone ?? null) || previous.town_rotation !== (command.townRotation ?? 0) ||
          previous.town_network_key !== networkKey || previous.town_network_open !== networkOpen ||
          previous.layout_request !== layoutRequestText) {
        return { ok: false, code: 'command_id_reused', state };
      }
      if (command.action === 'buy_supply') {
        const { rows: [purchase] } = await farmQuery<{ supply_code: string; quantity: number }>(
          client, 'SELECT supply_code, quantity FROM farm_supply_purchase_details WHERE player_uid = $1 AND command_id = $2',
          [playerUid, command.commandId]);
        if (purchase?.supply_code !== command.supplyCode || purchase.quantity !== command.quantity) {
          return { ok: false, code: 'command_id_reused', state };
        }
      }
      return { ok: true, state: readSavedState(previous.response) };
    }
    if (farm.revision !== command.expectedRevision) return { ok: false, code: 'stale_revision', state };
    if (farm.progression_gates && progressAtStart.level < progressionUnlock(command.action, { ...command, crop: commandCrop }))
      return { ok: false, code: 'progression_locked', state };
    if (command.action === 'buy_starter_parcel' && farm.starter_parcel_owned)
      return { ok: false, code: 'parcel_already_owned', state };
    if (!farm.starter_parcel_owned && (isPlotCommand || command.action === 'buy_parcel'))
      return { ok: false, code: 'parcel_not_owned', state };
    const plot = plotId === 'expansion' ? expansion : farm;
    if (isPlotCommand && !plot) return { ok: false, code: 'parcel_not_owned', state };
    if (command.action === 'plant' && plot?.ready_at) return { ok: false, code: 'plot_occupied', state };
    if (command.action === 'harvest') {
      if (!plot?.ready_at) return { ok: false, code: 'plot_empty', state };
      if (now < plot.ready_at) return { ok: false, code: 'crop_not_ready', state };
      if (withered(plot, now)) return { ok: false, code: 'crop_withered', state };
    }
    if (command.action === 'clear_withered') {
      if (!plot?.ready_at) return { ok: false, code: 'plot_empty', state };
      if (!withered(plot, now)) return { ok: false, code: 'crop_not_withered', state };
    }
    if (isQueueCommand) {
      if (!plot?.planted_crop) return { ok: false, code: 'plot_empty', state };
      if (command.action === 'clear_crop_queue' && !plot.queued_crop)
        return { ok: false, code: 'plot_queue_empty', state };
      if (command.action === 'queue_crop' && plot.queued_crop === command.crop)
        return { ok: false, code: 'plot_queue_unchanged', state };
    }
    if (isCareCommand) {
      if (!plot?.ready_at) return { ok: false, code: 'plot_empty', state };
      if (now >= plot.ready_at) return { ok: false, code: 'crop_already_mature', state };
      if (command.action === 'treat_pests' && !fieldCondition(plot, now).pestActive)
        return { ok: false, code: 'no_active_pests', state };
      if ((command.action === 'water' && plot.watered) || (command.action === 'fertilize' && plot.fertilized))
        return { ok: false, code: 'crop_already_tended', state };
    }
    if (command.action === 'sell' && farm[command.crop] < 1) {
      return { ok: false, code: 'insufficient_crop', state };
    }
    if (command.action === 'buy_parcel') {
      if (expansion) return { ok: false, code: 'parcel_already_owned', state };
      if (farm.coins < expansionPrice) return { ok: false, code: 'insufficient_coins', state };
    }

    if (command.action === 'buy_animal') {
      if (!expansion && command.species !== 'goat' && command.species !== 'chicken')
        return { ok: false, code: 'animal_facility_required', state };
      if (animals.length + (breeding ? 1 : 0) >= animalCapacity) return { ok: false, code: 'livestock_capacity', state };
      if (housingOccupancy(animals, breeding, command.species) >= housing[command.species].capacity)
        return { ok: false, code: 'animal_housing_full', state };
      if (farm.coins < animalPrices[command.species]) return { ok: false, code: 'insufficient_coins', state };
    }

    const animal = animals.find((entry) => entry.animalId === animalId);
    if (command.action === 'feed_animal') {
      if (!animal) return { ok: false, code: 'animal_not_owned', state };
      if (animal.productReadyAt) return { ok: false, code: 'animal_already_fed', state };
      if (animal.matureAt && now.getTime() < Date.parse(animal.matureAt)) {
        return { ok: false, code: 'animal_not_mature', state };
      }
      if (command.buyFeed) {
        if (farm.coins < boughtFeedPrice(animal.species)) return { ok: false, code: 'insufficient_coins', state };
      } else if (farm.wheat < animalFeedCost(animal.species)) return { ok: false, code: 'insufficient_crop', state };
    }
    if (command.action === 'water_animal') {
      if (!animal) return { ok: false, code: 'animal_not_owned', state };
      if (!animal.productReadyAt) return { ok: false, code: 'animal_not_fed', state };
      if (animal.watered) return { ok: false, code: 'animal_already_watered', state };
      if (now.getTime() >= Date.parse(animal.productReadyAt)) return { ok: false, code: 'animal_product_ready', state };
    }
    if (command.action === 'collect_animal') {
      if (!animal) return { ok: false, code: 'animal_not_owned', state };
      if (!animal.productReadyAt) return { ok: false, code: 'animal_not_fed', state };
      if (now.getTime() < Date.parse(animal.productReadyAt)) {
        return { ok: false, code: 'product_not_ready', state };
      }
    }

    const partner = animals.find((entry) => entry.animalId === partnerId);
    if (command.action === 'start_breeding') {
      if (breeding) return { ok: false, code: 'breeding_in_progress', state };
      if (animals.length >= animalCapacity) return { ok: false, code: 'livestock_capacity', state };
      if (!animal || !partner) return { ok: false, code: 'animal_not_owned', state };
      if (housingOccupancy(animals, null, animal.species) >= housing[animal.species].capacity)
        return { ok: false, code: 'animal_housing_full', state };
      if (animal.species === 'duck' && !farm.hatchery_owned) return { ok: false, code: 'hatchery_required', state };
      if (!(await eligiblePair(client, playerUid, animal, partner, now))) return { ok: false, code: 'invalid_breeding_pair', state };
      if (incubatesEggs(animal.species) && farm.eggs < 1) return { ok: false, code: 'insufficient_animal_product', state };
    }
    if (command.action === 'collect_offspring') {
      if (!breeding) return { ok: false, code: 'breeding_not_started', state };
      if (now.getTime() < Date.parse(breeding.readyAt)) return { ok: false, code: 'offspring_not_ready', state };
    }

    const layout = readLayout(farm.farm_layout);
    let coinDelta = 0;
    let reason: string | null = null;
    let updatedExpansion: PlotRow | undefined = expansion;
    let updated: FarmRow;
    let updatedIndustry = industry;
    let updatedAnimals = animals;
    let updatedProcessed = processed;
    let updatedBreeding = breeding;
    let updatedMill = mill;
    let updatedBakery = bakery;
    let updatedBuildings = buildings;
    let updatedPaid = paid;
    let budgetPeriod: string | null = null;
    let questPeriod: string | null = null;
    let claimedSeason: string | null = null;
    let updatedOrderOutcomes = orderOutcomes;
    switch (command.action) {
      case 'buy_supply': {
        if (!stock) return { ok: false, code: 'supply_unavailable', state };
        const { supplyCode, quantity } = command;
        const material = isMaterial(supplyCode);
        if ((!material && !Object.hasOwn(cropSeedPrices, supplyCode)) ||
            !Number.isInteger(quantity) || quantity < 1 || quantity > maximumPurchase) {
          return { ok: false, code: 'invalid_supply', state };
        }
        if (!material && farm.progression_gates &&
            progressAtStart.level < progressionUnlock('plant', { crop: supplyCode })) {
          return { ok: false, code: 'progression_locked', state };
        }
        if (!stock.canBuy(supplyCode, quantity)) return { ok: false, code: 'supply_capacity', state };
        coinDelta = -quantity * (material ? materialPrices[supplyCode] : cropSeedPrices[supplyCode]);
        if (farm.coins + coinDelta < 0) return { ok: false, code: 'insufficient_coins', state };
        stock.add(supplyCode, quantity);
        if (coinDelta < 0) reason = material ? 'construction_material_purchase' : 'seed_purchase';
        updated = await this.adjustWallet(client, playerUid, coinDelta);
        break;
      }
      case 'build_factory_service':
      case 'upgrade_factory':
      case 'service_factory':
      case 'build_factory':
      case 'queue_factory_batch':
      case 'pause_factory':
      case 'resume_factory':
      case 'boost_factory':
      case 'cancel_factory_batch':
      case 'collect_factory_batch':
      case 'sell_factory_product': {
        const result = await applyIndustryAction(client, playerUid, command.action, command.industryCode,
          industry, Boolean(expansion), farm, now);
        if (typeof result === 'string') return { ok: false, code: result, state };
        coinDelta = result.delta;
        reason = result.reason ?? null;
        updated = await this.adjustWallet(client, playerUid, coinDelta);
        const row = mysql ? { industry: await readMySqlIndustry(client, playerUid, now) } : (await farmQuery<{ industry: Industry }>(client, `SELECT ${industryExpression} AS industry FROM (VALUES ($1::text)) AS player(uid)`, [playerUid])).rows[0];
        updatedIndustry = row.industry;
        break;
      }
      case 'buy_regional_adaptation': {
        const adaptation = state.regionalAdaptation;
        if (!adaptation?.unlocked) return { ok: false, code: 'regional_adaptation_unavailable', state };
        if (adaptation.owned) return { ok: false, code: 'regional_adaptation_owned', state };
        if (farm.coins < adaptation.price) return { ok: false, code: 'insufficient_coins', state };
        coinDelta = -adaptation.price;
        reason = 'regional_investment';
        const { rows: [purchased] } = await farmQuery<FarmRow>(client,
          `UPDATE starter_farms SET coins = coins + $2, revision = revision + 1,
            regional_adaptations = array_append(regional_adaptations, $3)
           WHERE player_uid = $1 RETURNING *`,
          [playerUid, coinDelta, adaptation.code],
        );
        updated = purchased;
        break;
      }
      case 'fish_coast':
      case 'build_shellfish_farm':
      case 'seed_shellfish':
      case 'harvest_shellfish': {
        const coastal = state.coastal;
        if (!coastal?.unlocked) return { ok: false, code: 'coast_required', state };
        const fishing = command.action === 'fish_coast';
        const building = command.action === 'build_shellfish_farm';
        const seeding = command.action === 'seed_shellfish';
        const harvesting = command.action === 'harvest_shellfish';
        if ((fishing || seeding) && coastal.storm) return { ok: false, code: 'coastal_storm', state };
        if (fishing && coastal.fishedToday) return { ok: false, code: 'fishing_limit', state };
        if (building && coastal.shellfishOwned) return { ok: false, code: 'shellfish_farm_owned', state };
        if ((seeding || harvesting) && !coastal.shellfishOwned) return { ok: false, code: 'shellfish_farm_required', state };
        if (seeding && farm.shellfish_ready_at) return { ok: false, code: 'shellfish_in_progress', state };
        if (harvesting && (!farm.shellfish_ready_at || now < farm.shellfish_ready_at))
          return { ok: false, code: 'shellfish_not_ready', state };
        coinDelta = fishing ? coastal.fishingIncome : building ? -coastal.shellfishBuildPrice
          : seeding ? -coastal.shellfishSeedPrice : coastal.shellfishIncome;
        if (farm.coins + coinDelta < 0) return { ok: false, code: 'insufficient_coins', state };
        reason = coinDelta > 0 ? 'coastal_sale' : 'coastal_investment';
        const readyAt = harvesting ? null : seeding ? new Date(now.getTime() + shellfishGrowMilliseconds) : farm.shellfish_ready_at;
        const { rows: [coastalFarm] } = await farmQuery<FarmRow>(client,
          `UPDATE starter_farms SET coins = coins + $2, revision = revision + 1, coast_fished_at = $3,
             shellfish_farm_owned = $4, shellfish_ready_at = $5 WHERE player_uid = $1 RETURNING *`,
          [playerUid, coinDelta, fishing ? now : farm.coast_fished_at, coastal.shellfishOwned || building, readyAt],
        );
        updated = coastalFarm;
        break;
      }
      case 'sell':
        coinDelta = state.market.nextSalePrices?.[command.crop] ?? sellPrices[command.crop];
        reason = 'crop_sale';
        updated = await this.sellCrop(client, playerUid, command.crop, coinDelta);
        break;
      case 'buy_starter_parcel': {
        const { rows: [claimed] } = await farmQuery<FarmRow>(client,
          'UPDATE starter_farms SET starter_parcel_owned = true, revision = revision + 1 WHERE player_uid = $1 RETURNING *',
          [playerUid],
        );
        updated = claimed;
        break;
      }
      case 'buy_world_parcel': {
        const land = expansion && this.terrainRoot
          ? await loadWorldParcels(client, this.terrainRoot, playerUid, true) : null;
        const parcel = land?.parcels.find((entry) => entry.code === command.parcelCode);
        if (!land || !parcel?.eligible) return { ok: false, code: 'world_parcel_unavailable', state };
        if (parcel.owned) return { ok: false, code: 'parcel_already_owned', state };
        if (!parcel.available) return { ok: false, code: 'world_parcel_disconnected', state };
        if (farm.coins < parcel.price) return { ok: false, code: 'insufficient_coins', state };
        await farmQuery(client, 'INSERT INTO farm_world_parcels (world_id, parcel_code) VALUES ($1, $2)',
          [land.worldId, parcel.code]);
        coinDelta = -parcel.price;
        reason = 'parcel_purchase';
        updated = await this.adjustWallet(client, playerUid, coinDelta);
        break;
      }
      case 'buy_parcel': {
        coinDelta = -expansionPrice;
        reason = 'parcel_purchase';
        const { rows: [bought] } = await farmQuery<PlotRow>(client,
          'INSERT INTO farm_expansion_plots (player_uid) VALUES ($1) RETURNING *', [playerUid],
        );
        updatedExpansion = bought;
        updated = await this.adjustWallet(client, playerUid, coinDelta);
        break;
      }
      case 'buy_animal':
        coinDelta = -animalPrices[command.species];
        reason = 'animal_purchase';
        updatedAnimals = [...animals, await createAnimal(client, playerUid, command.species, animals)];
        updated = await this.adjustWallet(client, playerUid, coinDelta);
        break;
      case 'build_meat_processor': {
        if (!expansion) return { ok: false, code: 'animal_facility_required', state };
        if (farm.meat_processor_owned) return { ok: false, code: 'processor_owned', state };
        if (farm.coins < meatProcessorPrice) return { ok: false, code: 'insufficient_coins', state };
        coinDelta = -meatProcessorPrice;
        reason = 'meat_processor_purchase';
        const { rows: [built] } = await farmQuery<FarmRow>(client,
          'UPDATE starter_farms SET meat_processor_owned = true, coins = coins + $2, revision = revision + 1 WHERE player_uid = $1 RETURNING *',
          [playerUid, coinDelta],
        );
        updated = built;
        break;
      }
      case 'process_animal': {
        if (!farm.meat_processor_owned) return { ok: false, code: 'processor_required', state };
        if (!animal) return { ok: false, code: 'animal_not_owned', state };
        if (animal.matureAt && Date.parse(animal.matureAt) > now.getTime())
          return { ok: false, code: 'animal_not_mature', state };
        if (animal.productReadyAt || breeding?.motherId === animal.animalId || breeding?.fatherId === animal.animalId)
          return { ok: false, code: 'animal_processing_busy', state };
        await farmQuery(client, 'UPDATE farm_animals SET processed_at = $3 WHERE player_uid = $1 AND animal_id = $2',
          [playerUid, animal.animalId, now]);
        updatedAnimals = animals.filter((entry) => entry.animalId !== animal.animalId);
        updatedProcessed = [{ ...animal, processedAt: now.toISOString() }, ...processed].slice(0, 16);
        const { rows: [converted] } = await farmQuery<FarmRow>(client,
          'UPDATE starter_farms SET meat = meat + $2, hides = hides + $3, revision = revision + 1 WHERE player_uid = $1 RETURNING *',
          [playerUid, meatYield[animal.species], incubatesEggs(animal.species) ? 0 : 1],
        );
        updated = converted;
        break;
      }
      case 'build_hatchery': {
        if (!expansion) return { ok: false, code: 'animal_facility_required', state };
        if (farm.hatchery_owned) return { ok: false, code: 'hatchery_owned', state };
        if (farm.coins < hatcheryPrice) return { ok: false, code: 'insufficient_coins', state };
        coinDelta = -hatcheryPrice;
        reason = 'hatchery_purchase';
        const { rows: [built] } = await farmQuery<FarmRow>(client,
          'UPDATE starter_farms SET hatchery_owned = true, coins = coins + $2, revision = revision + 1 WHERE player_uid = $1 RETURNING *',
          [playerUid, coinDelta],
        );
        updated = built;
        break;
      }
      case 'queue_poultry_feed': {
        if (!farm.hatchery_owned) return { ok: false, code: 'hatchery_required', state };
        if (farm.poultry_feed > poultryFeedLimit - 2) return { ok: false, code: 'poultry_feed_full', state };
        const manufactured = industry.stock.animal_feed ?? 0;
        const fromMill = manufactured >= 2;
        if (!fromMill && (farm.corn < 1 || farm.barley < 1 || farm.soybean < 1))
          return { ok: false, code: 'insufficient_crop', state };
        if (fromMill) {
          await farmQuery(client, `UPDATE farm_factory_stock SET quantity = quantity - 2
            WHERE player_uid = $1 AND product_code = 'animal_feed'`, [playerUid]);
          const stock = { ...industry.stock };
          if (manufactured === 2) delete stock.animal_feed;
          else stock.animal_feed = manufactured - 2;
          updatedIndustry = { ...industry, stock };
        }
        const { rows: [mixed] } = await farmQuery<FarmRow>(client,
          `UPDATE starter_farms SET corn = corn - $2, barley = barley - $2, soybean = soybean - $2,
             poultry_feed = poultry_feed + 2, revision = revision + 1 WHERE player_uid = $1 RETURNING *`,
          [playerUid, fromMill ? 0 : 1],
        );
        updated = mixed;
        break;
      }
      case 'start_breeding': {
        if (!animal || !partner) throw new Error('Breeding pair was not validated.');
        const [mother, father] = animal.sex === 'female' ? [animal, partner] : [partner, animal];
        const duration = farm.hatchery_owned && incubatesEggs(mother.species) ? 120_000 : 180_000;
        const readyAt = new Date(now.getTime() + duration).toISOString();
        updatedBreeding = { motherId: mother.animalId, fatherId: father.animalId, readyAt, startedAt: now.toISOString() };
        await farmQuery(client,
          'INSERT INTO farm_breeding (player_uid, mother_id, father_id, ready_at, started_at) VALUES ($1, $2, $3, $4, $5)',
          [playerUid, mother.animalId, father.animalId, new Date(readyAt), now],
        );
        const { rows: [started] } = await farmQuery<FarmRow>(client,
          'UPDATE starter_farms SET revision = revision + 1, eggs = eggs - $2 WHERE player_uid = $1 RETURNING *',
          [playerUid, incubatesEggs(mother.species) ? 1 : 0],
        );
        updated = started;
        break;
      }
      case 'collect_offspring': {
        const mother = animals.find((entry) => entry.animalId === breeding?.motherId);
        if (!breeding || !mother) throw new Error('Breeding state has no mother.');
        updatedAnimals = [...animals, await createAnimal(client, playerUid, mother.species, animals, breeding, now)];
        await farmQuery(client, 'DELETE FROM farm_breeding WHERE player_uid = $1', [playerUid]);
        updatedBreeding = null;
        updated = await this.adjustWallet(client, playerUid, 0);
        break;
      }
      case 'treat_animal': {
        if (!animal) return { ok: false, code: 'animal_not_owned', state };
        if ((animal.health ?? 80) >= 80) return { ok: false, code: 'animal_treatment_unneeded', state };
        if (farm.coins < treatmentPrice) return { ok: false, code: 'insufficient_coins', state };
        await farmQuery(client, 'UPDATE farm_animals SET health = 80 WHERE player_uid = $1 AND animal_id = $2',
          [playerUid, animal.animalId]);
        updatedAnimals = animals.map((entry) => entry.animalId === animal.animalId ? { ...entry, health: 80 } : entry);
        coinDelta = -treatmentPrice;
        reason = 'animal_treatment';
        updated = await this.adjustWallet(client, playerUid, coinDelta);
        break;
      }
      case 'water_animal': {
        if (!animal) throw new Error('Animal ownership must be validated before watering.');
        await farmQuery(client, 'UPDATE farm_animals SET watered = true WHERE player_uid = $1 AND animal_id = $2',
          [playerUid, animal.animalId]);
        updatedAnimals = animals.map((entry) => entry.animalId === animal.animalId ? { ...entry, watered: true } : entry);
        updated = await this.adjustWallet(client, playerUid, 0);
        break;
      }
      case 'feed_animal':
      case 'collect_animal': {
        if (!animal) throw new Error('Animal ownership must be validated before production.');
        const feeding = command.action === 'feed_animal';
        const production = animalProduction[animal.species];
        const duration = production.milliseconds * (40 - (animal.productionTrait ?? 0)) / 40;
        const readyAt = feeding ? new Date(now.getTime() + duration) : null;
        const beforeHealth = animal.health ?? 80;
        const healthyExtra = Number(animal.watered === true && beforeHealth >= breedingHealthMinimum);
        const amount = feeding ? 0 : production.baseYield + healthyExtra + Number((animal.traits?.yield ?? 0) >= 3);
        const health = feeding ? beforeHealth : Math.max(0, Math.min(100, beforeHealth + (animal.watered ? 5 : -10 + (animal.traits?.resistance ?? 0))));
        await setProductionTimer(client, playerUid, animal.animalId, readyAt, amount, health);
        const completed = { ...animal, health, productReadyAt: readyAt?.toISOString() ?? null };
        if (amount > 0) completed.producedUnits = (animal.producedUnits ?? 0) + amount;
        delete completed.watered;
        delete completed.automatedCycle;
        updatedAnimals = animals.map((entry) => entry.animalId === animal.animalId ? completed : entry);
        const bought = feeding && command.buyFeed === true;
        if (bought) {
          coinDelta = -boughtFeedPrice(animal.species);
          reason = 'animal_feed_purchase';
        }
        const { rows: [inventoryUpdated] } = await farmQuery<FarmRow>(client,
          `UPDATE starter_farms SET revision = revision + 1, wheat = wheat - $2, coins = coins + $6,
             milk = milk + $3, eggs = eggs + $4, wool = wool + $5 WHERE player_uid = $1 RETURNING *`,
          [playerUid, feeding && !bought ? animalFeedCost(animal.species) : 0, production.product === 'milk' ? amount : 0,
            production.product === 'eggs' ? amount : 0, production.product === 'wool' ? amount : 0, coinDelta],
        );
        updated = inventoryUpdated;
        break;
      }
      case 'sell_milk':
      case 'sell_eggs':
      case 'sell_wool':
      case 'sell_meat': {
        const product = command.action === 'sell_milk' ? 'milk' : command.action === 'sell_eggs' ? 'eggs' : command.action === 'sell_wool' ? 'wool' : 'meat';
        if (farm[product] < 1) return { ok: false, code: 'insufficient_animal_product', state };
        coinDelta = animalProductPrices[product];
        reason = 'livestock_sale';
        const { rows: [sold] } = await farmQuery<FarmRow>(client,
          `UPDATE starter_farms SET revision = revision + 1, coins = coins + $2,
             milk = milk - $3, eggs = eggs - $4, wool = wool - $5, meat = meat - $6 WHERE player_uid = $1 RETURNING *`,
          [playerUid, coinDelta, product === 'milk' ? 1 : 0, product === 'eggs' ? 1 : 0, product === 'wool' ? 1 : 0, product === 'meat' ? 1 : 0],
        );
        updated = sold;
        break;
      }
      case 'cancel_town_order': {
        const offer = openTownOrder(command.orderKey, command.orderDate, now, state.town, orderOutcomes);
        if (typeof offer === 'string') return { ok: false, code: offer, state };
        updated = await this.adjustWallet(client, playerUid, 0);
        updatedOrderOutcomes = [...orderOutcomes, `cancelled:${command.orderKey}`];
        break;
      }
      case 'fulfil_town_order': {
        const offer = planTownOrder(command.orderKey, command.orderDate, now, state.town, orderOutcomes, state.inventory, industry.stock);
        if (typeof offer === 'string') return { ok: false, code: offer, state };
        coinDelta = offer.reward;
        reason = 'town_order';
        if (offer.source === 'factory') {
          await consumeFactoryStock(client, playerUid, offer.item, offer.quantity);
          const row = mysql ? { industry: await readMySqlIndustry(client, playerUid, now) } : (await farmQuery<{ industry: Industry }>(client, `SELECT ${industryExpression} AS industry FROM (VALUES ($1::text)) AS player(uid)`, [playerUid])).rows[0];
          updatedIndustry = row.industry;
          updated = await this.adjustWallet(client, playerUid, coinDelta);
        } else {
          const { rows: [fulfilledFarm] } = await farmQuery<FarmRow>(client,
            `UPDATE starter_farms SET revision = revision + 1, coins = coins + $2,
               wheat = wheat - $3, flour = flour - $4, milk = milk - $5, bread = bread - $6
               WHERE player_uid = $1 RETURNING *`,
            [playerUid, offer.reward, offer.item === 'wheat' ? offer.quantity : 0,
              offer.item === 'flour' ? offer.quantity : 0, offer.item === 'milk' ? offer.quantity : 0,
              offer.item === 'bread' ? offer.quantity : 0],
          );
          updated = fulfilledFarm;
        }
        updatedOrderOutcomes = [...orderOutcomes, command.orderKey];
        break;
      }
      case 'claim_daily_quest':
      case 'claim_weekly_quest': {
        const quest = command.action === 'claim_daily_quest' ? progressAtStart.daily : progressAtStart.weekly;
        if (quest.claimed) return { ok: false, code: 'quest_already_claimed', state };
        if (!quest.canClaim) return { ok: false, code: 'quest_not_ready', state };
        questPeriod = quest.start;
        coinDelta = quest.reward;
        reason = 'quest_reward';
        updated = await this.adjustWallet(client, playerUid, coinDelta);
        break;
      }
      case 'claim_daily_reward': {
        const reward = state.dailyReward!;
        if (reward.claimedToday) return { ok: false, code: 'daily_reward_claimed', state };
        questPeriod = reward.today;
        coinDelta = reward.coins;
        reason = 'login_reward';
        updated = await this.adjustWallet(client, playerUid, coinDelta);
        break;
      }
      case 'claim_season': {
        if (progressAtStart.season.claimed) return { ok: false, code: 'season_already_claimed', state };
        if (!progressAtStart.season.canClaim) return { ok: false, code: 'season_not_ready', state };
        claimedSeason = season.start;
        coinDelta = seasonReward;
        reason = 'season_reward';
        updated = await this.adjustWallet(client, playerUid, coinDelta);
        break;
      }
      case 'claim_prestige': {
        if (!progressAtStart.canPrestige) return { ok: false, code: 'prestige_not_ready', state };
        const { rows: [promoted] } = await farmQuery<FarmRow>(client,
          'UPDATE starter_farms SET prestige = prestige + 1, revision = revision + 1 WHERE player_uid = $1 RETURNING *',
          [playerUid],
        );
        updated = promoted;
        break;
      }
      case 'pay_city_services': {
        if (paid) return { ok: false, code: 'city_budget_already_paid', state };
        const budget = state.town.budget;
        if (budget.due === 0) return { ok: false, code: 'city_budget_empty', state };
        if (farm.coins < budget.due) return { ok: false, code: 'insufficient_coins', state };
        coinDelta = -budget.due;
        reason = 'city_operations';
        budgetPeriod = budget.period;
        updatedPaid = true;
        updated = await this.adjustWallet(client, playerUid, coinDelta);
        updatedBuildings = await activateTownHousing(client, playerUid, buildings, now, updatedPaid, farm.town_networks ?? {}, townPositions);
        break;
      }
      case 'assign_town_staff':
      case 'release_town_staff': {
        const building = buildings.find((entry) => entry.buildingId === townBuildingId);
        if (!building || !staffLimit(building)) return { ok: false, code: 'town_service_not_found', state };
        const assigning = command.action === 'assign_town_staff';
        const count = building.assignedStaff ?? 0;
        if (assigning && count >= staffLimit(building)) return { ok: false, code: 'town_staff_full', state };
        if (assigning && state.town.availableStaff === 0) return { ok: false, code: 'town_staff_unavailable', state };
        if (!assigning && count === 0) return { ok: false, code: 'town_staff_empty', state };
        const assignedStaff = count + (assigning ? 1 : -1);
        await setTownStaff(client, playerUid, building.buildingId, assignedStaff);
        updatedBuildings = await activateTownHousing(client, playerUid,
          buildings.map((entry) => entry === building ? { ...entry, assignedStaff } : entry), now, paid, farm.town_networks ?? {}, townPositions);
        updated = await this.adjustWallet(client, playerUid, 0);
        break;
      }
      case 'upgrade_town_service': {
        const building = buildings.find((entry) => entry.buildingId === townBuildingId);
        if (!building) return { ok: false, code: 'town_service_not_found', state };
        if (building.tier === 2) return { ok: false, code: 'town_service_max_tier', state };
        const price = serviceUpgradePrice(building);
        if (!price) return { ok: false, code: 'town_service_not_found', state };
        if (farm.coins < price) return { ok: false, code: 'insufficient_coins', state };
        await upgradeTownService(client, playerUid, building.buildingId);
        updatedBuildings = await activateTownHousing(client, playerUid,
          buildings.map((entry) => entry === building ? { ...entry, tier: 2 } : entry), now, paid, farm.town_networks ?? {}, townPositions);
        coinDelta = -price;
        reason = 'town_construction';
        updated = await this.adjustWallet(client, playerUid, coinDelta);
        break;
      }
      case 'set_town_network': {
        if (!expansion) return { ok: false, code: 'town_requires_expansion', state };
        const settings = { ...farm.town_networks, [command.townNetworkKey]: command.townNetworkOpen };
        const { rows: [networkFarm] } = await farmQuery<FarmRow>(client,
          'UPDATE starter_farms SET town_networks = $2, revision = revision + 1 WHERE player_uid = $1 RETURNING *',
          [playerUid, settings],
        );
        updated = networkFarm;
        updatedBuildings = await activateTownHousing(client, playerUid, buildings, now, paid, settings, townPositions);
        break;
      }
      case 'zone_town_site': {
        if (!expansion) return { ok: false, code: 'town_requires_expansion', state };
        const site = state.town.sites.find((entry) => entry.site === command.townSite);
        if (!site || site.bridgeOnly) return { ok: false, code: 'town_site_invalid', state };
        if (site.occupiedBy) return { ok: false, code: 'town_site_occupied', state };
        if (!site.connected) return { ok: false, code: 'town_site_disconnected', state };
        const zoning = { ...farm.town_zoning };
        if (command.townZone === 'default' || command.townZone === site.baseZone) delete zoning[site.site];
        else zoning[site.site] = command.townZone;
        const { rows: [rezoned] } = await farmQuery<FarmRow>(client,
          'UPDATE starter_farms SET town_zoning = $2, revision = revision + 1 WHERE player_uid = $1 RETURNING *',
          [playerUid, zoning],
        );
        updated = rezoned;
        break;
      }
      case 'build_town': {
        const price = constructionPrice(command.building, state.town, expansion !== undefined, command.townSite);
        if (typeof price === 'string') return { ok: false, code: price, state };
        if (mysql && this.terrainRoot && command.townSite) {
          const land = await loadWorldParcels(client, this.terrainRoot, playerUid, true);
          const sites = land ? mappedTownSites(land.parcels) : [];
          const mapped = sites.find(({ site }) => site === command.townSite);
          if (sites.length && !mapped?.buildable) {
            return { ok: false, code: 'town_site_invalid', state };
          }
        }
        const quote = stock?.constructionQuote(state.town.catalog[command.building].zone, price);
        const coins = quote?.coins ?? price;
        if (farm.coins < coins) return { ok: false, code: 'insufficient_coins', state };
        if (quote) stock?.useConstructionMaterials(quote.required);
        const building = await constructBuilding(client, playerUid, command.building, now, command.townSite, command.townRotation);
        updatedBuildings = await activateTownHousing(client, playerUid, [...buildings, building], now, paid, farm.town_networks ?? {}, townPositions);
        coinDelta = -coins;
        if (coinDelta < 0) reason = 'town_construction';
        updated = await this.adjustWallet(client, playerUid, coinDelta);
        break;
      }
      case 'buy_bakery':
      case 'start_baking':
      case 'queue_baking':
      case 'collect_bread':
      case 'sell_bread':
      case 'upgrade_bakery_storage': {
        const plan = planBakeryAction(command.action, bakery, mill !== null, farm, now);
        if (typeof plan === 'string') return { ok: false, code: plan, state };
        if (command.action === 'buy_bakery') {
          await farmQuery(client, 'INSERT INTO farm_bakeries (player_uid) VALUES ($1)', [playerUid]);
        } else if (command.action === 'start_baking' || command.action === 'queue_baking' || command.action === 'collect_bread') {
          await farmQuery(client, 'UPDATE farm_bakeries SET ready_at = $2, queued_ready_at = $3 WHERE player_uid = $1',
            [playerUid, plan.bakery?.readyAt ? new Date(plan.bakery.readyAt) : null,
              plan.bakery?.queuedReadyAt ? new Date(plan.bakery.queuedReadyAt) : null]);
        }
        const { rows: [baked] } = await farmQuery<FarmRow>(client,
          `UPDATE starter_farms SET revision = revision + 1, coins = coins + $2,
             flour = flour + $3, milk = milk + $4, eggs = eggs + $5, bread = bread + $6,
             bakery_storage_upgraded = bakery_storage_upgraded OR $7
             WHERE player_uid = $1 RETURNING *`,
          [playerUid, plan.coins, plan.flour, plan.milk, plan.eggs, plan.bread, plan.upgradeStorage],
        );
        updatedBakery = plan.bakery;
        coinDelta = plan.coins;
        reason = plan.reason;
        updated = baked;
        break;
      }
      case 'buy_mill':
      case 'start_milling':
      case 'collect_flour':
      case 'sell_flour': {
        const plan = planMillAction(command.action, mill, farm, now);
        if (typeof plan === 'string') return { ok: false, code: plan, state };
        if (command.action === 'buy_mill') {
          await farmQuery(client, 'INSERT INTO farm_grain_mills (player_uid) VALUES ($1)', [playerUid]);
        } else if (command.action !== 'sell_flour') {
          await farmQuery(client,
            'UPDATE farm_grain_mills SET ready_at = $2 WHERE player_uid = $1',
            [playerUid, plan.mill?.readyAt ? new Date(plan.mill.readyAt) : null],
          );
        }
        const { rows: [milled] } = await farmQuery<FarmRow>(client,
          `UPDATE starter_farms SET revision = revision + 1,
             coins = coins + $2, wheat = wheat + $3, flour = flour + $4 WHERE player_uid = $1 RETURNING *`,
          [playerUid, plan.coins, plan.wheat, plan.flour],
        );
        updatedMill = plan.mill;
        coinDelta = plan.coins;
        reason = plan.reason;
        updated = milled;
        break;
      }
      case 'plant_both':
      case 'harvest_both': {
        if (!farm.starter_parcel_owned || !expansion)
          return { ok: false, code: 'parcel_not_owned', state };
        const harvesting = command.action === 'harvest_both';
        if (harvesting) {
          if (!farm.ready_at || !expansion.ready_at) return { ok: false, code: 'plot_empty', state };
          if (now < farm.ready_at || now < expansion.ready_at) return { ok: false, code: 'crop_not_ready', state };
          if (withered(farm, now) || withered(expansion, now)) return { ok: false, code: 'crop_withered', state };
        } else if (farm.ready_at || expansion.ready_at) {
          return { ok: false, code: 'plot_occupied', state };
        }
        if (command.action === 'plant_both') {
          coinDelta = -(stock?.consume(command.crop, 2) ?? 2) * cropSeedPrices[command.crop];
          if (farm.coins + coinDelta < 0) return { ok: false, code: 'insufficient_coins', state };
          if (coinDelta < 0) reason = 'seed_purchase';
        }
        if (harvesting) {
          stock?.releaseQueue('starter', false);
          stock?.releaseQueue('expansion', false);
          await this.gradeHarvest(client, playerUid, farm, now, fieldBlocks(layout, 'starter'));
          await this.gradeHarvest(client, playerUid, expansion, now, fieldBlocks(layout, 'expansion'));
        }
        const starterNext = newPlot(harvesting ? nextCropAfterHarvest(farm) : command.crop, now, farm, harvesting, seedBatchId, farm.tractor_owned, biome, state.regionalAdaptation?.owned === true);
        const expansionNext = newPlot(harvesting ? nextCropAfterHarvest(expansion) : command.crop, now, expansion, harvesting, seedBatchId, farm.tractor_owned, biome, state.regionalAdaptation?.owned === true);
        await this.updatePlot(client, playerUid, harvesting ? farm.planted_crop : null, harvestAmount(farm, now, fieldBlocks(layout, 'starter')),
          true, starterNext, false);
        await this.saveExpansionPlot(client, playerUid, expansionNext);
        updated = await this.updatePlot(client, playerUid, harvesting ? expansion.planted_crop : null,
          harvestAmount(expansion, now, fieldBlocks(layout, 'expansion')), false, expansionNext, true, coinDelta);
        updatedExpansion = expansionNext;
        break;
      }
      case 'buy_tractor': {
        if (!expansion) return { ok: false, code: 'parcel_not_owned', state };
        if (farm.tractor_owned) return { ok: false, code: 'tractor_owned', state };
        if (farm.coins < tractorPrice) return { ok: false, code: 'insufficient_coins', state };
        coinDelta = -tractorPrice;
        reason = 'tractor_purchase';
        const { rows: [purchased] } = await farmQuery<FarmRow>(client,
          'UPDATE starter_farms SET tractor_owned = true, coins = coins + $2, revision = revision + 1 WHERE player_uid = $1 RETURNING *',
          [playerUid, coinDelta],
        );
        updated = purchased;
        break;
      }
      case 'hire_farmhand': {
        if (!expansion) return { ok: false, code: 'farmhand_unavailable', state };
        if (!plot?.ready_at) return { ok: false, code: 'plot_empty', state };
        if (now >= plot.ready_at) return { ok: false, code: 'crop_already_mature', state };
        if (plot.farmhand_used) return { ok: false, code: 'farmhand_used', state };
        if (farm.coins < farmhandPrice) return { ok: false, code: 'insufficient_coins', state };
        const remaining = plot.ready_at.getTime() - now.getTime();
        const saved = Math.min(farmhandMaxSeconds * 1000, Math.ceil(remaining / 2));
        const tended = { ...plot, farmhand_used: true, ready_at: new Date(plot.ready_at.getTime() - saved) };
        coinDelta = -farmhandPrice;
        reason = 'farmhand_hire';
        if (plotId === 'expansion') {
          await this.saveExpansionPlot(client, playerUid, tended);
          updatedExpansion = tended;
        }
        updated = await this.updatePlot(client, playerUid, null, 0, plotId === 'starter', tended, true, coinDelta);
        break;
      }
      case 'install_irrigation': {
        if (!plot) return { ok: false, code: 'parcel_not_owned', state };
        if (plot.irrigated) return { ok: false, code: 'irrigation_already_installed', state };
        if (farm.coins < irrigationPrice) return { ok: false, code: 'insufficient_coins', state };
        const irrigation = { ...plot, irrigated: true, watered: plot.watered || Boolean(plot.ready_at && now < plot.ready_at) };
        if (plotId === 'expansion') {
          await this.saveExpansionPlot(client, playerUid, irrigation);
          updatedExpansion = irrigation;
        } else {
          await this.updatePlot(client, playerUid, null, 0, true, irrigation, false);
        }
        coinDelta = -irrigationPrice;
        reason = 'irrigation_purchase';
        updated = await this.adjustWallet(client, playerUid, coinDelta);
        break;
      }
      case 'shape_field':
      case 'place_farm_item':
      case 'build_fence': {
        const result = applyLayoutCommand(layout, command, {
          level: progressAtStart.level, gated: farm.progression_gates, coins: farm.coins,
          expansionOwned: expansion !== undefined,
          planted: { starter: farm.planted_crop !== null, expansion: expansion?.planted_crop != null },
        });
        if (!result.ok) return { ok: false, code: result.code, state };
        coinDelta = -result.cost;
        reason = result.reason;
        updated = await this.saveLayout(client, playerUid, result.layout, coinDelta);
        break;
      }
      case 'buy_kitchen':
      case 'cook':
      case 'collect_kitchen':
      case 'deliver_order':
      case 'discard_order': {
        const result = applyKitchenCommand(command, {
          kitchen: readKitchen(farm.farm_kitchen),
          orders: readOrders(farm.farm_orders, playerUid, progressAtStart.level, orderPool(animals.map((animal) => animal.species))),
          goods: { wheat: farm.wheat, corn: farm.corn, rice: farm.rice, milk: farm.milk, eggs: farm.eggs, wool: farm.wool },
          coins: farm.coins, level: progressAtStart.level, gated: farm.progression_gates, seed: playerUid,
          pool: orderPool(animals.map((animal) => animal.species)), now,
        });
        if (!result.ok) return { ok: false, code: result.code, state };
        coinDelta = result.coins;
        reason = result.reason;
        const used = (good: FarmGood) => result.used[good] ?? 0;
        const { rows: [kitchenUpdated] } = await farmQuery<FarmRow>(client,
          `UPDATE starter_farms SET coins = coins + $2, wheat = wheat + $3, corn = corn + $4, rice = rice + $5,
             milk = milk + $6, eggs = eggs + $7, wool = wool + $8, farm_kitchen = $9, farm_orders = $10, revision = revision + 1
           WHERE player_uid = $1 RETURNING *`,
          [playerUid, coinDelta, used('wheat'), used('corn'), used('rice'), used('milk'), used('eggs'), used('wool'),
            JSON.stringify(result.kitchen), JSON.stringify(result.orders)],
        );
        updated = kitchenUpdated;
        break;
      }
      default: {
        const plantCrop = command.action === 'plant' ? commandCrop
          : command.action === 'harvest' && plot ? nextCropAfterHarvest(plot) : null;
        const harvestedCrop = command.action === 'harvest' ? plot?.planted_crop ?? null : null;
        if (command.action === 'plant' && plantCrop) {
          coinDelta = -(stock?.consume(plantCrop, 1) ?? 1) * cropSeedPrices[plantCrop];
        }
        let queueCoins = 0;
        if (isQueueCommand && plot && plotId) {
          stock?.releaseQueue(plotId, true);
          if (command.action === 'queue_crop' && !stock?.queue(plotId, command.crop)) {
            queueCoins = cropSeedPrices[command.crop];
          }
          coinDelta = plot.reserved_seed_coins - queueCoins;
        }
        if (command.action === 'harvest' && plotId) stock?.releaseQueue(plotId, false);
        // Clearing a withered field leaves it empty and gives back a queued crop's seed.
        if (command.action === 'clear_withered' && plot && plotId) {
          stock?.releaseQueue(plotId, true);
          coinDelta = plot.reserved_seed_coins;
        }
        if (farm.coins + coinDelta < 0) return { ok: false, code: 'insufficient_coins', state };
        if (coinDelta !== 0) reason = coinDelta < 0 ? 'seed_purchase' : 'seed_refund';
        const times: PlotRow = isCareCommand && plot ? {
          ...plot, watered: plot.watered || command.action === 'water',
          fertilized: plot.fertilized || command.action === 'fertilize',
          pests_treated: plot.pests_treated || command.action === 'treat_pests',
        } : isQueueCommand && plot ? {
          ...plot, queued_crop: command.action === 'queue_crop' ? command.crop : null,
          queued_seed_batch_id: command.action === 'queue_crop' ? seedBatchId : null,
          reserved_seed_coins: queueCoins,
        } : newPlot(plantCrop, now, plot!, command.action === 'harvest', seedBatchId, farm.tractor_owned, biome, state.regionalAdaptation?.owned === true);
        if (plotId === 'expansion') {
          await this.saveExpansionPlot(client, playerUid, times);
          updatedExpansion = times;
        }
        const blocks = fieldBlocks(layout, plotId ?? 'starter');
        if (harvestedCrop && plot) await this.gradeHarvest(client, playerUid, plot, now, blocks);
        const amount = harvestAmount(plot, now, blocks);
        updated = await this.updatePlot(client, playerUid, harvestedCrop, amount, plotId === 'starter', times, true, coinDelta);
      }
    }
    if (mysql && stock) await stock.save(client, playerUid);
    const resultGrades = await this.cropGrades(client, playerUid, updated);
    const response = applyEconomy(snapshot(updated, now, updatedAnimals, updatedBreeding, updatedMill, updatedBakery,
      updatedBuildings, updatedOrderOutcomes, updatedExpansion, resultGrades,
      updatedProcessed, updatedIndustry, updatedPaid, biome, townPositions), updated, economy, now, stock);
    response.progression = progressionState(progression, { ...seasonal, claimed: seasonal.claimed || claimedSeason !== null,
      dailyClaimed: seasonal.dailyClaimed || (questPeriod !== null && command.action === 'claim_daily_quest'),
      weeklyClaimed: seasonal.weeklyClaimed || (questPeriod !== null && command.action === 'claim_weekly_quest') },
      now, updated.progression_gates, updated.prestige);
    const commandReceipt = farmReceipt(playerUid, command, response, {
      crop: commandCrop, plot: plotId, animal: animalId, partner: partnerId, parcel: parcelCode,
      budget: budgetPeriod, season: claimedSeason, quest: questPeriod, building: townBuildingId,
      network: networkKey, open: networkOpen, layout: layoutRequestText,
    });
    const columns = Object.keys(commandReceipt);
    const track = mysql ? await insertMySqlFarmReceipt(client, commandReceipt) : (await farmQuery<{ track: string | null }>(client,
      `INSERT INTO starter_farm_commands (${columns.join(', ')})
       VALUES (${columns.map((_, index) => `$${index + 1}`).join(', ')}) RETURNING farm_progression_event(action) AS track`,
      Object.values(commandReceipt),
    )).rows[0].track;
    if (mysql && command.action === 'buy_supply') {
      await client.execute(
        'INSERT INTO farm_supply_purchase_details (player_uid, command_id, supply_code, quantity) VALUES (?, ?, ?, ?)',
        [playerUid, command.commandId, command.supplyCode, command.quantity]);
    }
    if (reason && !sponsored) {
      if (mysql) await appendMySqlWalletEntry(client, {
        uid: playerUid, id: command.commandId, reason, delta: coinDelta, balance: updated.coins, createdAt: now,
      });
      else await farmQuery(client,
        `INSERT INTO farm_wallet_entries (player_uid, command_id, reason, coin_delta, balance_after, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [playerUid, command.commandId, reason, coinDelta, updated.coins, now],
      );
      // Rebuild the quote and totals from the recorded ledger entry before saving the replay.
      response.market.nextSalePrices = nextSalePrices(resultGrades);
      applyEconomy(response, updated, await this.economyMetrics(client, playerUid, now), now, stock);
    }
    if (track !== null) {
      const progress = mysql ? await readMySqlProgression(client, playerUid, now) : (await farmQuery<{ tracks: ProgressionTracks; seasonal: SeasonalMetrics }>(client,
        `SELECT ${progressionExpression} AS tracks, ${seasonalExpression('$2::date', '$3::date', '$4::timestamptz')} AS seasonal
         FROM (VALUES ($1::text)) AS player(uid)`, [playerUid, season.start, season.end, now])).rows[0];
      response.progression = progressionState(progress.tracks, progress.seasonal, now, updated.progression_gates, updated.prestige);
    }
    attachKitchen(response, updated, playerUid);
    response.dailyReward = dailyRewardState(
      command.action === 'claim_daily_reward' && questPeriod ? [questPeriod, ...rewardClaims] : rewardClaims, now);
    if (reason || track !== null) {
      if (mysql) await saveMySqlFarmResponse(client, playerUid, command.commandId, response);
      else await farmQuery(client, 'UPDATE starter_farm_commands SET response = $3 WHERE player_uid = $1 AND command_id = $2',
        [playerUid, command.commandId, response]);
    }
    return { ok: true, state: response };
  }

  private async economyMetrics(client: FarmConnection, uid: string, now: Date): Promise<EconomyMetrics> {
    if ('execute' in client) return readMySqlEconomyMetrics(client, uid, now);
    const { rows: [result] } = await farmQuery<{ metrics: EconomyMetrics }>(client,
      'SELECT farm_economy_metrics($1, $2) AS metrics', [uid, now]);
    return result.metrics;
  }

  private async cropGrades(client: FarmConnection, playerUid: string, stock: FarmRow): Promise<CropGrades> {
    const { rows: [result] } = await farmQuery<{ grades: CropGrades }>(client,
      'SELECT farm_next_crop_grades($1, $2::jsonb) AS grades',
      [playerUid, Object.fromEntries(crops.map((crop) => [crop, stock[crop]]))],
    );
    return result.grades;
  }

  private async gradeHarvest(client: FarmConnection, playerUid: string, plot: PlotRow, now: Date, blocks: number) {
    await farmQuery(client, 'INSERT INTO farm_crop_lots (player_uid, crop, quantity, quality) VALUES ($1, $2, $3, $4)',
      [playerUid, plot.planted_crop, harvestAmount(plot, now, blocks), fieldCondition(plot, now).quality]);
  }

  private async saveLayout(client: FarmConnection, playerUid: string, layout: FarmLayout, coinDelta: number) {
    const { rows: [updated] } = await farmQuery<FarmRow>(client,
      'UPDATE starter_farms SET coins = coins + $2, farm_layout = $3, revision = revision + 1 WHERE player_uid = $1 RETURNING *',
      [playerUid, coinDelta, JSON.stringify(layout)],
    );
    return updated;
  }

  private async adjustWallet(client: FarmConnection, playerUid: string, coinDelta: number) {
    const { rows: [updated] } = await farmQuery<FarmRow>(client,
      'UPDATE starter_farms SET coins = coins + $2, revision = revision + 1 WHERE player_uid = $1 RETURNING *',
      [playerUid, coinDelta],
    );
    return updated;
  }

  private async sellCrop(client: FarmConnection, playerUid: string, crop: Crop, price: number) {
    const { rows: [updated] } = await farmQuery<FarmRow>(client,
      `UPDATE starter_farms
       SET revision = revision + 1, coins = coins + $3,
           ${sellStockColumns}
       WHERE player_uid = $1 RETURNING *`,
      [playerUid, crop, price],
    );
    return updated;
  }

  private async saveExpansionPlot(client: FarmConnection, playerUid: string, plot: PlotRow) {
    await farmQuery(client,
      `UPDATE farm_expansion_plots SET planted_at = $2, ready_at = $3, planted_crop = $4, watered = $5,
       fertilized = $6, queued_crop = $7, irrigated = $8, last_crop = $9, rotated = $10,
       seed_batch_id = $11, queued_seed_batch_id = $12, reserved_seed_coins = $13, farmhand_used = $14, soil_nutrients = $15, pests_treated = $16 WHERE player_uid = $1`,
      [playerUid, plot.planted_at, plot.ready_at, plot.planted_crop, plot.watered, plot.fertilized, plot.queued_crop, plot.irrigated, plot.last_crop, plot.rotated, plot.seed_batch_id, plot.queued_seed_batch_id, plot.reserved_seed_coins, plot.farmhand_used, plot.soil_nutrients, plot.pests_treated],
    );
  }

  private async updatePlot(client: FarmConnection, playerUid: string, harvestedCrop: Crop | null,
    amount: number, isStarter: boolean, plot: PlotRow, bumpRevision = true, coinDelta = 0) {
    const { rows: [updated] } = await farmQuery<FarmRow>(client,
      `UPDATE starter_farms
       SET revision = revision + $11::integer, coins = coins + $18::integer,
           ${harvestStockColumns},
           planted_at = CASE WHEN $3 THEN $4 ELSE planted_at END,
           ready_at = CASE WHEN $3 THEN $5 ELSE ready_at END,
           planted_crop = CASE WHEN $3 THEN $6 ELSE planted_crop END,
           watered = CASE WHEN $3 THEN $7 ELSE watered END,
           fertilized = CASE WHEN $3 THEN $8 ELSE fertilized END,
           queued_crop = CASE WHEN $3 THEN $10 ELSE queued_crop END,
           irrigated = CASE WHEN $3 THEN $12 ELSE irrigated END,
           last_crop = CASE WHEN $3 THEN $13 ELSE last_crop END,
           rotated = CASE WHEN $3 THEN $14 ELSE rotated END,
           seed_batch_id = CASE WHEN $3 THEN $15 ELSE seed_batch_id END,
           queued_seed_batch_id = CASE WHEN $3 THEN $16 ELSE queued_seed_batch_id END,
           reserved_seed_coins = CASE WHEN $3 THEN $17 ELSE reserved_seed_coins END,
           farmhand_used = CASE WHEN $3 THEN $19 ELSE farmhand_used END,
           soil_nutrients = CASE WHEN $3 THEN $20 ELSE soil_nutrients END,
           pests_treated = CASE WHEN $3 THEN $21 ELSE pests_treated END
       WHERE player_uid = $1 RETURNING *`,
      [playerUid, harvestedCrop, isStarter, plot.planted_at, plot.ready_at, plot.planted_crop, plot.watered, plot.fertilized, amount, plot.queued_crop, bumpRevision ? 1 : 0, plot.irrigated, plot.last_crop, plot.rotated, plot.seed_batch_id, plot.queued_seed_batch_id, plot.reserved_seed_coins, coinDelta, plot.farmhand_used, plot.soil_nutrients, plot.pests_treated],
    );
    return updated;
  }
}
