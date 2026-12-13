export const townOrderKeys = ['wheat_supply', 'flour_supply', 'milk_supply', 'bread_supply', 'retail_yogurt', 'wholesale_rice', 'export_clothing'] as const;
export type TownOrderKey = typeof townOrderKeys[number];

export type TownOrderOutcome = TownOrderKey | `cancelled:${TownOrderKey}`;

type Demand = { networks?: { deliveryConnected: boolean }; residents: number; served?: { jobs: number }; wellbeing?: number; buildings?: { kind: string }[] };
type Channel = 'retail' | 'wholesale' | 'export';
type Offer = {
  item: string; quantity: number; reward: number; minimumResidents: number;
  channel: Channel; source: 'farm' | 'factory';
};

const offers = {
  wheat_supply: { channel: 'retail', source: 'farm', item: 'wheat', quantity: 2, reward: 8, minimumResidents: 2 },
  flour_supply: { channel: 'retail', source: 'farm', item: 'flour', quantity: 1, reward: 12, minimumResidents: 3 },
  bread_supply: { channel: 'retail', source: 'farm', item: 'bread', quantity: 1, reward: 30, minimumResidents: 5 },
  milk_supply: { channel: 'retail', source: 'farm', item: 'milk', quantity: 1, reward: 10, minimumResidents: 4 },
  retail_yogurt: { channel: 'retail', source: 'factory', item: 'yogurt', quantity: 2, reward: 18, minimumResidents: 4 },
  wholesale_rice: { channel: 'wholesale', source: 'factory', item: 'packaged_rice', quantity: 4, reward: 48, minimumResidents: 6 },
  export_clothing: { channel: 'export', source: 'factory', item: 'clothing', quantity: 2, reward: 76, minimumResidents: 8 },
} satisfies Record<TownOrderKey, Offer>;

export const utcOrderDate = (now: Date) => now.toISOString().slice(0, 10);

export function orderOutcomesExpression(date: 'statement_timestamp' | 'parameter') {
  const day = date === 'statement_timestamp' ? "(statement_timestamp() AT TIME ZONE 'UTC')::date" : '$2::date';
  return `COALESCE((
    SELECT jsonb_agg(CASE WHEN action = 'cancel_town_order' THEN 'cancelled:' || town_order_key ELSE town_order_key END)
    FROM starter_farm_commands
    WHERE player_uid = player.uid AND action IN ('fulfil_town_order', 'cancel_town_order') AND town_order_date = ${day}
  ), '[]'::jsonb)`;
}

function dailyOffer(key: TownOrderKey, now: Date, town: Demand) {
  const offer = offers[key];
  const weekend = now.getUTCDay() === 0 || now.getUTCDay() === 6;
  const retailBoost = key === 'retail_yogurt' && (town.wellbeing ?? 0) >= 65 ? 2 : 0;
  const jobs = town.served?.jobs ?? 0;
  const road = town.buildings?.some((building) => building.kind === 'road_extension') ?? false;
  const lockedReason = town.residents < offer.minimumResidents ? `Needs ${offer.minimumResidents} residents`
    : offer.channel !== 'retail' && town.networks?.deliveryConnected === false ? 'Restore the west delivery road'
    : offer.channel === 'wholesale' && jobs < 3 ? 'Needs 3 staffed jobs'
    : offer.channel === 'export' && !road ? 'Needs a road extension'
    : offer.channel === 'export' && jobs < 4 ? 'Needs 4 staffed jobs' : null;
  return { ...offer, unlocked: lockedReason === null, lockedReason,
    reward: offer.reward + (weekend ? Math.floor(offer.reward / 5) : 0) + retailBoost };

}

export function orderState(now: Date, town: Demand, outcomes: TownOrderOutcome[]) {
  return {
    date: utcOrderDate(now),
    offers: townOrderKeys.map((key) => ({
      key,
      ...dailyOffer(key, now, town),
      fulfilled: outcomes.includes(key),
      cancelled: outcomes.includes(`cancelled:${key}`),
    })),
  };
}

export type TownOrderError = 'town_order_expired' | 'town_order_locked' | 'town_order_fulfilled' | 'town_order_cancelled' | 'town_order_stock';

export function openTownOrder(key: TownOrderKey, date: string, now: Date, town: Demand,
  outcomes: TownOrderOutcome[]) {
  if (date !== utcOrderDate(now)) return 'town_order_expired';
  const offer = dailyOffer(key, now, town);
  if (!offer.unlocked) return 'town_order_locked';
  if (outcomes.includes(key)) return 'town_order_fulfilled';
  if (outcomes.includes(`cancelled:${key}`)) return 'town_order_cancelled';
  return offer;
}

export function planTownOrder(key: TownOrderKey, date: string, now: Date, town: Demand,
  outcomes: TownOrderOutcome[], inventory: Record<string, number>, factoryStock: Record<string, number>) {
  const offer = openTownOrder(key, date, now, town, outcomes);
  if (typeof offer === 'string') return offer;
  if (((offer.source === 'factory' ? factoryStock : inventory)[offer.item] ?? 0) < offer.quantity) return 'town_order_stock';
  return offer;
}
