const levels = [
  [0, 'Beginner Farmer'],
  [12, 'Livestock Owner'],
  [30, 'Agricultural Entrepreneur'],
  [56, 'Farm Business Owner'],
  [96, 'Industrial Farmer'],
  [140, 'Village Developer'],
  [192, 'Town Mayor'],
  [252, 'City Builder'],
  [320, 'Regional Business Owner'],
  [400, 'Agricultural Empire'],
] as const;

const goals = [
  ['first_harvest', 'First harvest', 'farming', 1],
  ['field_work', 'Field work', 'farming', 10],
  ['animal_keeper', 'Animal keeper', 'livestock', 5],
  ['production_line', 'Production line', 'industry', 5],
  ['growing_town', 'Growing town', 'settlement', 5],
  ['trusted_supplier', 'Trusted supplier', 'trade', 5],
  ['land_explorer', 'Land explorer', 'exploration', 3],
  ['farm_steward', 'Farm steward', 'sustainability', 5],
] as const;

export type ProgressionTracks = Record<string, { events: number; xp: number }>;

export const progressionExpression = `COALESCE((
  SELECT jsonb_object_agg(track, jsonb_build_object('events', events, 'xp', xp))
  FROM farm_progression_tracks WHERE player_uid = player.uid
), '{}'::jsonb)`;

const unlocks = [
  { key: 'livestock', name: 'Livestock and breeding', level: 2 },
  { key: 'farm_tools', name: 'Tractor, irrigation and advanced crops', level: 3 },
  { key: 'farm_business', name: 'Dairy and wholesale', level: 4 },
  { key: 'industry', name: 'Advanced factories', level: 5 },
  { key: 'village', name: 'Settlement construction', level: 6 },
  { key: 'town', name: 'Town services', level: 7 },
  { key: 'city', name: 'City infrastructure and districts', level: 8 },
  { key: 'export', name: 'Export contracts', level: 9 },
] as const;

export function progressionUnlock(action: string, fields: { crop?: string | null; building?: string; industryCode?: string; orderKey?: string }) {
  if (action === 'buy_animal' || action === 'start_breeding') return 2;
  if (action === 'buy_tractor' || action === 'install_irrigation') return 3;
  if (['plant', 'plant_both', 'queue_crop'].includes(action) &&
      ['barley', 'soybean', 'cotton', 'sugarcane', 'fruit'].includes(fields.crop ?? '')) return 3;
  if (action === 'build_factory') return fields.industryCode === 'dairy' || fields.industryCode === 'rice_mill' ? 4 : 5;
  if (action === 'fulfil_town_order' || action === 'cancel_town_order') {
    if (fields.orderKey === 'export_clothing') return 9;
    if (fields.orderKey === 'wholesale_rice') return 4;
  }
  if (action === 'build_town') {
    if (['bridge', 'utility_hub', 'waste_center', 'apartment', 'logistics_yard'].includes(fields.building ?? '')) return 8;
    if (['school', 'clinic', 'hospital', 'college', 'water_tower', 'power_station', 'water_treatment', 'fire_station'].includes(fields.building ?? '')) return 7;
    return 6;
  }
  return 1;
}

export function seasonBounds(now: Date) {
  const firstMonth = Math.floor(now.getUTCMonth() / 3) * 3;
  const date = (month: number) => new Date(Date.UTC(now.getUTCFullYear(), month, 1)).toISOString().slice(0, 10);
  return { start: date(firstMonth), end: date(firstMonth + 3) };
}

export type SeasonalMetrics = { events: Record<string, number>; daily: Record<string, number>; weekly: Record<string, number>; dailyClaimed: boolean; weeklyClaimed: boolean; claimed: boolean };

export function seasonalExpression(start: string, end: string, now = 'statement_timestamp()') {
  const today = `(${now} AT TIME ZONE 'UTC')::date`;
  const week = `date_trunc('week', ${today}::timestamp)::date`;
  const counts = (from: string, until: string) => `COALESCE((SELECT jsonb_object_agg(track, total)
      FROM (SELECT track, sum(events) AS total FROM farm_progression_days
        WHERE player_uid = player.uid AND day >= ${from} AND day < ${until} GROUP BY track) AS totals), '{}'::jsonb)`;
  return `jsonb_build_object(
    'events', ${counts(start, end)},
    'daily', ${counts(today, today + ' + 1')},
    'weekly', ${counts(week, week + ' + 7')},
    'dailyClaimed', EXISTS (SELECT 1 FROM starter_farm_commands WHERE player_uid = player.uid
      AND action = 'claim_daily_quest' AND quest_period = ${today}),
    'weeklyClaimed', EXISTS (SELECT 1 FROM starter_farm_commands WHERE player_uid = player.uid
      AND action = 'claim_weekly_quest' AND quest_period = ${week}),
    'claimed', EXISTS (SELECT 1 FROM starter_farm_commands WHERE player_uid = player.uid AND progression_season = ${start})
  )`;
}

export const seasonReward = 24;
const seasonalGoals = [
  ['season_harvest', 'Harvest crops', 'farming', 12],
  ['season_care', 'Collect animal products or offspring', 'livestock', 6],
  ['season_production', 'Collect production batches', 'industry', 5],
] as const;

const dailyGoals = [
  ['daily_harvest', 'Harvest crops', 'farming', 3],
] as const;
const weeklyGoals = [
  ['weekly_harvest', 'Harvest crops', 'farming', 14],
  ['weekly_care', 'Collect animal products or offspring', 'livestock', 4],
  ['weekly_production', 'Collect production batches', 'industry', 4],
] as const;

function questProgress(goals: readonly (readonly [string, string, string, number])[], events: Record<string, number>) {
  return goals.map(([key, name, track, target]) => {
    const progress = Math.min(target, events[track] ?? 0);
    return { key, name, progress, target, completed: progress === target };
  });
}

function recurringQuest(now: Date, weekly: boolean, events: Record<string, number>, claimed: boolean) {
  const start = new Date(now);
  if (weekly) start.setUTCDate(start.getUTCDate() - (start.getUTCDay() + 6) % 7);
  const end = new Date(start);
  end.setUTCDate(end.getUTCDate() + (weekly ? 7 : 1));
  const goals = questProgress(weekly ? weeklyGoals : dailyGoals, events);
  return { start: start.toISOString().slice(0, 10), end: end.toISOString().slice(0, 10),
    goals, claimed, reward: weekly ? 20 : 5, canClaim: !claimed && goals.every((goal) => goal.completed) };
}

export function progressionState(tracks: ProgressionTracks, seasonal: SeasonalMetrics, now: Date, gated: boolean, prestige: number) {
  const xp = Object.values(tracks).reduce((sum, track) => sum + track.xp, 0);
  const index = levels.filter(([threshold]) => xp >= threshold).length - 1;
  const [levelStart, title] = levels[index];
  const seasonGoals = questProgress(seasonalGoals, seasonal.events);
  const prestigeAt = 400 + (prestige + 1) * 100;
  return {
    gated, prestige, prestigeAt, canPrestige: xp >= prestigeAt,
    unlocks: unlocks.map((offer) => ({ ...offer, unlocked: !gated || index + 1 >= offer.level })),
    daily: recurringQuest(now, false, seasonal.daily, seasonal.dailyClaimed),
    weekly: recurringQuest(now, true, seasonal.weekly, seasonal.weeklyClaimed),
    season: { ...seasonBounds(now), goals: seasonGoals, claimed: seasonal.claimed, reward: seasonReward,
      canClaim: !seasonal.claimed && seasonGoals.every((goal) => goal.completed) },
    level: index + 1, title, xp, levelStart,
    nextLevelAt: levels[index + 1]?.[0] ?? null,
    achievements: goals.map(([key, name, track, target]) => {
      const progress = Math.min(target, tracks[track]?.events ?? 0);
      return { key, name, target, progress, completed: progress === target };
    }),
  };
}
