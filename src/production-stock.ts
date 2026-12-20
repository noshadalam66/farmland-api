import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import type { Crop, PlotId } from './farm.js';

export const materialPrices = { timber: 2, stone: 2, brick: 3 } as const;
export type Material = keyof typeof materialPrices;
export type SupplyCode = Crop | Material;
export const maximumPurchase = 99;
export const maximumStock = 9999;

export function isMaterial(code: SupplyCode): code is Material {
  return Object.hasOwn(materialPrices, code);
}

export function constructionMaterials(zone: string): Partial<Record<Material, number>> {
  switch (zone) {
    case 'residential': return { timber: 2 };
    case 'industrial':
    case 'infrastructure': return { stone: 2 };
    case 'recreation': return { timber: 1, stone: 1 };
    default: return { brick: 2 };
  }
}

export class ProductionStock {
  private readonly changed = new Set<SupplyCode>();
  private readonly changedPlots = new Set<PlotId>();

  private constructor(
    private readonly stock: Map<SupplyCode, number>,
    private readonly reserved: Map<PlotId, Crop>,
  ) {}

  static async load(client: PoolConnection, uid: string) {
    const [stock] = await client.execute<(RowDataPacket & { supply_code: SupplyCode; quantity: number })[]>(
      'SELECT supply_code, quantity FROM farm_production_stock WHERE player_uid = ?', [uid]);
    const [reserved] = await client.execute<(RowDataPacket & { plot_id: PlotId; crop: Crop })[]>(
      'SELECT plot_id, crop FROM farm_queued_seed_stock WHERE player_uid = ?', [uid]);
    return new ProductionStock(
      new Map(stock.map((row) => [row.supply_code, row.quantity])),
      new Map(reserved.map((row) => [row.plot_id, row.crop])),
    );
  }

  count(code: SupplyCode) { return this.stock.get(code) ?? 0; }

  canBuy(code: SupplyCode, quantity: number) {
    const heldForQueues = [...this.reserved.values()].filter((seed) => seed === code).length;
    return this.count(code) + heldForQueues + quantity <= maximumStock;
  }

  add(code: SupplyCode, quantity: number) {
    if (!quantity) return;
    this.stock.set(code, this.count(code) + quantity);
    this.changed.add(code);
  }

  consume(code: SupplyCode, quantity: number) {
    const used = Math.min(quantity, this.count(code));
    this.add(code, -used);
    return quantity - used;
  }

  queue(plot: PlotId, crop: Crop) {
    if (this.consume(crop, 1)) return false;
    this.reserved.set(plot, crop);
    this.changedPlots.add(plot);
    return true;
  }

  releaseQueue(plot: PlotId, refund: boolean) {
    const seed = this.reserved.get(plot);
    if (seed == null) return;
    if (refund) this.add(seed, 1);
    this.reserved.delete(plot);
    this.changedPlots.add(plot);
  }

  constructionQuote(zone: string, cataloguePrice: number) {
    const required = constructionMaterials(zone);
    let coins = cataloguePrice;
    for (const [code, quantity] of Object.entries(required) as [Material, number][]) {
      coins -= Math.min(quantity, this.count(code)) * materialPrices[code];
    }
    return { required, coins };
  }

  useConstructionMaterials(required: Partial<Record<Material, number>>) {
    for (const [code, quantity] of Object.entries(required) as [Material, number][]) {
      this.consume(code, quantity);
    }
  }

  details() {
    return {
      seeds: Object.fromEntries([...this.stock].filter(([code, quantity]) => !isMaterial(code) && quantity > 0)),
      materials: Object.fromEntries([...this.stock].filter(([code, quantity]) => isMaterial(code) && quantity > 0)),
      reservedSeeds: Object.fromEntries(this.reserved),
    };
  }

  async save(client: PoolConnection, uid: string) {
    for (const code of this.changed) {
      const quantity = this.count(code);
      if (quantity === 0) {
        await client.execute('DELETE FROM farm_production_stock WHERE player_uid = ? AND supply_code = ?', [uid, code]);
      } else {
        await client.execute(
          `INSERT INTO farm_production_stock (player_uid, supply_code, quantity)
           VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE quantity = ?`, [uid, code, quantity, quantity]);
      }
    }
    for (const plot of this.changedPlots) {
      const crop = this.reserved.get(plot);
      if (crop == null) {
        await client.execute('DELETE FROM farm_queued_seed_stock WHERE player_uid = ? AND plot_id = ?', [uid, plot]);
      } else {
        await client.execute(
          `INSERT INTO farm_queued_seed_stock (player_uid, plot_id, crop)
           VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE crop = ?`, [uid, plot, crop, crop]);
      }
    }
  }
}
