const levels = [
  [0, 'Beginner Farmer'],
  [12, 'Livestock Owner'],
  [32, 'Agricultural Entrepreneur'],
  [60, 'Farm Business Owner'],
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

export function progressionState(tracks: ProgressionTracks) {
  const xp = Object.values(tracks).reduce((sum, track) => sum + track.xp, 0);
  const index = levels.filter(([threshold]) => xp >= threshold).length - 1;
  const [levelStart, title] = levels[index];
  return {
    level: index + 1, title, xp, levelStart,
    nextLevelAt: levels[index + 1]?.[0] ?? null,
    achievements: goals.map(([key, name, track, target]) => {
      const progress = Math.min(target, tracks[track]?.events ?? 0);
      return { key, name, target, progress, completed: progress === target };
    }),
  };
}
