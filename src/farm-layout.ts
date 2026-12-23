import type { PlotId } from './farm.js';

/** Things a player can move around the farm scene. */
export const layoutItems = ['starter', 'expansion', 'pasture', 'mill', 'bakery', 'factories', 'kitchen'] as const;
export type LayoutItem = typeof layoutItems[number];

/** Things that can be surrounded by a wooden fence. */
export const fenceItems = ['starter', 'expansion', 'pasture'] as const;
export type FenceItem = typeof fenceItems[number];

export const layoutActions = ['shape_field', 'place_farm_item', 'build_fence'] as const;
export type LayoutAction = typeof layoutActions[number];

export const layoutLimits = {
  /** Largest field, in blocks, for levels 1, 2, 3 ... The last entry applies to every later level. */
  blocksByLevel: [100, 150, 200, 300, 400],
  minSide: 4,
  maxSide: 20,
  /** Coins for each block beyond the largest size the field has had. */
  blockPrice: 2,
  fenceLevel: 2,
  fencePrices: { starter: 20, expansion: 20, pasture: 15 } satisfies Record<FenceItem, number>,
  /** Places are thousandths of the farm scene's width and height, kept on the open meadow. */
  area: { minX: 60, maxX: 940, minY: 380, maxY: 950 },
  seaTradeLevel: 6,
};

type FieldShape = { cols: number; rows: number; paidBlocks: number };
type Place = { x: number; y: number };
export type FarmLayout = {
  fields: Record<PlotId, FieldShape>;
  places: Record<LayoutItem, Place>;
  fences: FenceItem[];
};

const defaultField = (): FieldShape => ({ cols: 10, rows: 10, paidBlocks: 100 });
export const defaultPlaces: Record<LayoutItem, Place> = {
  starter: { x: 500, y: 660 }, expansion: { x: 740, y: 830 }, pasture: { x: 240, y: 900 },
  mill: { x: 660, y: 470 }, bakery: { x: 380, y: 480 }, factories: { x: 800, y: 560 }, kitchen: { x: 520, y: 500 },
};

const whole = (value: unknown, min: number, max: number) =>
  typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : null;

/** Reads the stored layout, keeping valid saved values and filling in the defaults. */
export function readLayout(raw: unknown): FarmLayout {
  let stored: unknown = raw;
  if (typeof stored === 'string') {
    try { stored = JSON.parse(stored); } catch { stored = null; }
  }
  const source = stored && typeof stored === 'object' ? stored as Record<string, unknown> : {};
  const fieldsSource = (source.fields ?? {}) as Record<string, Record<string, unknown> | undefined>;
  const placesSource = (source.places ?? {}) as Record<string, Record<string, unknown> | undefined>;
  const fields = {} as Record<PlotId, FieldShape>;
  for (const plot of ['starter', 'expansion'] as const) {
    const saved = fieldsSource[plot];
    const cols = whole(saved?.cols, layoutLimits.minSide, layoutLimits.maxSide);
    const rows = whole(saved?.rows, layoutLimits.minSide, layoutLimits.maxSide);
    const paid = whole(saved?.paidBlocks, 100, layoutLimits.maxSide ** 2);
    fields[plot] = cols && rows ? { cols, rows, paidBlocks: Math.max(paid ?? 100, cols * rows) } : defaultField();
  }
  const places = {} as Record<LayoutItem, Place>;
  for (const item of layoutItems) {
    const x = whole(placesSource[item]?.x, layoutLimits.area.minX, layoutLimits.area.maxX);
    const y = whole(placesSource[item]?.y, layoutLimits.area.minY, layoutLimits.area.maxY);
    places[item] = x !== null && y !== null ? { x, y } : { ...defaultPlaces[item] };
  }
  const fences = Array.isArray(source.fences)
    ? fenceItems.filter((item) => (source.fences as unknown[]).includes(item)) : [];
  return { fields, places, fences };
}

export const fieldBlocks = (layout: FarmLayout, plot: PlotId) =>
  layout.fields[plot].cols * layout.fields[plot].rows;

/** The harvest for a standard 10 x 10 field, scaled to the field's blocks. */
export const scaleHarvest = (amount: number, blocks: number) =>
  Math.max(1, Math.round(amount * blocks / 100));

export function maxBlocks(level: number, gated: boolean) {
  const table = layoutLimits.blocksByLevel;
  return gated ? table[Math.min(table.length, Math.max(1, level)) - 1] : table[table.length - 1];
}

/** The layout as the app sees it, with the limits that apply at the player's level. */
export function layoutState(layout: FarmLayout) {
  return {
    fields: Object.fromEntries((['starter', 'expansion'] as const).map((plot) => [plot, {
      cols: layout.fields[plot].cols, rows: layout.fields[plot].rows,
      blocks: fieldBlocks(layout, plot), paidBlocks: layout.fields[plot].paidBlocks,
    }])) as Record<PlotId, { cols: number; rows: number; blocks: number; paidBlocks: number }>,
    places: layout.places,
    fences: layout.fences,
    limits: layoutLimits,
  };
}

export type LayoutCommand = {
  action: LayoutAction;
  plotId?: PlotId;
  fieldCols?: number;
  fieldRows?: number;
  farmItem?: LayoutItem;
  placeX?: number;
  placeY?: number;
};

export type LayoutError = 'progression_locked' | 'parcel_not_owned' | 'field_in_use' | 'field_too_large' |
  'fence_built' | 'insufficient_coins' | 'invalid_layout';

/** The request stored with the command receipt, so a reused command id with other values is refused. */
export function layoutRequest(command: LayoutCommand) {
  switch (command.action) {
    case 'shape_field': return `${command.plotId ?? 'starter'}:${command.fieldCols}x${command.fieldRows}`;
    case 'place_farm_item': return `${command.farmItem}@${command.placeX},${command.placeY}`;
    case 'build_fence': return `fence:${command.farmItem}`;
  }
}

export function applyLayoutCommand(layout: FarmLayout, command: LayoutCommand, context: {
  level: number; gated: boolean; coins: number; expansionOwned: boolean;
  planted: Record<PlotId, boolean>;
}): { ok: true; layout: FarmLayout; cost: number; reason: 'field_expansion' | 'fence_purchase' | null } |
  { ok: false; code: LayoutError } {
  const next: FarmLayout = {
    fields: { starter: { ...layout.fields.starter }, expansion: { ...layout.fields.expansion } },
    places: { ...layout.places }, fences: [...layout.fences],
  };
  switch (command.action) {
    case 'shape_field': {
      const plot = command.plotId ?? 'starter';
      if (plot === 'expansion' && !context.expansionOwned) return { ok: false, code: 'parcel_not_owned' };
      const cols = whole(command.fieldCols, layoutLimits.minSide, layoutLimits.maxSide);
      const rows = whole(command.fieldRows, layoutLimits.minSide, layoutLimits.maxSide);
      if (cols === null || rows === null) return { ok: false, code: 'invalid_layout' };
      if (context.planted[plot]) return { ok: false, code: 'field_in_use' };
      const blocks = cols * rows;
      if (blocks > maxBlocks(context.level, context.gated)) return { ok: false, code: 'field_too_large' };
      const field = next.fields[plot];
      const cost = Math.max(0, blocks - field.paidBlocks) * layoutLimits.blockPrice;
      if (cost > context.coins) return { ok: false, code: 'insufficient_coins' };
      next.fields[plot] = { cols, rows, paidBlocks: Math.max(field.paidBlocks, blocks) };
      return { ok: true, layout: next, cost, reason: cost > 0 ? 'field_expansion' : null };
    }
    case 'place_farm_item': {
      const item = command.farmItem;
      if (!item || !layoutItems.includes(item)) return { ok: false, code: 'invalid_layout' };
      if (item === 'expansion' && !context.expansionOwned) return { ok: false, code: 'parcel_not_owned' };
      const { minX, maxX, minY, maxY } = layoutLimits.area;
      const x = whole(command.placeX, minX, maxX), y = whole(command.placeY, minY, maxY);
      if (x === null || y === null) return { ok: false, code: 'invalid_layout' };
      next.places[item] = { x, y };
      return { ok: true, layout: next, cost: 0, reason: null };
    }
    case 'build_fence': {
      const item = command.farmItem as FenceItem | undefined;
      if (!item || !fenceItems.includes(item)) return { ok: false, code: 'invalid_layout' };
      if (context.gated && context.level < layoutLimits.fenceLevel) return { ok: false, code: 'progression_locked' };
      if (item === 'expansion' && !context.expansionOwned) return { ok: false, code: 'parcel_not_owned' };
      if (next.fences.includes(item)) return { ok: false, code: 'fence_built' };
      const cost = layoutLimits.fencePrices[item];
      if (cost > context.coins) return { ok: false, code: 'insufficient_coins' };
      next.fences.push(item);
      return { ok: true, layout: next, cost, reason: 'fence_purchase' };
    }
  }
}
