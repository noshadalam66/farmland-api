import type { PoolClient } from 'pg';

export const industryActions = ['build_factory', 'queue_factory_batch', 'collect_factory_batch', 'sell_factory_product'] as const;
export type IndustryAction = typeof industryActions[number];

const factories = {
  rice_mill: { name: 'Rice mill', price: 18 },
  dairy: { name: 'Dairy plant', price: 26 },
  textile_mill: { name: 'Textile mill', price: 24 },
  sugar_refinery: { name: 'Sugar refinery', price: 22 },
  oil_press: { name: 'Oil press', price: 18 },
  cannery: { name: 'Canning plant', price: 22 },
} as const;

type FactoryCode = keyof typeof factories;
type Input = 'rice' | 'milk' | 'cotton' | 'sugarcane' | 'soybean' | 'vegetables';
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
  can_vegetables: { factory: 'cannery', name: 'Can vegetables', inputs: { vegetables: 2 }, outputs: { canned_food: 2 }, seconds: 60, operatingCost: 1 },
} satisfies Record<string, Recipe>;

const prices = { packaged_rice: 9, husk: 1, cheese: 15, butter: 13, yogurt: 7, fabric: 12, sugar: 13, cooking_oil: 20, meal: 2, canned_food: 5 };
export const industryCodes = [...Object.keys(factories), ...Object.keys(recipes), ...Object.keys(prices)];
const queueLimit = 2;
const stockLimit = 40;

export type Industry = {
  owned: FactoryCode[];
  batches: { factory: FactoryCode; recipe: string; readyAt: string }[];
  stock: Record<string, number>;
};
export const industryExpression = `jsonb_build_object(
  'owned', COALESCE((SELECT jsonb_agg(factory_code ORDER BY factory_code) FROM farm_factories WHERE player_uid = player.uid), '[]'::jsonb),
  'batches', COALESCE((SELECT jsonb_agg(jsonb_build_object(
    'factory', factory_code, 'recipe', recipe_code,
    'readyAt', to_char(ready_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
    ORDER BY batch_id) FROM farm_factory_batches WHERE player_uid = player.uid), '[]'::jsonb),
  'stock', COALESCE((SELECT jsonb_object_agg(product_code, quantity) FROM farm_factory_stock
    WHERE player_uid = player.uid AND quantity > 0), '{}'::jsonb))`;

export function industryState(industry: Industry, unlocked: boolean) {
  return { ...industry, factories, recipes, prices, queueLimit, stockLimit, unlocked };
}

export type IndustryError = 'invalid_industry_code' | 'factory_requires_expansion' | 'factory_already_owned' |
  'factory_not_owned' | 'factory_queue_full' | 'factory_batch_not_ready' | 'factory_storage_full' |
  'factory_stock_empty' | 'insufficient_coins' | 'insufficient_crop';
type IndustryChange = { delta: number; reason?: 'factory_sale' | 'factory_build' | 'factory_operating_cost' };
const owns = <T extends object>(value: T, key: string): key is Extract<keyof T, string> => Object.hasOwn(value, key);

export async function applyIndustryAction(client: PoolClient, uid: string, action: IndustryAction,
  code: string, industry: Industry, unlocked: boolean, farm: Record<Input | 'coins', number>, now: Date): Promise<IndustryChange | IndustryError> {
  switch (action) {
    case 'build_factory': {
      if (!owns(factories, code)) return 'invalid_industry_code';
      if (!unlocked) return 'factory_requires_expansion';
      if (industry.owned.includes(code)) return 'factory_already_owned';
      const { price } = factories[code];
      if (farm.coins < price) return 'insufficient_coins';
      await client.query('INSERT INTO farm_factories (player_uid, factory_code) VALUES ($1, $2)', [uid, code]);
      return { delta: -price, reason: 'factory_build' };
    }
    case 'queue_factory_batch': {
      if (!owns(recipes, code)) return 'invalid_industry_code';
      const recipe: Recipe = recipes[code];
      if (!industry.owned.includes(recipe.factory)) return 'factory_not_owned';
      const queue = industry.batches.filter((batch) => batch.factory === recipe.factory);
      if (queue.length >= queueLimit) return 'factory_queue_full';
      const inputs = Object.entries(recipe.inputs) as [Input, number][];
      if (inputs.some(([input, count]) => farm[input] < count)) return 'insufficient_crop';
      if (farm.coins < recipe.operatingCost) return 'insufficient_coins';
      const startsAt = Math.max(now.getTime(), ...queue.map((batch) => Date.parse(batch.readyAt)));
      await client.query(`UPDATE starter_farms SET ${inputs.map(([input], index) => `${input} = ${input} - $${index + 2}`).join(', ')}
        WHERE player_uid = $1`, [uid, ...inputs.map(([, count]) => count)]);
      await client.query(`INSERT INTO farm_factory_batches (player_uid, factory_code, recipe_code, ready_at, outputs)
        VALUES ($1, $2, $3, $4, $5)`, [uid, recipe.factory, code, new Date(startsAt + recipe.seconds * 1000), recipe.outputs]);
      return { delta: -recipe.operatingCost, reason: 'factory_operating_cost' };
    }
    case 'collect_factory_batch': {
      if (!owns(factories, code)) return 'invalid_industry_code';
      if (!industry.owned.includes(code)) return 'factory_not_owned';
      const { rows: [batch] } = await client.query<{ batch_id: string; ready_at: Date; outputs: Record<string, number> }>(
        `SELECT batch_id, ready_at, outputs FROM farm_factory_batches WHERE player_uid = $1 AND factory_code = $2
         ORDER BY batch_id LIMIT 1`, [uid, code]);
      if (!batch || batch.ready_at > now) return 'factory_batch_not_ready';
      const total = (items: Record<string, number>) => Object.values(items).reduce((sum, amount) => sum + amount, 0);
      if (total(industry.stock) + total(batch.outputs) > stockLimit) return 'factory_storage_full';
      await client.query(`INSERT INTO farm_factory_stock (player_uid, product_code, quantity)
        SELECT $1, key, value::integer FROM jsonb_each_text($2::jsonb)
        ON CONFLICT (player_uid, product_code) DO UPDATE SET quantity = farm_factory_stock.quantity + EXCLUDED.quantity`,
      [uid, batch.outputs]);
      await client.query('DELETE FROM farm_factory_batches WHERE batch_id = $1', [batch.batch_id]);
      return { delta: 0 };
    }
    case 'sell_factory_product': {
      if (!owns(prices, code)) return 'invalid_industry_code';
      if (!industry.stock[code]) return 'factory_stock_empty';
      await client.query('UPDATE farm_factory_stock SET quantity = quantity - 1 WHERE player_uid = $1 AND product_code = $2', [uid, code]);
      return { delta: prices[code], reason: 'factory_sale' };
    }
  }
}
