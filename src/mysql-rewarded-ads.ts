import { randomUUID } from 'node:crypto';
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import type { FarmCommand, FarmStore } from './farm.js';
import { coinBundle, viewsByAction, type Offer } from './rewarded-ads.js';

const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
type OfferRow = RowDataPacket & Omit<Offer, 'command'> & { command: FarmCommand | string | null };
type RewardFarm = {
  quoteRewardPurchase(client: PoolConnection, uid: string, command: FarmCommand): Promise<number | null>;
  executeRewardPurchase(client: PoolConnection, uid: string, command: FarmCommand, funding: number, preview?: boolean):
    ReturnType<FarmStore['executeRewardPurchase']>;
};

export class MySqlRewardedAds {
  constructor(private readonly pool: Pool, private readonly farms: RewardFarm,
    private readonly units: Readonly<Record<'android' | 'ios', string>>) {}

  private async transaction<T>(operation: (client: PoolConnection) => Promise<T>) {
    const client = await this.pool.getConnection();
    try {
      await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      await client.beginTransaction();
      const result = await operation(client);
      await client.commit();
      return result;
    } catch (error) {
      await client.rollback();
      throw error;
    } finally {
      client.release();
    }
  }

  private async active(client: PoolConnection, uid: string) {
    const [[offer]] = await client.execute<OfferRow[]>(
      `SELECT o.*, (SELECT count(*) FROM farm_reward_views v
        WHERE v.offer_id = o.id AND v.verified_at IS NOT NULL) AS completed
       FROM farm_reward_offers o WHERE player_uid = ? AND NOT closed AND expires_at > UTC_TIMESTAMP(6) FOR UPDATE`, [uid]);
    return offer && { ...offer, command: typeof offer.command === 'string' ? JSON.parse(offer.command) : offer.command, completed: Number(offer.completed) };
  }

  private describe(offer?: Offer) {
    return offer ? {
      id: offer.id, purchase: offer.command, coins: offer.coins,
      required: offer.required_views, completed: offer.completed, expiresAt: offer.expires_at,
    } : null;
  }

  private async lockFarm(client: PoolConnection, uid: string) {
    // Match the erasure and command lock order before running a funded command.
    await client.execute('CALL lock_live_account(?)', [uid]);
    const [[farm]] = await client.execute<(RowDataPacket & { revision: number; coins: number })[]>(
      'SELECT revision, coins FROM starter_farms WHERE player_uid = ? FOR UPDATE', [uid]);
    return farm;
  }

  async status(uid: string) {
    return this.transaction(async (client) => this.describe(await this.active(client, uid)));
  }

  async start(uid: string, requested: FarmCommand | null) {
    const required = requested ? (Object.hasOwn(viewsByAction, requested.action) ? viewsByAction[requested.action] : 0) : 3;
    if (!required) return null;
    return this.transaction(async (client) => {
      const farm = await this.lockFarm(client, uid);
      if (!farm) return null;
      await client.execute('UPDATE farm_reward_offers SET closed = true WHERE player_uid = ? AND NOT closed AND expires_at <= UTC_TIMESTAMP(6)', [uid]);
      const active = await this.active(client, uid);
      if (active) return this.describe(active);
      if (!requested) {
        const [[limit]] = await client.execute<(RowDataPacket & { reached: number })[]>(
          `SELECT count(*) >= 3 AS reached FROM farm_reward_offers WHERE player_uid = ? AND command IS NULL
           AND claimed_at >= UTC_DATE()`, [uid]);
        if (limit.reached) return null;
      }
      const command = requested ? { ...requested, commandId: randomUUID() } : null;
      let worldId: string | null = null;
      if (command?.action === 'buy_world_parcel') {
        const [[world]] = await client.execute<(RowDataPacket & { world_id: string })[]>(
          "SELECT world_id FROM world_requests WHERE player_uid = ? AND status = 'ready' FOR UPDATE", [uid]);
        worldId = world?.world_id ?? null;
        if (!worldId) return null;
      }
      const coins = command ? await this.farms.quoteRewardPurchase(client, uid, command) : coinBundle;
      if (!coins) return null;
      await client.execute(
        `INSERT INTO farm_reward_offers (id, player_uid, command, coins, required_views, world_id)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [randomUUID(), uid, command ? JSON.stringify(command) : null, coins, required, worldId]);
      return this.describe(await this.active(client, uid));
    });
  }

  async watch(uid: string, offerId: string, platform: 'android' | 'ios') {
    if (!uuid.test(offerId)) return null;
    return this.transaction(async (client) => {
      const offer = await this.active(client, uid);
      if (!offer || offer.id !== offerId || offer.completed >= offer.required_views) return null;
      const [rows] = await client.execute<RowDataPacket[]>(
        "SELECT 1 FROM farm_reward_views WHERE offer_id = ? AND issued_at > UTC_TIMESTAMP(6) - INTERVAL 10 SECOND", [offerId]);
      if (rows.length) return null;
      const view = randomUUID();
      const unit = this.units[platform];
      await client.execute('INSERT INTO farm_reward_views (id, offer_id, ad_unit) VALUES (?,?,?)', [view, offerId, unit.split('/')[1]]);
      return { view, unit };
    });
  }

  async record(view: string, transaction: string, unit: string) {
    if (!uuid.test(view) || !transaction || transaction.length > 200) return;
    await this.transaction(async (client) => {
      const [[candidate]] = await client.execute<(RowDataPacket & { offer_id: string })[]>(
        'SELECT offer_id FROM farm_reward_views WHERE id = ?', [view]);
      if (!candidate) return;
      const [[offer]] = await client.execute<(RowDataPacket & { required_views: number })[]>(
        `SELECT required_views FROM farm_reward_offers WHERE id = ? AND NOT closed
         AND expires_at > UTC_TIMESTAMP(6) FOR UPDATE`, [candidate.offer_id]);
      if (!offer) return;
      const [[count]] = await client.execute<(RowDataPacket & { completed: number })[]>(
        'SELECT COUNT(*) AS completed FROM farm_reward_views WHERE offer_id = ? AND verified_at IS NOT NULL',
        [candidate.offer_id]);
      if (Number(count.completed) >= offer.required_views) return;
      await client.execute(
        `UPDATE farm_reward_views SET provider_transaction = ?, verified_at = UTC_TIMESTAMP(6)
         WHERE id = ? AND ad_unit = ? AND provider_transaction IS NULL AND expires_at > UTC_TIMESTAMP(6)`,
        [transaction, view, unit]);
    }).catch((error: unknown) => {
      if ((error as { code?: string }).code !== 'ER_DUP_ENTRY') throw error;
    });
  }

  async claim(uid: string, id: string) {
    if (!uuid.test(id)) return false;
    return this.transaction(async (client) => {
      const farm = await this.lockFarm(client, uid);
      if (!farm) return false;
      const [rows] = await client.execute<RowDataPacket[]>('SELECT 1 FROM farm_reward_offers WHERE id = ? AND player_uid = ? AND claimed_at IS NOT NULL', [id, uid]);
      if (rows.length) return true;
      const offer = await this.active(client, uid);
      if (!offer || offer.id !== id || offer.completed < offer.required_views) return false;
      if (offer.command) {
        if (offer.world_id) {
          const [matches] = await client.execute<RowDataPacket[]>(
            "SELECT 1 FROM world_requests WHERE player_uid = ? AND world_id = ? AND status = 'ready' FOR UPDATE",
            [uid, offer.world_id]);
          if (!matches.length) return false;
        }
        const command = { ...offer.command, expectedRevision: farm.revision };
        // Revalidate the quote and all gameplay prerequisites after the player watches.
        const result = await this.farms.executeRewardPurchase(client, uid, command, offer.coins, true);
        if (!result.ok || result.state.wallet.coins !== farm.coins) return false;
        const claimed = await this.farms.executeRewardPurchase(client, uid, command, offer.coins);
        if (!claimed.ok || claimed.state.wallet.coins !== farm.coins) throw new Error('Reward purchase quote changed');
      } else {
        await client.execute('UPDATE starter_farms SET coins = coins + ?, revision = revision + 1 WHERE player_uid = ?', [offer.coins, uid]);
      }
      await client.execute('UPDATE farm_reward_offers SET closed = true, claimed_at = UTC_TIMESTAMP(6) WHERE id = ?', [id]);
      return true;
    });
  }

  async cancel(uid: string, id: string) {
    if (!uuid.test(id)) return;
    await this.pool.execute('UPDATE farm_reward_offers SET closed = true WHERE id = ? AND player_uid = ? AND NOT closed', [id, uid]);
  }
}
