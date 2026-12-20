import type { FastifyInstance } from 'fastify';
import type { Pool, RowDataPacket } from 'mysql2/promise';

type Registration = RowDataPacket & { farmId: string; farmName: string };
type Rank = RowDataPacket & {
  farmId: string; farmName: string; rank: number; playerUid: string; avatarPublicId: string | null;
  farms: number; fields: number; homes: number; hospitals: number; parks: number; buildings: number;
};

export class FarmRegistrationStore {
  constructor(private readonly pool: Pool) {}

  async read(uid: string) {
    const [[registration]] = await this.pool.execute<Registration[]>(
      `SELECT registration.farm_id AS farmId, profile.farm_name AS farmName
       FROM farm_registrations AS registration JOIN player_profiles AS profile USING (player_uid)
       WHERE registration.player_uid = ?`, [uid]);
    return registration;
  }

  async register(uid: string, farmName: string, farmId: string) {
    const client = await this.pool.getConnection();
    try {
      await client.beginTransaction();
      // Share the account erasure lock before touching profile rows.
      await client.execute('CALL lock_live_account(?)', [uid]);
      const [[existing]] = await client.execute<Registration[]>(
        `SELECT registration.farm_id AS farmId, profile.farm_name AS farmName
         FROM farm_registrations AS registration JOIN player_profiles AS profile USING (player_uid)
         WHERE registration.player_uid = ? FOR UPDATE`, [uid]);
      if (existing) {
        await client.commit();
        return { farmId: existing.farmId, farmName: existing.farmName };
      }
      await client.execute(
        `INSERT INTO player_profiles (player_uid, display_name, farm_name) VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE farm_name = ?, revision = revision + 1, updated_at = UTC_TIMESTAMP(6)`,
        [uid, [...farmId].slice(0, 32).join(''), farmName, farmName]);
      await client.execute('INSERT INTO farm_registrations (farm_id, player_uid) VALUES (?, ?)', [farmId, uid]);
      await client.commit();
      return { farmId, farmName };
    } catch (error) {
      await client.rollback();
      if ((error as { code?: string }).code === 'ER_DUP_ENTRY') return undefined;
      throw error;
    } finally {
      client.release();
    }
  }

  async rankings(uid: string) {
    const [rows] = await this.pool.execute<Rank[]>(
      `WITH town AS (
         SELECT player_uid, COUNT(*) AS buildings,
           SUM(kind IN ('cottage', 'rowhouse', 'apartment')) AS homes,
           SUM(kind = 'hospital') AS hospitals, SUM(kind = 'park') AS parks
         FROM farm_town_buildings GROUP BY player_uid
       ), parcels AS (
         SELECT world.player_uid, COUNT(*) AS fields
         FROM farm_world_parcels AS parcel JOIN world_requests AS world USING (world_id)
         GROUP BY world.player_uid
       ), sizes AS (
         SELECT registration.player_uid AS playerUid, registration.farm_id AS farmId,
           profile.farm_name AS farmName,
           CASE WHEN farm.player_uid IS NOT NULL AND farm.starter_parcel_owned THEN 1 ELSE 0 END AS farms,
           COALESCE(farm.starter_parcel_owned, 0) + (expansion.player_uid IS NOT NULL) + COALESCE(parcels.fields, 0) AS fields,
           COALESCE(town.homes, 0) AS homes, COALESCE(town.hospitals, 0) AS hospitals,
           COALESCE(town.parks, 0) AS parks, COALESCE(town.buildings, 0) AS buildings
         FROM farm_registrations AS registration
         JOIN player_profiles AS profile USING (player_uid)
         LEFT JOIN starter_farms AS farm USING (player_uid)
         LEFT JOIN farm_expansion_plots AS expansion USING (player_uid)
         LEFT JOIN town USING (player_uid)
         LEFT JOIN parcels USING (player_uid)
       ), ranked AS (
         SELECT sizes.*, CASE WHEN avatar.visible AND preference.enabled AND exclusion.player_uid IS NULL
             THEN preference.public_id ELSE NULL END AS avatarPublicId, COUNT(*) OVER () AS playerCount,
           RANK() OVER (ORDER BY farms + fields + buildings + homes + hospitals + parks DESC) AS rank,
           ROW_NUMBER() OVER (ORDER BY farms + fields + buildings + homes + hospitals + parks DESC, farmId) AS position
         FROM sizes
         LEFT JOIN player_avatars AS avatar ON avatar.player_uid = sizes.playerUid
         LEFT JOIN farm_leaderboard_preferences AS preference ON preference.player_uid = sizes.playerUid
         LEFT JOIN farm_leaderboard_exclusions AS exclusion ON exclusion.player_uid = sizes.playerUid
       )
       SELECT * FROM ranked WHERE position <= 20 OR playerUid = ? ORDER BY position`, [uid]);
    const entry = (row: Rank) => ({
      farmId: row.farmId, farmName: row.farmName, rank: Number(row.rank),
      farms: Number(row.farms), fields: Number(row.fields), homes: Number(row.homes),
      hospitals: Number(row.hospitals), parks: Number(row.parks), buildings: Number(row.buildings),
      ...(row.avatarPublicId ? { avatarPublicId: row.avatarPublicId } : {}),
    });
    const mine = rows.find((row) => row.playerUid === uid);
    return {
      playerCount: Number(rows[0]?.playerCount ?? 0), yourRank: mine ? entry(mine) : null,
      entries: rows.slice(0, 20).map(entry),
    };
  }
}

export function registerFarmRegistrationRoutes(app: FastifyInstance, store: FarmRegistrationStore) {
  app.get('/farm-registration', async (request) => {
    const registration = await store.read(request.playerUid);
    return registration ? { registered: true, ...registration } : { registered: false };
  });
  app.post<{ Body: { farmName: string } }>('/farm-registration', {
    schema: { body: { type: 'object', additionalProperties: false, required: ['farmName'],
      properties: { farmName: { type: 'string', maxLength: 48 } } } },
  }, async (request, reply) => {
    const farmName = request.body.farmName.trim();
    if (!farmName || /[\u0000-\u001f\u007f-\u009f]/u.test(farmName)) {
      return reply.code(400).send({ code: 'invalid_farm_name' });
    }
    const farmId = farmName.replace(/\s+/gu, '-');
    const registration = await store.register(request.playerUid, farmName, farmId);
    if (!registration) return reply.code(409).send({ code: 'farm_id_taken' });
    return { registered: true, ...registration };
  });
  app.get('/farm-city-rankings', (request) => store.rankings(request.playerUid));
}
