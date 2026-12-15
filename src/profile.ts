import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';

type Profile = { displayName: string; farmName: string; revision: number };
type ProfileUpdate = Omit<Profile, 'revision'> & { expectedRevision: number };

const columns = 'display_name AS "displayName", farm_name AS "farmName", revision';
const emptyProfile: Profile = { displayName: '', farmName: '', revision: 0 };

export class ProfileStore {
  constructor(private readonly pool: Pool) {}

  async load(uid: string): Promise<Profile> {
    const { rows: [profile] } = await this.pool.query<Profile>(
      `SELECT ${columns} FROM player_profiles WHERE player_uid = $1`, [uid],
    );
    return profile ?? emptyProfile;
  }

  async save(uid: string, update: ProfileUpdate): Promise<Profile | undefined> {
    const values = [uid, update.displayName, update.farmName];
    const { rows: [saved] } = update.expectedRevision === 0
      ? await this.pool.query<Profile>(
        `INSERT INTO player_profiles (player_uid, display_name, farm_name)
         VALUES ($1, $2, $3) ON CONFLICT (player_uid) DO NOTHING RETURNING ${columns}`, values,
      )
      : await this.pool.query<Profile>(
        `UPDATE player_profiles SET display_name = $2, farm_name = $3,
           revision = revision + 1, updated_at = statement_timestamp()
         WHERE player_uid = $1 AND revision = $4 RETURNING ${columns}`, [...values, update.expectedRevision],
      );
    return saved;
  }
}

export function registerProfileRoutes(api: FastifyInstance, store: Pick<ProfileStore, 'load' | 'save'>) {
  api.get('/profile', (request) => store.load(request.playerUid));
  api.put<{ Body: ProfileUpdate }>('/profile', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        required: ['displayName', 'farmName', 'expectedRevision'],
        properties: {
          displayName: { type: 'string', maxLength: 32 },
          farmName: { type: 'string', maxLength: 48 },
          expectedRevision: { type: 'integer', minimum: 0, maximum: 2147483647 },
        },
      },
    },
  }, async (request, reply) => {
    const { displayName, farmName, expectedRevision } = request.body;
    const control = /[\u0000-\u001f\u007f-\u009f]/u;
    if (control.test(displayName) || control.test(farmName)) {
      return reply.code(400).send({ code: 'invalid_profile_name' });
    }
    const saved = await store.save(request.playerUid, {
      displayName: displayName.trim(), farmName: farmName.trim(), expectedRevision,
    });
    if (saved) return saved;
    return reply.code(409).send(await store.load(request.playerUid));
  });
}
