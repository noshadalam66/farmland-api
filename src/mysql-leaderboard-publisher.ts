import type { Pool, RowDataPacket } from 'mysql2/promise';
import { parseLeaderboardWeights } from './leaderboard.js';
import type { TerrainRegion } from './terrain-sources.js';

export class MySqlLeaderboardPublisher {
  constructor(private readonly pool: Pool, private readonly weights = parseLeaderboardWeights(undefined),
    private readonly regions: TerrainRegion[] = []) {}

  async publishToday(): Promise<void> {
    const client = await this.pool.getConnection();
    try {
      await client.beginTransaction();
      const [[{ day }]] = await client.execute<(RowDataPacket & { day: string })[]>(
        "SELECT DATE_FORMAT(UTC_DATE(), '%Y-%m-%d') AS day");
      try {
        await client.execute('INSERT INTO farm_leaderboard_publications (day, weights) VALUES (?, ?)',
          [day, JSON.stringify(this.weights)]);
      } catch (error) {
        if ((error as { code?: string }).code !== 'ER_DUP_ENTRY') throw error;
        await client.rollback();
        return;
      }
      const regions = JSON.stringify(this.regions.map(({ id, bounds }) => ({ id, ...bounds })));
      await client.execute(
        `INSERT INTO farm_leaderboard_scores (day, category, player_uid, score, region_id)
         SELECT ?, entry.category, entry.player_uid, entry.score, entry.region_id
         FROM (
           SELECT category.name AS category, source.player_uid,
             CASE category.name
               WHEN 'empire' THEN (farming * ? + livestock * ? + industry * ? + city * ? + sustainability * ?) DIV 100
               WHEN 'wealth' THEN wealth WHEN 'farming' THEN farming WHEN 'livestock' THEN livestock
               WHEN 'industry' THEN industry WHEN 'city' THEN city WHEN 'sustainability' THEN sustainability
             END AS score,
             (SELECT region.id FROM JSON_TABLE(?, '$[*]' COLUMNS (
                position FOR ORDINALITY, id VARCHAR(191) PATH '$.id',
                south DOUBLE PATH '$.south', north DOUBLE PATH '$.north',
                west DOUBLE PATH '$.west', east DOUBLE PATH '$.east'
              )) AS region
              WHERE world.latitude BETWEEN region.south AND region.north
                AND world.longitude >= region.west AND world.longitude < region.east
              ORDER BY region.position LIMIT 1) AS region_id
           FROM farm_empire_leaderboard_scores AS source
           LEFT JOIN world_requests AS world ON world.player_uid = source.player_uid AND world.status = 'ready'
           CROSS JOIN (
             SELECT 'empire' AS name UNION ALL SELECT 'wealth' UNION ALL SELECT 'farming'
             UNION ALL SELECT 'livestock' UNION ALL SELECT 'industry' UNION ALL SELECT 'city'
             UNION ALL SELECT 'sustainability'
           ) AS category
           WHERE NOT EXISTS (SELECT 1 FROM farm_leaderboard_exclusions WHERE player_uid = source.player_uid)
         ) AS entry WHERE entry.score > 0`,
        [day, ...this.weights, regions],
      );
      await client.commit();
    } catch (error) {
      await client.rollback();
      throw error;
    } finally {
      client.release();
    }
  }
}
