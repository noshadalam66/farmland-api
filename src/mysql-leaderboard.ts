import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { parseLeaderboardWeights, periodDates, type EmpireCategory, type RankingPeriod } from './leaderboard.js';
import { MySqlLeaderboardPublisher } from './mysql-leaderboard-publisher.js';
import type { TerrainRegion } from './terrain-sources.js';

const components = ['farming', 'livestock', 'industry', 'city', 'sustainability'] as const;
const scoreColumns = ['wealth', ...components] as const;
type Component = typeof components[number];
type RankRow = RowDataPacket & { player_uid: string; public_id: string; score: number; rank: number };
type Publication = RowDataPacket & { day: string; weights: string | number[] };
type ScoreRow = RowDataPacket & Record<Component, number>;

function publicEntry(row: RankRow, uid: string) {
  return {
    rank: Number(row.rank), publicId: row.public_id,
    name: `Farm ${row.public_id.replaceAll('-', '').slice(0, 12)}`, isYou: row.player_uid === uid,
  };
}

async function readRanks(client: PoolConnection, scores: string, values: unknown[], uid: string) {
  const [rows] = await client.query<RankRow[]>(
    `WITH scores AS (${scores}), ranked AS (
      SELECT scores.player_uid, preference.public_id, scores.score,
        RANK() OVER (ORDER BY score DESC) AS rank,
        ROW_NUMBER() OVER (ORDER BY score DESC, preference.public_id) AS position
      FROM scores JOIN farm_leaderboard_preferences AS preference USING (player_uid)
      WHERE scores.score > 0 AND preference.enabled AND NOT EXISTS (
        SELECT 1 FROM farm_leaderboard_exclusions AS exclusion WHERE exclusion.player_uid = scores.player_uid
      )
    )
    SELECT player_uid, public_id, score, rank FROM ranked
    WHERE position <= 20 OR player_uid = ? ORDER BY position`, [...values, uid]);
  return { entries: rows.slice(0, 20), own: rows.find((row) => row.player_uid === uid) };
}

export class MySqlLeaderboardStore extends MySqlLeaderboardPublisher {
  private readonly catalog: string;

  constructor(private readonly database: Pool,
    private readonly liveWeights = parseLeaderboardWeights(undefined), regions: TerrainRegion[] = []) {
    super(database, liveWeights, regions);
    this.catalog = JSON.stringify(regions.map(({ id, bounds }) => ({ id, ...bounds })));
  }

  private async readSnapshot<T>(read: (client: PoolConnection) => Promise<T>): Promise<T> {
    const client = await this.database.getConnection();
    try {
      await client.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');
      const result = await read(client);
      await client.commit();
      return result;
    } catch (error) {
      await client.rollback();
      throw error;
    } finally {
      client.release();
    }
  }

  private async enabled(client: PoolConnection, uid: string) {
    const [[row]] = await client.execute<(RowDataPacket & { enabled: number })[]>(
      'SELECT enabled FROM farm_leaderboard_preferences WHERE player_uid = ?', [uid]);
    return Boolean(row?.enabled);
  }

  async read(uid: string) {
    return this.readSnapshot(async (client) => {
      const ranked = await readRanks(client, `SELECT player_uid,
        SUM(CASE action WHEN 'harvest_both' THEN 2 ELSE 1 END) AS score
        FROM starter_farm_commands WHERE action IN ('harvest', 'harvest_both') GROUP BY player_uid`, [], uid);
      const entry = (row: RankRow) => ({ ...publicEntry(row, uid), harvests: Number(row.score) });
      return { category: 'harvests' as const, enabled: await this.enabled(client, uid),
        entries: ranked.entries.map(entry), yourRank: ranked.own ? entry(ranked.own) : null };
    });
  }

  async readEmpire(uid: string, category: EmpireCategory, period: RankingPeriod = 'live',
    anchor = new Date(), regional = false) {
    return this.readSnapshot(async (client) => {
      const regionLookup = `SELECT region.id FROM JSON_TABLE(?, '$[*]' COLUMNS (
        ordinal FOR ORDINALITY, id VARCHAR(191) PATH '$.id',
        south DOUBLE PATH '$.south', north DOUBLE PATH '$.north',
        west DOUBLE PATH '$.west', east DOUBLE PATH '$.east'
      )) AS region WHERE world.latitude BETWEEN region.south AND region.north
        AND world.longitude >= region.west AND world.longitude < region.east ORDER BY ordinal LIMIT 1`;
      const [[viewer]] = regional ? await client.query<(RowDataPacket & { region_id: string | null })[]>(
        `SELECT (${regionLookup}) AS region_id FROM world_requests AS world
         WHERE world.player_uid = ? AND world.status = 'ready'`, [this.catalog, uid]) : [[]];
      const regionId = viewer?.region_id ?? null;
      const bounds = period === 'live' ? null : periodDates(period, anchor);
      const [[publication]] = bounds ? await client.execute<Publication[]>(
        `SELECT DATE_FORMAT(day, '%Y-%m-%d') AS day, weights FROM farm_leaderboard_publications
         WHERE day >= ? AND day < ? ORDER BY day DESC LIMIT 1`, [bounds.from, bounds.until]) : [[]];
      const enabled = await this.enabled(client, uid);
      const board = { category, period, scope: regional ? 'region' : 'global',
        regionId, snapshotDay: publication?.day ?? null, enabled };
      if ((regional && !regionId) || (bounds && !publication)) {
        return { ...board, entries: [], yourRank: null, breakdown: null };
      }
      const weights = publication
        ? (typeof publication.weights === 'string' ? JSON.parse(publication.weights) as number[] : publication.weights)
        : this.liveWeights;
      const column = scoreColumns.find((name) => name === category);
      const score = column ?? '(farming * ? + livestock * ? + industry * ? + city * ? + sustainability * ?) DIV 100';
      const liveScores = regional ? `SELECT player_uid, score FROM (
        SELECT source.player_uid, ${score} AS score, (${regionLookup}) AS region_id
        FROM farm_empire_leaderboard_scores AS source JOIN world_requests AS world USING (player_uid)
        WHERE world.status = 'ready'
      ) AS live WHERE region_id = ?` : `SELECT player_uid, ${score} AS score FROM farm_empire_leaderboard_scores`;
      const ranked = publication
        ? await readRanks(client, `SELECT player_uid, score FROM farm_leaderboard_scores
           WHERE day = ? AND category = ?${regional ? ' AND region_id = ?' : ''}`,
          [publication.day, category, ...(regional ? [regionId] : [])], uid)
        : await readRanks(client, liveScores, [...(column ? [] : weights), ...(regional ? [this.catalog, regionId] : [])], uid);
      let breakdown: { category: Component; score: number; weight: number }[] | null = null;
      if (category === 'empire' && ranked.own) {
        const [[source]] = publication ? await client.execute<ScoreRow[]>(
          `SELECT ${components.map((name) => `MAX(CASE WHEN category = '${name}' THEN score ELSE 0 END) AS ${name}`).join(', ')}
           FROM farm_leaderboard_scores WHERE day = ? AND player_uid = ?`, [publication.day, uid])
          : await client.execute<ScoreRow[]>(
            `SELECT ${components.join(', ')} FROM farm_empire_leaderboard_scores WHERE player_uid = ?`, [uid]);
        breakdown = components.map((name, index) => ({
          category: name, score: Number(source?.[name] ?? 0), weight: weights[index],
        }));
      }
      const entry = (row: RankRow) => ({ ...publicEntry(row, uid), score: Number(row.score) });
      return { ...board, entries: ranked.entries.map(entry), yourRank: ranked.own ? entry(ranked.own) : null, breakdown };
    });
  }

  async setEnabled(uid: string, enabled: boolean) {
    await this.database.execute(
      'INSERT INTO farm_leaderboard_preferences (player_uid, enabled) VALUES (?, ?) ON DUPLICATE KEY UPDATE enabled = ?',
      [uid, enabled, enabled],
    );
  }

  async report(uid: string, publicId: string, category: EmpireCategory | 'harvests') {
    const [result] = await this.database.execute<ResultSetHeader>(
      `INSERT INTO farm_leaderboard_reports (reporter_uid, target_uid, category)
       SELECT farm.player_uid, target.player_uid, ? FROM starter_farms AS farm
       JOIN farm_leaderboard_preferences AS target ON target.public_id = ? AND target.enabled
       WHERE farm.player_uid = ? AND target.player_uid <> farm.player_uid
       ON DUPLICATE KEY UPDATE reporter_uid = farm_leaderboard_reports.reporter_uid`, [category, publicId, uid]);
    return result.affectedRows > 0;
  }
}
