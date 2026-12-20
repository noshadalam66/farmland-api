import type { FastifyInstance } from 'fastify';
import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';

// A custom 16×16 raster expressed as indices into the game's 16-color palette.
// The API stores data only and never serves user-supplied markup or remote URLs.
type Avatar = { pixels: string; visible: boolean; revision: number };
type AvatarRow = RowDataPacket & { pixels: string; visible: number; revision: number };
type AvatarUpdate = Omit<Avatar, 'revision'> & { expectedRevision: number };
const publicIdPattern = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';

export class PublicAvatarStore {
  constructor(private readonly pool: Pool) {}

  async load(uid: string): Promise<Avatar | null> {
    const [[row]] = await this.pool.execute<AvatarRow[]>(
      'SELECT pixels, visible, revision FROM player_avatars WHERE player_uid = ?', [uid]);
    return row ? { pixels: row.pixels, visible: Boolean(row.visible), revision: row.revision } : null;
  }

  async save(uid: string, { pixels, visible, expectedRevision }: AvatarUpdate) {
    const client = await this.pool.getConnection();
    try {
      await client.beginTransaction();
      await client.execute('CALL lock_live_account(?)', [uid]);
      const [[profile]] = await client.execute<RowDataPacket[]>(
        'SELECT player_uid FROM player_profiles WHERE player_uid = ? FOR UPDATE', [uid]);
      if (!profile) {
        await client.rollback();
        return null;
      }
      if (expectedRevision === 0) {
        const [[row]] = await client.execute<RowDataPacket[]>(
          'SELECT revision FROM player_avatars WHERE player_uid = ?', [uid]);
        if (row) {
          await client.rollback();
          return null;
        }
        await client.execute('INSERT INTO player_avatars (player_uid, pixels, visible) VALUES (?, ?, ?)',
          [uid, pixels, visible]);
      } else {
        const [result] = await client.execute<ResultSetHeader>(
          'UPDATE player_avatars SET pixels = ?, visible = ?, revision = revision + 1 WHERE player_uid = ? AND revision = ?',
          [pixels, visible, uid, expectedRevision]);
        if (!result.affectedRows) {
          await client.rollback();
          return null;
        }
      }
      await client.commit();
      return { pixels, visible, revision: expectedRevision + 1 };
    } catch (error) {
      await client.rollback();
      throw error;
    } finally {
      client.release();
    }
  }

  async readPublic(publicId: string) {
    const [[row]] = await this.pool.execute<(RowDataPacket & { pixels: string })[]>(
      `SELECT avatar.pixels FROM player_avatars AS avatar
       JOIN farm_leaderboard_preferences AS preference USING (player_uid)
       WHERE preference.public_id = ? AND preference.enabled AND avatar.visible
       AND NOT EXISTS (SELECT 1 FROM farm_leaderboard_exclusions AS exclusion
         WHERE exclusion.player_uid = avatar.player_uid)`, [publicId.toLowerCase()]);
    return row ? { pixels: row.pixels } : null;
  }
}

export function registerAvatarRoutes(api: FastifyInstance, store: Pick<PublicAvatarStore, 'load' | 'save' | 'readPublic'>) {
  api.get('/profile/avatar', async (request) => ({ avatar: await store.load(request.playerUid) }));
  api.put<{ Body: AvatarUpdate }>('/profile/avatar', {
    bodyLimit: 1024,
    schema: { body: { type: 'object', additionalProperties: false,
      required: ['pixels', 'visible', 'expectedRevision'], properties: {
        pixels: { type: 'string', minLength: 256, maxLength: 256, pattern: '^[0-9a-f]+$' },
        visible: { type: 'boolean' },
        expectedRevision: { type: 'integer', minimum: 0, maximum: 2147483646 },
      } } },
  }, async (request, reply) => {
    const avatar = await store.save(request.playerUid, request.body);
    return avatar ? { avatar } : reply.code(409).send({ code: 'avatar_revision_conflict' });
  });
  api.get<{ Params: { publicId: string } }>('/profiles/:publicId/avatar', {
    schema: { params: { type: 'object', required: ['publicId'],
      properties: { publicId: { type: 'string', pattern: publicIdPattern } } } },
  }, async (request, reply) => {
    const avatar = await store.readPublic(request.params.publicId);
    return avatar ? { avatar } : reply.code(404).send({ code: 'avatar_not_found' });
  });
}
