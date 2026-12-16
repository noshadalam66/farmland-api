import type { PoolClient } from 'pg';
import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';

type IndustryConnection = PoolClient | PoolConnection;

async function industryQuery<Row extends object = Record<string, unknown>>(
  client: IndustryConnection, postgres: string, values: unknown[], mysql?: string,
): Promise<{ rows: Row[]; rowCount: number | null }> {
  if (!('execute' in client)) return client.query<Row>(postgres, values);
  // Both versions use numbered parameters so their bindings stay in one place.
  const bindings: unknown[] = [];
  const sql = (mysql ?? postgres).replace(/\$(\d+)/g, (_, index: string) => {
    const value = values[Number(index) - 1];
    bindings.push(value && typeof value === 'object' && !(value instanceof Date) ? JSON.stringify(value) : value);
    return '?';
  });
  const [result] = await client.execute<RowDataPacket[] | ResultSetHeader>(sql, bindings);
  if (!Array.isArray(result)) return { rows: [], rowCount: result.affectedRows };
  for (const row of result) {
    for (const field of ['reservation', 'outputs']) {
      if (typeof row[field] === 'string') row[field] = JSON.parse(row[field]);
    }
  }
  return { rows: result as unknown as Row[], rowCount: result.length };
}


export const industryActions = ['build_factory', 'queue_factory_batch', 'collect_factory_batch', 'sell_factory_product', 'build_factory_service', 'upgrade_factory', 'service_factory', 'cancel_factory_batch', 'pause_factory', 'resume_factory', 'boost_factory'] as const;
export type IndustryAction = typeof industryActions[number];

const services = {
  cold_storage: { name: 'Cold storage', price: 16 },
  utilities: { name: 'Water and power', price: 14 },
  packaging: { name: 'Packaging workshop', price: 12 },
  warehouse_upgrade: { name: 'Warehouse expansion', price: 20 },
} as const;
type ServiceCode = keyof typeof services;

const factories = {
  rice_mill: { name: 'Rice mill', price: 18, requires: [] },
  dairy: { name: 'Dairy plant', price: 26, requires: ['cold_storage'] },
  textile_mill: { name: 'Textile mill', price: 24, requires: [] },
  sugar_refinery: { name: 'Sugar refinery', price: 22, requires: ['utilities'] },
  oil_press: { name: 'Oil press', price: 18, requires: [] },
  cannery: { name: 'Canning plant', price: 22, requires: ['packaging'] },
  grain_line: { name: 'Grain processing line', price: 20, requires: [] },
  feed_mill: { name: 'Feed mill', price: 17, requires: [] },
  commercial_bakery: { name: 'Commercial bakery', price: 24, requires: [] },
  leather_workshop: { name: 'Leather workshop', price: 24, requires: [] },
  meat_packing: { name: 'Meat packing plant', price: 24, requires: ['cold_storage', 'packaging'] },
} satisfies Record<string, { name: string; price: number; requires: ServiceCode[] }>;

type FactoryCode = keyof typeof factories;
const rawInputs = ['rice', 'milk', 'cotton', 'sugarcane', 'soybean', 'vegetables', 'wheat', 'corn', 'barley', 'flour', 'eggs', 'hides', 'meat'] as const;
type RawInput = typeof rawInputs[number];
const rawInputCodes = new Set<string>(rawInputs);
type Input = RawInput | 'fabric' | 'sugar' | 'leather' | 'milled_flour';

type Recipe = {
  factory: FactoryCode;
  name: string;
  inputs: Partial<Record<Input, number>>;
  outputs: Record<string, number>;
  seconds: number;
  operatingCost: number;
};

const recipes = {
  package_rice: { factory: 'rice_mill', name: 'Package rice', inputs: { rice: 2 }, outputs: { packaged_rice: 2, husk: 1 }, seconds: 60, operatingCost: 1 },
  make_cheese: { factory: 'dairy', name: 'Make cheese', inputs: { milk: 2 }, outputs: { cheese: 1 }, seconds: 90, operatingCost: 2 },
  make_butter: { factory: 'dairy', name: 'Make butter', inputs: { milk: 2 }, outputs: { butter: 1 }, seconds: 70, operatingCost: 1 },
  make_yogurt: { factory: 'dairy', name: 'Make yogurt', inputs: { milk: 2 }, outputs: { yogurt: 2 }, seconds: 50, operatingCost: 1 },
  weave_fabric: { factory: 'textile_mill', name: 'Weave fabric', inputs: { cotton: 2 }, outputs: { fabric: 2 }, seconds: 80, operatingCost: 2 },
  refine_sugar: { factory: 'sugar_refinery', name: 'Refine sugar', inputs: { sugarcane: 2 }, outputs: { sugar: 2 }, seconds: 70, operatingCost: 2 },
  press_oil: { factory: 'oil_press', name: 'Press cooking oil', inputs: { soybean: 2 }, outputs: { cooking_oil: 1, meal: 1 }, seconds: 75, operatingCost: 1 },
  mill_wheat: { factory: 'grain_line', name: 'Mill wheat', inputs: { wheat: 2 }, outputs: { milled_flour: 2, bran: 1 }, seconds: 60, operatingCost: 1 },
  blend_feed: { factory: 'feed_mill', name: 'Blend feed', inputs: { corn: 1, barley: 1, soybean: 1 }, outputs: { animal_feed: 4 }, seconds: 70, operatingCost: 1 },
  make_clothing: { factory: 'textile_mill', name: 'Sew clothing', inputs: { fabric: 2 }, outputs: { clothing: 1 }, seconds: 90, operatingCost: 2 },
  bake_factory_bread: { factory: 'commercial_bakery', name: 'Bake bread', inputs: { milled_flour: 1, milk: 1, eggs: 1 }, outputs: { commercial_bread: 2 }, seconds: 65, operatingCost: 1 },
  bake_cakes: { factory: 'commercial_bakery', name: 'Bake cakes', inputs: { flour: 1, milk: 1, eggs: 1, sugar: 1 }, outputs: { cake: 2 }, seconds: 80, operatingCost: 2 },
  prepare_leather: { factory: 'leather_workshop', name: 'Prepare leather', inputs: { hides: 1 }, outputs: { leather: 2 }, seconds: 75, operatingCost: 2 },
  craft_leather_goods: { factory: 'leather_workshop', name: 'Craft leather goods', inputs: { leather: 2 }, outputs: { leather_goods: 1 }, seconds: 90, operatingCost: 2 },
  pack_meat: { factory: 'meat_packing', name: 'Pack meat', inputs: { meat: 2 }, outputs: { packaged_meat: 2 }, seconds: 70, operatingCost: 2 },
  can_vegetables: { factory: 'cannery', name: 'Can vegetables', inputs: { vegetables: 2 }, outputs: { canned_food: 2 }, seconds: 60, operatingCost: 1 },
} satisfies Record<string, Recipe>;

const prices = { packaged_rice: 9, husk: 1, cheese: 15, butter: 13, yogurt: 7, fabric: 12, sugar: 13, cooking_oil: 20, meal: 2, canned_food: 5, milled_flour: 6, bran: 1, animal_feed: 6, clothing: 29, cake: 21,
  leather: 7, leather_goods: 19, packaged_meat: 10, commercial_bread: 12 };
export const industryCodes = [...Object.keys(factories), ...Object.keys(recipes), ...Object.keys(prices), ...Object.keys(services)];
const shelfLifeHours: Record<string, number> = { cheese: 72, butter: 72, yogurt: 24, packaged_meat: 48 };
const queueLimit = 2;
const stockLimit = 40;
const maintenancePrice = 4;
const boostPrice = 3;
const upgradePrice = 12;
const wearLimit = 6;
type FactoryStatus = { tier: number; wear: number };

function storageLimit(industry: Industry) {
  return industry.services.includes('warehouse_upgrade') ? 80 : stockLimit;
}

export type Industry = {
  owned: FactoryCode[];
  services: ServiceCode[];
  status: Partial<Record<FactoryCode, FactoryStatus>>;
  batches: { factory: FactoryCode; recipe: string; readyAt: string; quality: string; startsAt?: string | null; pausedAt?: string | null; boosted?: boolean }[];
  stock: Record<string, number>;
  freshness: Record<string, string>;
};
export const industryExpression = `jsonb_build_object(
  'owned', COALESCE((SELECT jsonb_agg(factory_code ORDER BY factory_code) FROM farm_factories WHERE player_uid = player.uid), '[]'::jsonb),
  'services', COALESCE((SELECT jsonb_agg(service_code ORDER BY service_code) FROM farm_factory_services WHERE player_uid = player.uid), '[]'::jsonb),
  'status', COALESCE((SELECT jsonb_object_agg(factory_code, jsonb_build_object('tier', tier, 'wear', wear))
    FROM farm_factories WHERE player_uid = player.uid), '{}'::jsonb),
  'batches', COALESCE((SELECT jsonb_agg(jsonb_build_object(
    'factory', factory_code, 'recipe', recipe_code, 'quality', quality,
    'startsAt', starts_at, 'pausedAt', paused_at, 'boosted', boosted, 'readyAt', to_char(ready_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
    ORDER BY batch_id) FROM farm_factory_batches WHERE player_uid = player.uid), '[]'::jsonb),
  'stock', COALESCE((
    SELECT jsonb_object_agg(product_code, available)
    FROM (
      SELECT stock.product_code, stock.quantity - COALESCE((
        SELECT sum(lot.quantity) FROM farm_factory_fresh_lots AS lot
        WHERE lot.player_uid = stock.player_uid AND lot.product_code = stock.product_code
          AND lot.expires_at <= statement_timestamp()), 0) AS available
      FROM farm_factory_stock AS stock WHERE stock.player_uid = player.uid AND stock.quantity > 0
    ) AS live WHERE available > 0), '{}'::jsonb),
  'freshness', COALESCE((SELECT jsonb_object_agg(product_code, expires_at)
    FROM (SELECT product_code, min(expires_at) AS expires_at FROM farm_factory_fresh_lots
      WHERE player_uid = player.uid AND expires_at > statement_timestamp() GROUP BY product_code) AS fresh), '{}'::jsonb))`;

export async function readMySqlIndustry(client: PoolConnection, uid: string, now: Date): Promise<Industry> {
  type FactoryRow = RowDataPacket & { factory_code: FactoryCode; tier: number; wear: number };
  type ServiceRow = RowDataPacket & { service_code: ServiceCode };
  type BatchRow = RowDataPacket & { factory_code: FactoryCode; recipe_code: string; quality: string;
    starts_at: Date | null; paused_at: Date | null; ready_at: Date; boosted: number };
  type StockRow = RowDataPacket & { product_code: string; available: number; expires_at: Date | null };

  const [factoryRows] = await client.execute<FactoryRow[]>(
    'SELECT factory_code, tier, wear FROM farm_factories WHERE player_uid = ? ORDER BY factory_code', [uid]);
  const [serviceRows] = await client.execute<ServiceRow[]>(
    'SELECT service_code FROM farm_factory_services WHERE player_uid = ? ORDER BY service_code', [uid]);
  const [batchRows] = await client.execute<BatchRow[]>(
    `SELECT factory_code, recipe_code, quality, starts_at, paused_at, ready_at, boosted
     FROM farm_factory_batches WHERE player_uid = ? ORDER BY batch_id`, [uid]);
  const [stockRows] = await client.execute<StockRow[]>(
    `SELECT stock.product_code,
       stock.quantity - COALESCE(SUM(CASE WHEN lot.expires_at <= ? THEN lot.quantity ELSE 0 END), 0) AS available,
       MIN(CASE WHEN lot.expires_at > ? THEN lot.expires_at END) AS expires_at
     FROM farm_factory_stock AS stock
     LEFT JOIN farm_factory_fresh_lots AS lot USING (player_uid, product_code)
     WHERE stock.player_uid = ?
     GROUP BY stock.product_code, stock.quantity`, [now, now, uid]);
  return {
    owned: factoryRows.map(({ factory_code }) => factory_code),
    services: serviceRows.map(({ service_code }) => service_code),
    status: Object.fromEntries(factoryRows.map(({ factory_code, tier, wear }) => [factory_code, { tier, wear }])),
    batches: batchRows.map((row) => ({
      factory: row.factory_code, recipe: row.recipe_code, quality: row.quality,
      startsAt: row.starts_at?.toISOString() ?? null, pausedAt: row.paused_at?.toISOString() ?? null,
      readyAt: row.ready_at.toISOString(), boosted: Boolean(row.boosted),
    })),
    stock: Object.fromEntries(stockRows.filter(({ available }) => Number(available) > 0)
      .map(({ product_code, available }) => [product_code, Number(available)])),
    freshness: Object.fromEntries(stockRows.flatMap(({ product_code, expires_at }) =>
      expires_at ? [[product_code, expires_at.toISOString()]] : [])),
  };
}

export async function consumeFactoryStock(client: IndustryConnection, uid: string, code: string, quantity: number) {
  if (Object.hasOwn(shelfLifeHours, code)) {
    const { rows } = await industryQuery<{ lot_id: string; quantity: number }>(client,
      `SELECT lot_id, quantity FROM farm_factory_fresh_lots WHERE player_uid = $1 AND product_code = $2
       ORDER BY expires_at, lot_id`, [uid, code]);
    let remaining = quantity;
    for (const lot of rows) {
      if (remaining === 0) break;
      if (lot.quantity <= remaining) {
        await industryQuery(client, 'DELETE FROM farm_factory_fresh_lots WHERE lot_id = $1', [lot.lot_id]);
        remaining -= lot.quantity;
      } else {
        await industryQuery(client, 'UPDATE farm_factory_fresh_lots SET quantity = quantity - $2 WHERE lot_id = $1', [lot.lot_id, remaining]);
        remaining = 0;
      }
    }
  }
  await industryQuery(client, 'UPDATE farm_factory_stock SET quantity = quantity - $3 WHERE player_uid = $1 AND product_code = $2',
    [uid, code, quantity]);
}

export function industryState(industry: Industry, unlocked: boolean, farm: Record<RawInput, number> & { meat_processor_owned: boolean }) {
  return { ...industry, factories, recipes, prices, queueLimit, stockLimit: storageLimit(industry),
    serviceOffers: services, boostPrice, maintenancePrice, upgradePrice, wearLimit, unlocked, meatProcessorOwned: farm.meat_processor_owned,
    inputs: Object.fromEntries(rawInputs.map((input) => [input, farm[input]])) };
}

export type IndustryError = 'invalid_industry_code' | 'factory_requires_expansion' | 'factory_already_owned' |
  'factory_not_owned' | 'factory_queue_full' | 'factory_batch_not_ready' | 'factory_batch_not_cancellable' | 'factory_queue_paused' | 'factory_queue_not_paused' | 'factory_no_active_batch' | 'factory_batch_already_boosted' | 'factory_storage_full' |
  'factory_stock_empty' | 'factory_dependency_required' | 'factory_upgrade_max' | 'factory_needs_maintenance' | 'factory_maintenance_not_needed' | 'insufficient_coins' | 'insufficient_crop';
type IndustryChange = { delta: number; reason?: 'factory_sale' | 'factory_build' | 'factory_operating_cost' | 'factory_service' | 'factory_upgrade' | 'factory_maintenance' | 'factory_refund' };
const owns = <T extends object>(value: T, key: string): key is Extract<keyof T, string> => Object.hasOwn(value, key);

type ReservedLot = { lot_id: string; crop: string; quantity: number; quality: string };
type Reservation = { raw: [RawInput, number][]; manufactured: [Input, number][]; lots: ReservedLot[]; cost: number };

async function readReservedLots(client: IndustryConnection, uid: string, crop: RawInput, stock: number, amount: number) {
  const { rows } = await industryQuery<ReservedLot>(client,
    `WITH grade_lots AS (
      SELECT lot_id, crop, quality, quantity, sum(quantity) OVER () AS graded,
        sum(quantity) OVER (ORDER BY lot_id) - quantity AS preceding
      FROM farm_crop_lots WHERE player_uid = $1 AND crop = $2
    )
    SELECT lot_id, crop, quality,
      LEAST(quantity, $4::int - GREATEST(0, $3::int - graded) - preceding)::int AS quantity
    FROM grade_lots WHERE $4::int > GREATEST(0, $3::int - graded) + preceding`,
    [uid, crop, stock, amount],
    `WITH grade_lots AS (
       SELECT lot_id, crop, quality, quantity, SUM(quantity) OVER () AS graded,
        SUM(quantity) OVER (ORDER BY lot_id) - quantity AS preceding
       FROM farm_crop_lots WHERE player_uid = $1 AND crop = $2
     )
     SELECT lot_id, crop, quality, CAST(LEAST(quantity, $4 - GREATEST(0, $3 - graded) - preceding) AS SIGNED) AS quantity
     FROM grade_lots WHERE $4 > GREATEST(0, $3 - graded) + preceding`,
  );
  return rows;
}

export async function applyIndustryAction(client: IndustryConnection, uid: string, action: IndustryAction,
  code: string, industry: Industry, unlocked: boolean, farm: Record<RawInput | 'coins', number> & { meat_processor_owned: boolean }, now: Date): Promise<IndustryChange | IndustryError> {
  switch (action) {
    case 'build_factory_service': {
      if (!owns(services, code)) return 'invalid_industry_code';
      if (!unlocked) return 'factory_requires_expansion';
      if (industry.services.includes(code)) return 'factory_already_owned';
      const { price } = services[code];
      if (farm.coins < price) return 'insufficient_coins';
      await industryQuery(client, 'INSERT INTO farm_factory_services (player_uid, service_code) VALUES ($1, $2)', [uid, code]);
      return { delta: -price, reason: 'factory_service' };
    }
    case 'service_factory':
    case 'upgrade_factory': {
      if (!owns(factories, code)) return 'invalid_industry_code';
      const status = industry.status[code];
      if (!status) return 'factory_not_owned';
      const upgrade = action === 'upgrade_factory';
      if (upgrade && status.tier >= 2) return 'factory_upgrade_max';
      if (!upgrade && status.wear <= 0) return 'factory_maintenance_not_needed';
      const price = upgrade ? upgradePrice : maintenancePrice;
      if (farm.coins < price) return 'insufficient_coins';
      await industryQuery(client, 'UPDATE farm_factories SET tier = tier + $3, wear = $4 WHERE player_uid = $1 AND factory_code = $2',
        [uid, code, upgrade ? 1 : 0, upgrade ? status.wear : 0]);
      return { delta: -price, reason: upgrade ? 'factory_upgrade' : 'factory_maintenance' };
    }
    case 'build_factory': {
      if (!owns(factories, code)) return 'invalid_industry_code';
      if (!unlocked) return 'factory_requires_expansion';
      if (industry.owned.includes(code)) return 'factory_already_owned';
      const { price, requires } = factories[code];
      if ((code === 'meat_packing' && !farm.meat_processor_owned) || requires.some((service) => !industry.services.includes(service))) return 'factory_dependency_required';
      if (farm.coins < price) return 'insufficient_coins';
      await industryQuery(client, 'INSERT INTO farm_factories (player_uid, factory_code) VALUES ($1, $2)', [uid, code]);
      return { delta: -price, reason: 'factory_build' };
    }
    case 'queue_factory_batch': {
      if (!owns(recipes, code)) return 'invalid_industry_code';
      const recipe: Recipe = recipes[code];
      const status = industry.status[recipe.factory];
      if (!status) return 'factory_not_owned';
      if (status.wear >= wearLimit) return 'factory_needs_maintenance';
      const queue = industry.batches.filter((batch) => batch.factory === recipe.factory);
      if (queue.some((batch) => batch.pausedAt)) return 'factory_queue_paused';
      if (queue.length >= queueLimit + status.tier - 1) return 'factory_queue_full';
      const inputs = Object.entries(recipe.inputs) as [Input, number][];
      const raw = inputs.filter((entry): entry is [RawInput, number] => rawInputCodes.has(entry[0]));
      const manufactured = inputs.filter(([input]) => !rawInputCodes.has(input));
      if (raw.some(([input, count]) => farm[input] < count) ||
          manufactured.some(([input, count]) => (industry.stock[input] ?? 0) < count)) return 'insufficient_crop';
      if (farm.coins < recipe.operatingCost) return 'insufficient_coins';
      const startsAt = Math.max(now.getTime(), ...queue.map((batch) => Date.parse(batch.readyAt)));
      const lots: ReservedLot[] = [];
      if (startsAt > now.getTime()) {
        for (const [input, count] of raw) lots.push(...await readReservedLots(client, uid, input, farm[input], count));
      }
      const reservation: Reservation = { raw, manufactured, lots, cost: recipe.operatingCost };
      if (raw.length > 0) await industryQuery(client, `UPDATE starter_farms SET ${raw.map(([input], index) => `${input} = ${input} - $${index + 2}`).join(', ')}
        WHERE player_uid = $1`, [uid, ...raw.map(([, count]) => count)]);
      for (const [input, count] of manufactured) {
        await consumeFactoryStock(client, uid, input, count);
      }
      await industryQuery(client, 'UPDATE farm_factories SET wear = wear + 1 WHERE player_uid = $1 AND factory_code = $2',
        [uid, recipe.factory]);
      const duration = recipe.seconds * (status.tier === 2 ? 800 : 1000);
      const premium = status.tier === 2 && status.wear < 3;
      const outputs = { ...recipe.outputs };
      const [primaryOutput] = Object.keys(outputs);
      if (premium) outputs[primaryOutput] += 1;
      await industryQuery(client, `INSERT INTO farm_factory_batches (player_uid, factory_code, recipe_code, ready_at, outputs, quality, starts_at, reservation)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [uid, recipe.factory, code, new Date(startsAt + duration), outputs, premium ? 'premium' : 'standard', new Date(startsAt), reservation]);
      return { delta: -recipe.operatingCost, reason: 'factory_operating_cost' };
    }
    case 'pause_factory':
    case 'resume_factory':
    case 'boost_factory': {
      if (!owns(factories, code)) return 'invalid_industry_code';
      if (!industry.owned.includes(code)) return 'factory_not_owned';
      const paused = industry.batches.some((batch) => batch.factory === code && batch.pausedAt);
      if (action === 'resume_factory') {
        if (!paused) return 'factory_queue_not_paused';
        await industryQuery(client, `UPDATE farm_factory_batches SET ready_at = ready_at + ($3::timestamptz - paused_at),
          starts_at = starts_at + ($3::timestamptz - paused_at), paused_at = NULL
          WHERE player_uid = $1 AND factory_code = $2 AND paused_at IS NOT NULL`, [uid, code, now],
          `UPDATE farm_factory_batches SET
             ready_at = TIMESTAMPADD(MICROSECOND, TIMESTAMPDIFF(MICROSECOND, paused_at, $3), ready_at),
             starts_at = TIMESTAMPADD(MICROSECOND, TIMESTAMPDIFF(MICROSECOND, paused_at, $3), starts_at),
             paused_at = NULL WHERE player_uid = $1 AND factory_code = $2 AND paused_at IS NOT NULL`);
        return { delta: 0 };
      }
      if (paused) return 'factory_queue_paused';
      if (action === 'pause_factory') {
        const result = await industryQuery(client, `UPDATE farm_factory_batches SET paused_at = $3
          WHERE player_uid = $1 AND factory_code = $2 AND ready_at > $3`, [uid, code, now]);
        return result.rowCount ? { delta: 0 } : 'factory_no_active_batch';
      }
      const { rows: [active] } = await industryQuery<{ batch_id: string; ready_at: Date; boosted: boolean }>(client,
        `SELECT batch_id, ready_at, boosted FROM farm_factory_batches
         WHERE player_uid = $1 AND factory_code = $2 AND ready_at > $3 AND (starts_at IS NULL OR starts_at <= $3)
         ORDER BY batch_id LIMIT 1`, [uid, code, now]);
      if (!active) return 'factory_no_active_batch';
      if (active.boosted) return 'factory_batch_already_boosted';
      if (farm.coins < boostPrice) return 'insufficient_coins';
      const savedSeconds = Math.min(30, Math.floor((active.ready_at.getTime() - now.getTime()) / 2000));
      if (savedSeconds <= 0) return 'factory_no_active_batch';
      await industryQuery(client, `UPDATE farm_factory_batches SET
         ready_at = ready_at - make_interval(secs => $4),
         starts_at = CASE WHEN batch_id > $3 THEN starts_at - make_interval(secs => $4) ELSE starts_at END,
         boosted = boosted OR batch_id = $3
       WHERE player_uid = $1 AND factory_code = $2 AND batch_id >= $3`, [uid, code, active.batch_id, savedSeconds],
        `UPDATE farm_factory_batches SET ready_at = TIMESTAMPADD(SECOND, -$4, ready_at),
           starts_at = IF(batch_id > $3, TIMESTAMPADD(SECOND, -$4, starts_at), starts_at),
           boosted = boosted OR batch_id = $3
         WHERE player_uid = $1 AND factory_code = $2 AND batch_id >= $3`);
      return { delta: -boostPrice, reason: 'factory_operating_cost' };
    }
    case 'cancel_factory_batch': {
      if (!owns(factories, code)) return 'invalid_industry_code';
      if (!industry.owned.includes(code)) return 'factory_not_owned';
      const { rows: [batch] } = await industryQuery<{ batch_id: string; starts_at: Date | null; paused_at: Date | null; reservation: Reservation | null }>(client,
        `SELECT batch_id, starts_at, paused_at, reservation FROM farm_factory_batches
         WHERE player_uid = $1 AND factory_code = $2 ORDER BY batch_id DESC LIMIT 1`,
        [uid, code]);
      if (!batch?.reservation || !batch.starts_at || batch.starts_at <= (batch.paused_at ?? now)) return 'factory_batch_not_cancellable';
      const { raw, manufactured, lots, cost } = batch.reservation;
      const used = Object.values(industry.stock).reduce((sum, amount) => sum + amount, 0);
      if (used + manufactured.reduce((sum, [, amount]) => sum + amount, 0) > storageLimit(industry))
        return 'factory_storage_full';
      if (raw.some(([input]) => !rawInputCodes.has(input))) throw new Error('Invalid saved factory reservation.');
      if (raw.length > 0) await industryQuery(client,
        `UPDATE starter_farms SET ${raw.map(([input], index) => `${input} = ${input} + $${index + 2}`).join(', ')}
        WHERE player_uid = $1`, [uid, ...raw.map(([, count]) => count)]);
      for (const lot of lots) {
        await industryQuery(client, `INSERT INTO farm_crop_lots (lot_id, player_uid, crop, quantity, quality)
          OVERRIDING SYSTEM VALUE VALUES ($1, $2, $3, $4, $5)
          ON CONFLICT (lot_id) DO UPDATE SET quantity = farm_crop_lots.quantity + EXCLUDED.quantity`,
        [lot.lot_id, uid, lot.crop, lot.quantity, lot.quality],
          `INSERT INTO farm_crop_lots (lot_id, player_uid, crop, quantity, quality)
           VALUES ($1, $2, $3, $4, $5) ON DUPLICATE KEY UPDATE quantity = quantity + $4`);
      }
      for (const [input, count] of manufactured) {
        await industryQuery(client, `INSERT INTO farm_factory_stock (player_uid, product_code, quantity)
          VALUES ($1, $2, $3) ON CONFLICT (player_uid, product_code)
          DO UPDATE SET quantity = farm_factory_stock.quantity + EXCLUDED.quantity`, [uid, input, count],
          `INSERT INTO farm_factory_stock (player_uid, product_code, quantity)
           VALUES ($1, $2, $3) ON DUPLICATE KEY UPDATE quantity = quantity + $3`);
      }
      await industryQuery(client, 'DELETE FROM farm_factory_batches WHERE batch_id = $1', [batch.batch_id]);
      await industryQuery(client, 'UPDATE farm_factories SET wear = GREATEST(0, wear - 1) WHERE player_uid = $1 AND factory_code = $2', [uid, code]);
      return { delta: cost, reason: 'factory_refund' };
    }
    case 'collect_factory_batch': {
      if (!owns(factories, code)) return 'invalid_industry_code';
      if (!industry.owned.includes(code)) return 'factory_not_owned';
      const { rows: [batch] } = await industryQuery<{ batch_id: string; ready_at: Date; paused_at: Date | null; outputs: Record<string, number> }>(client,
        `SELECT batch_id, ready_at, paused_at, outputs FROM farm_factory_batches WHERE player_uid = $1 AND factory_code = $2
         ORDER BY batch_id LIMIT 1`, [uid, code]);
      if (batch?.paused_at) return 'factory_queue_paused';
      if (!batch || batch.ready_at > now) return 'factory_batch_not_ready';
      const outputs = Object.fromEntries(Object.entries(batch.outputs).filter(([product]) =>
        !Object.hasOwn(shelfLifeHours, product) || batch.ready_at.getTime() + shelfLifeHours[product] * 3_600_000 > now.getTime()));
      const total = (items: Record<string, number>) => Object.values(items).reduce((sum, amount) => sum + amount, 0);
      if (total(industry.stock) + total(outputs) > storageLimit(industry)) return 'factory_storage_full';
      if (!('execute' in client)) {
        await industryQuery(client, `INSERT INTO farm_factory_stock (player_uid, product_code, quantity)
          SELECT $1, key, value::integer FROM jsonb_each_text($2::jsonb)
          ON CONFLICT (player_uid, product_code) DO UPDATE SET quantity = farm_factory_stock.quantity + EXCLUDED.quantity`,
        [uid, outputs]);
      } else {
        for (const [product, quantity] of Object.entries(outputs)) {
          await client.execute(
            `INSERT INTO farm_factory_stock (player_uid, product_code, quantity)
             VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE quantity = quantity + ?`,
            [uid, product, quantity, quantity]);
        }
      }
      for (const [product, quantity] of Object.entries(outputs)) {
        if (!Object.hasOwn(shelfLifeHours, product)) continue;
        const expiry = new Date(batch.ready_at.getTime() + shelfLifeHours[product] * 3_600_000);
        await industryQuery(client, `INSERT INTO farm_factory_fresh_lots (player_uid, product_code, quantity, expires_at)
          VALUES ($1, $2, $3, $4)`, [uid, product, quantity, expiry]);
      }
      await industryQuery(client, 'DELETE FROM farm_factory_batches WHERE batch_id = $1', [batch.batch_id]);
      return { delta: 0 };
    }
    case 'sell_factory_product': {
      if (!owns(prices, code)) return 'invalid_industry_code';
      if (!industry.stock[code]) return 'factory_stock_empty';
      await consumeFactoryStock(client, uid, code, 1);
      return { delta: prices[code], reason: 'factory_sale' };
    }
  }
}
