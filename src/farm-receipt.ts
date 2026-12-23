import type { FarmCommand, FarmState } from './farm.js';

export function farmReceipt(uid: string, command: FarmCommand, response: FarmState, context: {
  crop: string | null;
  plot: string | null;
  animal: string | null;
  partner: string | null;
  parcel: string | null;
  budget: string | null;
  season: string | null;
  quest: string | null;
  building: string | null;
  network: string | null;
  open: boolean | null;
  layout?: string | null;
}) {
  return {
    player_uid: uid, command_id: command.commandId, action: command.action, expected_revision: command.expectedRevision,
    response, crop: context.crop, plot_id: context.plot, animal_species: command.species ?? null,
    animal_id: context.animal, partner_id: context.partner, building_kind: command.building ?? null,
    town_order_key: command.orderKey ?? null, town_order_date: command.orderDate ?? null, parcel_code: context.parcel,
    industry_code: command.industryCode ?? null, town_site: command.townSite ?? null, city_budget_period: context.budget,
    progression_season: context.season, quest_period: context.quest, town_building_id: context.building,
    town_zone: command.townZone ?? null, town_rotation: command.townRotation ?? 0,
    town_network_key: context.network, town_network_open: context.open,
    // Only layout commands carry this column, so other receipts match older databases.
    ...(context.layout ? { layout_request: context.layout } : {}),
  };
}

export type FarmReceipt = ReturnType<typeof farmReceipt>;
