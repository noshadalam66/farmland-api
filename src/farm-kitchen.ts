import type { AnimalSpecies } from './livestock.js';

/**
 * The farm kitchen turns what the farm grows and the animals make into
 * products: cake from wheat, milk and eggs; thread from wool; cheese, butter
 * and yogurt from milk. The order board asks for farm goods and kitchen
 * products; delivering an order pays coins and a new order arrives a little
 * later.
 */

export const kitchenActions = ['buy_kitchen', 'cook', 'collect_kitchen'] as const;
export type KitchenAction = typeof kitchenActions[number];
export const orderActions = ['deliver_order', 'discard_order'] as const;
export type OrderAction = typeof orderActions[number];

/** Farm goods kept on the farm row, which the kitchen and orders draw from. */
export const farmGoods = ['wheat', 'corn', 'rice', 'milk', 'eggs', 'wool'] as const;
export type FarmGood = typeof farmGoods[number];

export const kitchenRecipes = {
  cake: { inputs: { wheat: 1, milk: 1, eggs: 1 }, seconds: 90 },
  thread: { inputs: { wool: 1 }, seconds: 60 },
  cheese: { inputs: { milk: 2 }, seconds: 80 },
  butter: { inputs: { milk: 2 }, seconds: 70 },
  yogurt: { inputs: { milk: 1 }, seconds: 50 },
} satisfies Record<string, { inputs: Partial<Record<FarmGood, number>>; seconds: number }>;
export type KitchenProduct = keyof typeof kitchenRecipes;
export const kitchenProducts = Object.keys(kitchenRecipes) as KitchenProduct[];

export const kitchenLimits = {
  price: 30,
  /** Level the kitchen opens at when progression gates are on. */
  level: 2,
  /** Dishes cooking or waiting to be collected at once. */
  slots: 3,
  /** Kitchen products kept at once. */
  storage: 30,
};

export const orderLimits = {
  /** Seconds until a new order arrives after one is delivered or discarded. */
  deliveredWait: 15,
  discardedWait: 60,
  /** Coins paid per unit of each good, before the order bonus. */
  values: { wheat: 2, corn: 2, rice: 2, milk: 5, eggs: 4, wool: 5, cake: 16, thread: 7, cheese: 13, butter: 12, yogurt: 7 } as
    Record<FarmGood | KitchenProduct, number>,
  bonusPercent: 30,
};

/** Orders on the board at once: 3 at level 1, one more every two levels, up to 6. */
export const orderSlots = (level: number) => Math.min(6, 3 + Math.floor(Math.max(1, level) / 2));

export type KitchenBatch = { recipe: KitchenProduct; readyAt: string };
export type Kitchen = { owned: boolean; batches: KitchenBatch[]; stock: Partial<Record<KitchenProduct, number>> };
export type FarmOrder = { id: number; items: Partial<Record<FarmGood | KitchenProduct, number>>; coins: number; arrivesAt: string | null };
export type OrderBoard = { next: number; orders: FarmOrder[] };

const parse = (raw: unknown): Record<string, unknown> => {
  let value = raw;
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { value = null; }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
};

const count = (value: unknown) => typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : 0;
const isProduct = (value: unknown): value is KitchenProduct => typeof value === 'string' && value in kitchenRecipes;
const isGood = (value: string): value is FarmGood | KitchenProduct => value in orderLimits.values;
const validTime = (value: unknown) => typeof value === 'string' && Number.isFinite(Date.parse(value));

export function readKitchen(raw: unknown): Kitchen {
  const source = parse(raw);
  const batches = Array.isArray(source.batches) ? source.batches.flatMap((batch) => {
    const entry = parse(batch);
    return isProduct(entry.recipe) && validTime(entry.readyAt) ? [{ recipe: entry.recipe, readyAt: entry.readyAt as string }] : [];
  }) : [];
  const stockSource = parse(source.stock);
  const stock: Kitchen['stock'] = {};
  for (const product of kitchenProducts) if (count(stockSource[product])) stock[product] = count(stockSource[product]);
  return { owned: source.owned === true, batches, stock };
}

/** The kitchen as the app sees it. */
export function kitchenState(kitchen: Kitchen) {
  return { ...kitchen, price: kitchenLimits.price, level: kitchenLimits.level, slots: kitchenLimits.slots,
    storage: kitchenLimits.storage, recipes: kitchenRecipes };
}

/** What the farm can make today: its crops, its animals' products, and the kitchen products those allow. */
export function orderPool(species: Iterable<AnimalSpecies | string>) {
  const owned = new Set(species);
  const goods: FarmGood[] = ['wheat', 'corn', 'rice'];
  if (owned.has('cow') || owned.has('goat') || owned.has('buffalo')) goods.push('milk');
  if (owned.has('chicken') || owned.has('duck')) goods.push('eggs');
  if (owned.has('sheep')) goods.push('wool');
  const products = kitchenProducts.filter((product) =>
    Object.keys(kitchenRecipes[product].inputs).every((input) => goods.includes(input as FarmGood)));
  return { goods, products };
}

/** A small seeded random number generator, so an order is the same each time it is read. */
function random(seed: string) {
  let state = 2166136261;
  for (let index = 0; index < seed.length; index++) state = Math.imul(state ^ seed.charCodeAt(index), 16777619);
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

export function makeOrder(id: number, seed: string, level: number, pool: ReturnType<typeof orderPool>,
  arrivesAt: string | null = null): FarmOrder {
  const next = random(`${seed}:${id}`);
  const pick = <Item>(list: readonly Item[]) => list[Math.floor(next() * list.length)];
  const kinds = Math.min(pool.goods.length + pool.products.length, 1 + (next() < .55 ? 1 : 0) + (level >= 4 && next() < .35 ? 1 : 0));
  const items: FarmOrder['items'] = {};
  // Most orders ask for something from the kitchen once the farm can make it.
  if (pool.products.length && next() < .65) items[pick(pool.products)] = 0;
  for (let tries = 0; Object.keys(items).length < kinds && tries < 20; tries++) {
    const all = [...pool.goods, ...pool.products];
    items[pick(all)] = 0;
  }
  let value = 0;
  for (const item of Object.keys(items) as (FarmGood | KitchenProduct)[]) {
    const quantity = isProduct(item) ? 1 + Math.floor(next() * (level >= 4 ? 3 : 2))
      : ['wheat', 'corn', 'rice'].includes(item) ? 2 + Math.floor(next() * 4)
      : 1 + Math.floor(next() * 3);
    items[item] = quantity;
    value += quantity * orderLimits.values[item];
  }
  return { id, items, coins: Math.ceil(value * (100 + orderLimits.bonusPercent) / 100), arrivesAt };
}

/** Reads the saved board and fills empty slots with new orders for the player's level. */
export function readOrders(raw: unknown, seed: string, level: number, pool: ReturnType<typeof orderPool>): OrderBoard {
  const source = parse(raw);
  const orders = Array.isArray(source.orders) ? source.orders.flatMap((saved) => {
    const entry = parse(saved);
    const items: FarmOrder['items'] = {};
    for (const [item, amount] of Object.entries(parse(entry.items))) if (isGood(item) && count(amount)) items[item] = count(amount);
    return count(entry.id) && Object.keys(items).length && count(entry.coins)
      ? [{ id: count(entry.id), items, coins: count(entry.coins), arrivesAt: validTime(entry.arrivesAt) ? entry.arrivesAt as string : null }]
      : [];
  }) : [];
  let next = Math.max(count(source.next), ...orders.map((order) => order.id + 1), 1);
  while (orders.length < orderSlots(level)) orders.push(makeOrder(next++, seed, level, pool));
  return { next, orders };
}

export type KitchenError = 'progression_locked' | 'insufficient_coins' | 'kitchen_owned' | 'kitchen_not_owned' |
  'kitchen_full' | 'kitchen_ingredients' | 'kitchen_nothing_ready' | 'kitchen_storage_full' |
  'order_not_found' | 'order_not_arrived' | 'order_stock';

export type KitchenCommand = { action: KitchenAction | OrderAction; kitchenRecipe?: string; orderId?: number };

/** The request stored with the command receipt, so a reused command id with other values is refused. */
export function kitchenRequest(command: KitchenCommand) {
  switch (command.action) {
    case 'cook': return `cook:${command.kitchenRecipe}`;
    case 'deliver_order': return `deliver:${command.orderId}`;
    case 'discard_order': return `discard:${command.orderId}`;
    default: return command.action;
  }
}

type Goods = Record<FarmGood, number>;

/**
 * Plans a kitchen or order command. Returns the new kitchen and board, the
 * change in each farm good (negative when used), and the coins paid or earned.
 */
export function applyKitchenCommand(command: KitchenCommand, context: {
  kitchen: Kitchen; orders: OrderBoard; goods: Goods; coins: number; level: number; gated: boolean;
  seed: string; pool: ReturnType<typeof orderPool>; now: Date;
}): { ok: true; kitchen: Kitchen; orders: OrderBoard; used: Partial<Goods>; coins: number;
    reason: 'kitchen_purchase' | 'farm_order' | null } | { ok: false; code: KitchenError } {
  const { now } = context;
  const kitchen: Kitchen = { owned: context.kitchen.owned, batches: [...context.kitchen.batches], stock: { ...context.kitchen.stock } };
  const orders: OrderBoard = { next: context.orders.next, orders: [...context.orders.orders] };
  const done = (used: Partial<Goods>, coins: number, reason: 'kitchen_purchase' | 'farm_order' | null) =>
    ({ ok: true as const, kitchen, orders, used, coins, reason });
  switch (command.action) {
    case 'buy_kitchen':
      if (kitchen.owned) return { ok: false, code: 'kitchen_owned' };
      if (context.gated && context.level < kitchenLimits.level) return { ok: false, code: 'progression_locked' };
      if (context.coins < kitchenLimits.price) return { ok: false, code: 'insufficient_coins' };
      kitchen.owned = true;
      return done({}, -kitchenLimits.price, 'kitchen_purchase');
    case 'cook': {
      if (!kitchen.owned) return { ok: false, code: 'kitchen_not_owned' };
      if (!isProduct(command.kitchenRecipe)) return { ok: false, code: 'kitchen_ingredients' };
      if (kitchen.batches.length >= kitchenLimits.slots) return { ok: false, code: 'kitchen_full' };
      const recipe = kitchenRecipes[command.kitchenRecipe];
      const used: Partial<Goods> = {};
      for (const [input, amount] of Object.entries(recipe.inputs) as [FarmGood, number][]) {
        if (context.goods[input] < amount) return { ok: false, code: 'kitchen_ingredients' };
        used[input] = -amount;
      }
      // The kitchen cooks one dish at a time; a queued dish starts when the one before it is done.
      const start = Math.max(now.getTime(), ...kitchen.batches.map((batch) => Date.parse(batch.readyAt)));
      kitchen.batches.push({ recipe: command.kitchenRecipe, readyAt: new Date(start + recipe.seconds * 1000).toISOString() });
      return done(used, 0, null);
    }
    case 'collect_kitchen': {
      if (!kitchen.owned) return { ok: false, code: 'kitchen_not_owned' };
      const ready = kitchen.batches.filter((batch) => Date.parse(batch.readyAt) <= now.getTime());
      if (!ready.length) return { ok: false, code: 'kitchen_nothing_ready' };
      const stored = Object.values(kitchen.stock).reduce((total, amount) => total + (amount ?? 0), 0);
      if (stored + ready.length > kitchenLimits.storage) return { ok: false, code: 'kitchen_storage_full' };
      for (const batch of ready) kitchen.stock[batch.recipe] = (kitchen.stock[batch.recipe] ?? 0) + 1;
      kitchen.batches = kitchen.batches.filter((batch) => !ready.includes(batch));
      return done({}, 0, null);
    }
    case 'deliver_order':
    case 'discard_order': {
      const index = orders.orders.findIndex((order) => order.id === command.orderId);
      if (index < 0) return { ok: false, code: 'order_not_found' };
      const order = orders.orders[index];
      if (order.arrivesAt && Date.parse(order.arrivesAt) > now.getTime()) return { ok: false, code: 'order_not_arrived' };
      const delivering = command.action === 'deliver_order';
      const used: Partial<Goods> = {};
      if (delivering) {
        for (const [item, amount] of Object.entries(order.items) as [FarmGood | KitchenProduct, number][]) {
          const have = isProduct(item) ? kitchen.stock[item] ?? 0 : context.goods[item];
          if (have < amount) return { ok: false, code: 'order_stock' };
          if (isProduct(item)) {
            kitchen.stock[item] = have - amount;
            if (!kitchen.stock[item]) delete kitchen.stock[item];
          } else used[item] = -amount;
        }
      }
      const wait = delivering ? orderLimits.deliveredWait : orderLimits.discardedWait;
      orders.orders[index] = makeOrder(orders.next, context.seed, context.level, context.pool,
        new Date(now.getTime() + wait * 1000).toISOString());
      orders.next += 1;
      return done(used, delivering ? order.coins : 0, delivering ? 'farm_order' : null);
    }
  }
}
