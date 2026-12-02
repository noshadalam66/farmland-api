import type { FarmState } from './farm.js';

export function farmReturnSummary(farm: FarmState) {
  const now = Date.parse(farm.serverTime);
  const ready = (value: string | undefined | null) => Boolean(value && Date.parse(value) <= now);
  const crops = [farm.plot, farm.expansion.plot].filter((plot) => ready(plot?.readyAt)).length;
  const animalProducts = farm.livestock.animals.filter((animal) => ready(animal.productReadyAt)).length;
  const breadBatches = [farm.bakery.readyAt, farm.bakery.queuedReadyAt].filter(ready).length;
  return {
    crops,
    animalProducts,
    offspring: ready(farm.livestock.breeding?.readyAt),
    flour: ready(farm.mill.readyAt),
    breadBatches,
    breadStorageFull: breadBatches > 0 && farm.inventory.bread >= farm.bakery.breadCapacity,
  };
}
