import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import type { TerrainRegion } from './terrain-sources.js';

type RankedFarm = { rank: number; publicId: string; name: string; harvests: number; isYou: boolean };
type Leaderboard = {
  category: 'harvests';
  enabled: boolean;
  entries: RankedFarm[];
  yourRank: RankedFarm | null;
};

const scoreColumns = {
  empire: null,
  wealth: 'wealth',
  farming: 'farming',
  livestock: 'livestock',
  industry: 'industry',
  city: 'city',
  sustainability: 'sustainability',
} as const;
function empireScore(weights: string) {
  return `(farming * ${weights}[1] + livestock * ${weights}[2] + industry * ${weights}[3]
    + city * ${weights}[4] + sustainability * ${weights}[5]) / 100`;
}
export type EmpireCategory = keyof typeof scoreColumns;
const empireCategories = Object.keys(scoreColumns);
type RankedEmpire = { rank: number; publicId: string; name: string; score: number; isYou: boolean };

const periods = ['live', 'weekly', 'monthly', 'seasonal'] as const;
export type RankingPeriod = typeof periods[number];
const components = ['farming', 'livestock', 'industry', 'city', 'sustainability'] as const;
type ScoreComponent = { category: typeof components[number]; score: number; weight: number };
const equalWeights = [20, 20, 20, 20, 20];

export function parseLeaderboardWeights(raw: string | undefined): number[] {
  if (!raw) return [...equalWeights];
  const parts = raw.split(',').map((part) => part.trim());
  const weights = parts.map(Number);
  if (parts.length !== 5 || parts.some((part) => !/^\d{1,3}$/.test(part)) ||
      weights.some((weight) => weight < 0 || weight > 100) || weights.reduce((sum, weight) => sum + weight, 0) !== 100)
    throw new Error('LEADERBOARD_WEIGHTS must be five whole percentages adding to 100.');
  return weights;
}

export function periodDates(period: Exclude<RankingPeriod, 'live'>, anchor: Date) {
  const start = new Date(anchor);
  start.setUTCHours(0, 0, 0, 0);
  const end = new Date(start);
  if (period === 'weekly') {
    start.setUTCDate(start.getUTCDate() - (start.getUTCDay() + 6) % 7);
    end.setTime(start.getTime());
    end.setUTCDate(end.getUTCDate() + 7);
  } else {
    start.setUTCDate(1);
    if (period === 'seasonal') start.setUTCMonth(Math.floor(start.getUTCMonth() / 3) * 3);
    end.setTime(start.getTime());
    end.setUTCMonth(end.getUTCMonth() + (period === 'seasonal' ? 3 : 1));
  }
  return { from: start.toISOString().slice(0, 10), until: end.toISOString().slice(0, 10) };
}

// Match the terrain selector's catalog order and boundary rules.
function worldRegions(catalog: string) {
  return `SELECT world.player_uid, selected.region_id FROM world_requests AS world
    CROSS JOIN LATERAL (
      SELECT region->>'id' AS region_id FROM jsonb_array_elements(${catalog}::jsonb)
        WITH ORDINALITY AS catalog(region, position)
      WHERE world.latitude BETWEEN (region->'bounds'->>'south')::float8 AND (region->'bounds'->>'north')::float8
        AND world.longitude >= (region->'bounds'->>'west')::float8
        AND world.longitude < (region->'bounds'->>'east')::float8
      ORDER BY position LIMIT 1
    ) AS selected WHERE world.status = 'ready'`;
}

export class LeaderboardStore {
  private readonly regionCatalog: string;

  constructor(private readonly pool: Pool, private readonly weights = equalWeights, regions: TerrainRegion[] = []) {
    this.regionCatalog = JSON.stringify(regions.map(({ id, bounds }) => ({ id, bounds })));
  }

  async read(playerUid: string): Promise<Leaderboard> {
    const { rows: [board] } = await this.pool.query<{
      enabled: boolean;
      entries: RankedFarm[];
      your_rank: RankedFarm | null;
    }>(
      `WITH harvest_scores AS (
         SELECT preference.player_uid, preference.public_id,
           (SELECT COALESCE(sum(CASE WHEN action = 'harvest_both' THEN 2 ELSE 1 END), 0)
             FROM starter_farm_commands WHERE player_uid = preference.player_uid
               AND action IN ('harvest', 'harvest_both')) AS harvests
         FROM farm_leaderboard_preferences AS preference
         WHERE preference.enabled AND NOT EXISTS (SELECT 1 FROM farm_leaderboard_exclusions
           WHERE player_uid = preference.player_uid)
       ), ranked AS (
         SELECT player_uid, public_id, harvests, rank() OVER (ORDER BY harvests DESC) AS rank
         FROM harvest_scores WHERE harvests > 0
       ), entries AS (
         SELECT player_uid, rank, public_id, jsonb_build_object(
           'rank', rank, 'publicId', public_id, 'name', 'Farm ' || left(replace(public_id::text, '-', ''), 12),
           'harvests', harvests, 'isYou', player_uid = $1
         ) AS entry FROM ranked
       )
       SELECT COALESCE((SELECT enabled FROM farm_leaderboard_preferences WHERE player_uid = $1), false) AS enabled,
         COALESCE((
           SELECT jsonb_agg(entry ORDER BY rank, public_id)
           FROM (SELECT entry, rank, public_id FROM entries ORDER BY rank, public_id LIMIT 20) AS leaders
         ), '[]'::jsonb) AS entries,
         (SELECT entry FROM entries WHERE player_uid = $1) AS your_rank`,
      [playerUid],
    );
    return { category: 'harvests', enabled: board.enabled, entries: board.entries, yourRank: board.your_rank };
  }

  async publishToday(): Promise<void> {
    await this.pool.query(
      `WITH publication AS (
         INSERT INTO farm_leaderboard_publications(day, weights)
         VALUES ((statement_timestamp() AT TIME ZONE 'UTC')::date, $1::integer[])
         ON CONFLICT (day) DO NOTHING RETURNING day, weights
       )
       INSERT INTO farm_leaderboard_scores(day, category, player_uid, score, region_id)
       SELECT publication.day, category.name, source.player_uid, category.score, region.region_id
       FROM publication CROSS JOIN farm_empire_leaderboard_scores AS source
       LEFT JOIN (${worldRegions('$2')}) AS region ON region.player_uid = source.player_uid
       CROSS JOIN LATERAL (VALUES
         ('empire', ${empireScore('publication.weights')}), ('wealth', wealth), ('farming', farming), ('livestock', livestock),
         ('industry', industry), ('city', city), ('sustainability', sustainability)
       ) AS category(name, score)
       WHERE category.score > 0
         AND NOT EXISTS (SELECT 1 FROM farm_leaderboard_exclusions WHERE player_uid = source.player_uid)`,
      [this.weights, this.regionCatalog],
    );
  }

  async readEmpire(playerUid: string, category: EmpireCategory, period: RankingPeriod = 'live', anchor = new Date(), regional = false) {
    const bounds = period === 'live' ? null : periodDates(period, anchor);
    const scores = bounds
      ? `SELECT player_uid, score, region_id FROM farm_leaderboard_scores
         WHERE category = $3 AND day = (SELECT day FROM publication)`
      : `SELECT player_uid, ${scoreColumns[category] ?? empireScore('weights.value')} AS score, region_id
         FROM farm_empire_leaderboard_scores LEFT JOIN regions USING (player_uid)`;
    const componentScores = bounds
      ? `SELECT component.category, COALESCE(published.score, 0) AS score, component.weight, component.position
         FROM publication CROSS JOIN unnest($6::text[], publication.weights) WITH ORDINALITY
           AS component(category, weight, position)
         LEFT JOIN farm_leaderboard_scores AS published
           ON published.day = publication.day AND published.player_uid = $1 AND published.category = component.category`
      : `SELECT component.category, component.score, component.weight, component.position
         FROM farm_empire_leaderboard_scores AS source
         CROSS JOIN unnest($6::text[], ARRAY[farming, livestock, industry, city, sustainability], $2::integer[])
           WITH ORDINALITY AS component(category, score, weight, position)
         WHERE source.player_uid = $1`;
    const { rows: [board] } = await this.pool.query<{ enabled: boolean; entries: RankedEmpire[]; your_rank: RankedEmpire | null; snapshot_day: string | null; breakdown: ScoreComponent[] | null; region_id: string | null }>(
      `WITH publication AS (
         SELECT day, weights FROM farm_leaderboard_publications
         WHERE $3::text IS NOT NULL AND day >= $4::date AND day < $5::date ORDER BY day DESC LIMIT 1
       ), regions AS (${worldRegions('$7')}), viewer AS (
         SELECT region_id FROM regions WHERE player_uid = $1
       ), weights AS (SELECT $2::integer[] AS value), scores AS (
         SELECT selected.* FROM weights CROSS JOIN LATERAL (${scores}) AS selected
       ), ranked AS (
         SELECT scores.player_uid, public_id, score, rank() OVER (ORDER BY score DESC) AS rank
         FROM scores JOIN farm_leaderboard_preferences AS preference USING (player_uid)
         WHERE score > 0 AND preference.enabled
           AND (NOT $8::boolean OR scores.region_id = (SELECT region_id FROM viewer)) AND NOT EXISTS (
           SELECT 1 FROM farm_leaderboard_exclusions WHERE player_uid = scores.player_uid)
       ), entries AS (
         SELECT player_uid, rank, public_id, jsonb_build_object(
           'rank', rank, 'publicId', public_id, 'name', 'Farm ' || left(replace(public_id::text, '-', ''), 12),
           'score', score, 'isYou', player_uid = $1
         ) AS entry FROM ranked
       )
       SELECT COALESCE((SELECT enabled FROM farm_leaderboard_preferences WHERE player_uid = $1), false) AS enabled,
         COALESCE((SELECT jsonb_agg(entry ORDER BY rank, public_id)
           FROM (SELECT entry, rank, public_id FROM entries ORDER BY rank, public_id LIMIT 20) AS leaders), '[]'::jsonb) AS entries,
         (SELECT entry FROM entries WHERE player_uid = $1) AS your_rank,
         (SELECT day::text FROM publication) AS snapshot_day,
         CASE WHEN $8 THEN (SELECT region_id FROM viewer) END AS region_id,
         CASE WHEN $3 = 'empire' AND EXISTS (SELECT 1 FROM entries WHERE player_uid = $1) THEN (
           SELECT jsonb_agg(jsonb_build_object('category', category, 'score', score, 'weight', weight) ORDER BY position)
           FROM (${componentScores}) AS component_scores
         ) END AS breakdown`,
      [playerUid, this.weights, category, bounds?.from ?? null, bounds?.until ?? null, components, this.regionCatalog, regional],
    );
    return { category, period, scope: regional ? 'region' : 'global', regionId: board.region_id, snapshotDay: board.snapshot_day, enabled: board.enabled,
      entries: board.entries, yourRank: board.your_rank, breakdown: board.breakdown };
  }

  async report(playerUid: string, publicId: string, category: EmpireCategory | 'harvests') {
    const { rows: [result] } = await this.pool.query<{ accepted: boolean }>(
      `WITH target AS (
         SELECT preference.player_uid FROM farm_leaderboard_preferences AS preference
         WHERE public_id = $2 AND enabled AND preference.player_uid <> $1
       ), reporter AS (
         SELECT player_uid FROM starter_farms WHERE player_uid = $1
       ), saved AS (
         INSERT INTO farm_leaderboard_reports (reporter_uid, target_uid, category)
         SELECT reporter.player_uid, target.player_uid, $3 FROM reporter CROSS JOIN target
         ON CONFLICT DO NOTHING
       )
       SELECT EXISTS (SELECT 1 FROM reporter CROSS JOIN target) AS accepted`,
      [playerUid, publicId, category],
    );
    return result.accepted;
  }

  async setEnabled(playerUid: string, enabled: boolean): Promise<void> {
    await this.pool.query(
      `INSERT INTO farm_leaderboard_preferences (player_uid, enabled) VALUES ($1, $2)
       ON CONFLICT (player_uid) DO UPDATE SET enabled = EXCLUDED.enabled`,
      [playerUid, enabled],
    );
  }
}

export function startLeaderboardPublishing(store: Pick<LeaderboardStore, 'publishToday'>, onError: (error: unknown) => void) {
  let running: Promise<void> | undefined;
  const publish = () => {
    running ??= store.publishToday().catch(onError).finally(() => { running = undefined; });
  };
  const timer = setInterval(publish, 60_000);
  timer.unref();
  publish();
  return async () => {
    clearInterval(timer);
    await running;
  };
}

export type LeaderboardRoutes = Pick<LeaderboardStore, 'read' | 'readEmpire' | 'report' | 'setEnabled'>;

export function registerLeaderboardRoutes(api: FastifyInstance, store: LeaderboardRoutes) {
  api.get('/leaderboard/harvests', (request) => store.read(request.playerUid));
  api.get<{ Params: { category: EmpireCategory }; Querystring: { period?: RankingPeriod; date?: string; scope?: 'global' | 'region' } }>('/leaderboard/empires/:category', {
    schema: { params: { type: 'object', required: ['category'],
      properties: { category: { type: 'string', enum: empireCategories } } },
      querystring: { type: 'object', additionalProperties: false, properties: {
        scope: { type: 'string', enum: ['global', 'region'] },
        period: { type: 'string', enum: periods }, date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
      } },
    },
  }, (request, reply) => {
    const anchor = request.query.date ? new Date(`${request.query.date}T00:00:00Z`) : new Date();
    if (!Number.isFinite(anchor.getTime()) || (request.query.date && anchor.toISOString().slice(0, 10) !== request.query.date))
      return reply.code(400).send({ code: 'invalid_ranking_date' });
    return store.readEmpire(request.playerUid, request.params.category, request.query.period, anchor, request.query.scope === 'region');
  });
  api.post<{ Body: { publicId: string; category: EmpireCategory | 'harvests' } }>('/leaderboard/reports', {
    schema: { body: { type: 'object', additionalProperties: false, required: ['publicId', 'category'],
      properties: {
        publicId: { type: 'string', pattern: '^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$' },
        category: { type: 'string', enum: ['harvests', ...empireCategories] },
      },
    } },
  }, async (request, reply) => {
    if (!await store.report(request.playerUid, request.body.publicId, request.body.category))
      return reply.code(404).send({ code: 'ranking_report_target_unavailable' });
    return reply.code(204).send();
  });
  api.put<{ Body: { enabled: boolean } }>('/leaderboard/preferences', {
    schema: { body: {
      type: 'object',
      additionalProperties: false,
      required: ['enabled'],
      properties: { enabled: { type: 'boolean' } },
    } },
  }, async (request, reply) => {
    await store.setEnabled(request.playerUid, request.body.enabled);
    return reply.code(204).send();
  });
}
