export type EconomyMetrics = {
  periodEnd: string;
  periodStart: string;
  revenue: number;
  expenses: number;
  refunds: number;
  sold: Record<string, number>;
  history: { day: string; crop: string; units: number; revenue: number }[];
};

type TownDemand = { residents: number; served: { jobs: number; retail?: number }; wellbeing: number };

export function cropDemand(crop: string, town: TownDemand, specialties: readonly string[] = []) {
  const isFresh = crop === 'fruit' || crop === 'vegetables';
  return 4 + (specialties.includes(crop) ? 2 : 0) + Math.floor(town.residents / 6) +
    Math.floor(town.served.jobs / 4) + Math.floor((town.served.retail ?? 0) / 4) +
    Number(isFresh && town.wellbeing >= 65);
}

export function localCropPrices<Crop extends string>(
  base: Record<Crop, number>, current: Record<Crop, number>, metrics: EconomyMetrics | undefined,
  town: TownDemand, stock: Record<Crop, number>, now: Date, specialties: readonly string[] = [],
): Record<Crop, number> {
  const quotes = { ...current };
  if (!metrics) return quotes;
  const month = now.getUTCMonth();
  const seasonalProduce = month >= 5 && month <= 7;
  const established = town.residents >= 6;
  for (const crop of Object.keys(quotes) as Crop[]) {
    const isFresh = crop === 'fruit' || crop === 'vegetables';
    const demand = cropDemand(crop, town, specialties);
    const sold = metrics.sold[crop] ?? 0;
    const supplySurplus = stock[crop] >= demand * 3;
    const priority = established && sold < demand && !supplySurplus && (!isFresh || seasonalProduce);
    const saturation = sold >= demand ? Math.min(3, Math.floor(sold / demand)) : 0;
    const marketDelta = saturation > 0 ? -saturation : priority ? 1 : 0;
    const distance = Math.max(1, Math.ceil(base[crop] * 0.3));
    const lower = Math.max(1, base[crop] - distance);
    // Preserve the existing grade premium as part of the quote, within this bounded market range.
    quotes[crop] = Math.max(lower, Math.min(base[crop] + distance, current[crop] + marketDelta));
  }
  return quotes;
}

export function economyTotals(metrics: EconomyMetrics, inventoryValue: number, contracts: { reward: number; fulfilled: boolean; cancelled?: boolean; unlocked: boolean }[]) {
  const { periodStart, periodEnd, revenue, expenses, refunds } = metrics;
  const open = contracts.filter((offer) => offer.unlocked && !offer.fulfilled && !offer.cancelled);
  return {
    periodStart, periodEnd, revenue, expenses, refunds,
    netProfit: revenue - expenses + refunds,
    cashFlow: revenue - expenses + refunds,
    inventoryValue,
    openContracts: open.length,
    openContractValue: open.reduce((total, offer) => total + offer.reward, 0),
  };
}
