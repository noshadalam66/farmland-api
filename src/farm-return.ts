import type { FarmState } from './farm.js';

export function farmReturnSummary(farm: FarmState) {
  const now = Date.parse(farm.serverTime);
  const ready = (value: string | undefined | null) => Boolean(value && Date.parse(value) <= now);
  const plots = [farm.plot, farm.expansion.plot];
  const crops = plots.filter((plot) => ready(plot?.readyAt) && !plot?.withered).length;
  const withered = plots.filter((plot) => plot?.withered).length;
  const treatablePlots = plots.filter((plot) => plot?.condition?.pestActive && !ready(plot.readyAt)).length;
  const animalProducts = farm.livestock.animals.filter((animal) => ready(animal.productReadyAt)).length;
  const breadBatches = [farm.bakery.readyAt, farm.bakery.queuedReadyAt].filter(ready).length;
  return {
    ...(ready(farm.coastal?.shellfishReadyAt) ? { shellfish: true } : {}),
    crops,
    withered,
    treatablePlots,
    offlineExpenses: 0,
    animalProducts,
    offspring: ready(farm.livestock.breeding?.readyAt),
    flour: ready(farm.mill.readyAt),
    breadBatches,
    factoryBatches: farm.industry?.batches.filter((batch) => !batch.pausedAt && ready(batch.readyAt)).length ?? 0,
    breadStorageFull: breadBatches > 0 && farm.inventory.bread >= farm.bakery.breadCapacity,
  };
}
