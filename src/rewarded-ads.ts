import { createVerify, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { FarmCommand, FarmStore } from './farm.js';

export const viewsByAction: Readonly<Record<string, number>> = {
  plant: 3, plant_both: 3, seed_shellfish: 3,
  buy_parcel: 3, buy_world_parcel: 3, buy_animal: 3,
  buy_mill: 4, buy_bakery: 4, upgrade_bakery_storage: 4, build_hatchery: 4,
  build_meat_processor: 4, build_shellfish_farm: 4, build_factory: 4,
  build_factory_service: 4, upgrade_factory: 4, service_factory: 4,
  install_irrigation: 4, buy_tractor: 4, buy_regional_adaptation: 4,
  build_town: 5, upgrade_town_service: 5,
};
export const coinBundle = 25;
const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export type Offer = {
  id: string; command: FarmCommand | null; world_id: string | null; coins: number; required_views: number;
  expires_at: Date; claimed_at: Date | null; completed: number;
};

export class RewardedAds {
  constructor(private readonly pool: Pool, private readonly farms: FarmStore,
    private readonly units: Readonly<Record<'android' | 'ios', string>>) {}

  private async transaction<T>(operation: (client: PoolClient) => Promise<T>) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await operation(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  private async active(client: PoolClient, uid: string) {
    const { rows: [offer] } = await client.query<Offer>(
      `SELECT o.*, (SELECT count(*)::int FROM farm_reward_views v
        WHERE v.offer_id = o.id AND v.verified_at IS NOT NULL) AS completed
       FROM farm_reward_offers o WHERE player_uid = $1 AND NOT closed AND expires_at > now() FOR UPDATE`, [uid]);
    return offer;
  }

  private describe(offer?: Offer) {
    return offer ? {
      id: offer.id, purchase: offer.command, coins: offer.coins,
      required: offer.required_views, completed: offer.completed, expiresAt: offer.expires_at,
    } : null;
  }

  private async lockFarm(client: PoolClient, uid: string) {
    const { rows: [farm] } = await client.query<{ revision: number; coins: number }>(
      'SELECT revision, coins FROM starter_farms WHERE player_uid = $1 FOR UPDATE', [uid]);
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
      await client.query('UPDATE farm_reward_offers SET closed = true WHERE player_uid = $1 AND NOT closed AND expires_at <= now()', [uid]);
      const active = await this.active(client, uid);
      if (active) return this.describe(active);
      if (!requested) {
        const { rows: [limit] } = await client.query<{ reached: boolean }>(
          `SELECT count(*) >= 3 AS reached FROM farm_reward_offers WHERE player_uid = $1 AND command IS NULL
           AND claimed_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`, [uid]);
        if (limit.reached) return null;
      }
      const command = requested ? { ...requested, commandId: randomUUID() } : null;
      let worldId: string | null = null;
      if (command?.action === 'buy_world_parcel') {
        const result = await client.query<{ world_id: string }>(
          "SELECT world_id FROM world_requests WHERE player_uid = $1 AND status = 'ready' FOR UPDATE", [uid]);
        worldId = result.rows[0]?.world_id ?? null;
        if (!worldId) return null;
      }
      const coins = command ? await this.farms.quoteRewardPurchase(client, uid, command) : coinBundle;
      if (!coins) return null;
      const { rows: [offer] } = await client.query<Offer>(
        `INSERT INTO farm_reward_offers (id, player_uid, command, coins, required_views, world_id)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING *, 0 AS completed`, [randomUUID(), uid, command, coins, required, worldId]);
      return this.describe(offer);
    });
  }

  async watch(uid: string, offerId: string, platform: 'android' | 'ios') {
    if (!uuid.test(offerId)) return null;
    return this.transaction(async (client) => {
      const offer = await this.active(client, uid);
      if (!offer || offer.id !== offerId || offer.completed >= offer.required_views) return null;
      const { rowCount } = await client.query(
        "SELECT 1 FROM farm_reward_views WHERE offer_id = $1 AND issued_at > now() - interval '10 seconds'", [offerId]);
      if (rowCount) return null;
      const view = randomUUID();
      const unit = this.units[platform];
      await client.query('INSERT INTO farm_reward_views (id, offer_id, ad_unit) VALUES ($1,$2,$3)', [view, offerId, unit.split('/')[1]]);
      return { view, unit };
    });
  }

  async record(view: string, transaction: string, unit: string) {
    if (!uuid.test(view) || !transaction || transaction.length > 200) return;
    await this.transaction(async (client) => {
      const { rows: [candidate] } = await client.query<{ offer_id: string }>('SELECT offer_id FROM farm_reward_views WHERE id = $1', [view]);
      if (!candidate) return;
      await client.query('SELECT id FROM farm_reward_offers WHERE id = $1 FOR UPDATE', [candidate.offer_id]);
      await client.query(
        `UPDATE farm_reward_views v SET provider_transaction = $2, verified_at = now()
         FROM farm_reward_offers o WHERE v.id = $1 AND v.ad_unit = $3 AND v.provider_transaction IS NULL
         AND v.expires_at > now() AND o.id = v.offer_id AND NOT o.closed AND o.expires_at > now()
         AND (SELECT count(*) FROM farm_reward_views p WHERE p.offer_id = o.id AND p.verified_at IS NOT NULL) < o.required_views`,
        [view, transaction, unit]);
    }).catch((error: unknown) => {
      if ((error as { code?: string }).code !== '23505') throw error;
    });
  }

  async claim(uid: string, id: string) {
    if (!uuid.test(id)) return false;
    return this.transaction(async (client) => {
      const farm = await this.lockFarm(client, uid);
      if (!farm) return false;
      const { rowCount } = await client.query('SELECT 1 FROM farm_reward_offers WHERE id = $1 AND player_uid = $2 AND claimed_at IS NOT NULL', [id, uid]);
      if (rowCount) return true;
      const offer = await this.active(client, uid);
      if (!offer || offer.id !== id || offer.completed < offer.required_views) return false;
      if (offer.command) {
        if (offer.world_id) {
          const { rowCount: matches } = await client.query(
            "SELECT 1 FROM world_requests WHERE player_uid = $1 AND world_id = $2 AND status = 'ready' FOR UPDATE",
            [uid, offer.world_id]);
          if (!matches) return false;
        }
        const command = { ...offer.command, expectedRevision: farm.revision };
        // Revalidate the quote and all gameplay prerequisites after the player watches.
        const result = await this.farms.executeRewardPurchase(client, uid, command, offer.coins, true);
        if (!result.ok || result.state.wallet.coins !== farm.coins) return false;
        const claimed = await this.farms.executeRewardPurchase(client, uid, command, offer.coins);
        if (!claimed.ok || claimed.state.wallet.coins !== farm.coins) throw new Error('Reward purchase quote changed');
      } else {
        await client.query('UPDATE starter_farms SET coins = coins + $2, revision = revision + 1 WHERE player_uid = $1', [uid, offer.coins]);
      }
      await client.query('UPDATE farm_reward_offers SET closed = true, claimed_at = now() WHERE id = $1', [id]);
      return true;
    });
  }

  async cancel(uid: string, id: string) {
    if (!uuid.test(id)) return;
    await this.pool.query('UPDATE farm_reward_offers SET closed = true WHERE id = $1 AND player_uid = $2 AND NOT closed', [id, uid]);
  }
}

type AdMobKey = { keyId: number; pem: string };

export class AdMobVerifier {
  private keys: AdMobKey[] = [];
  private expires = 0;
  private refreshing?: Promise<void>;

  async verify(url: string) {
    const query = url.slice(url.indexOf('?') + 1);
    const parts = /^(.*)&signature=([A-Za-z0-9_%=-]+)&key_id=(\d+)$/.exec(query);
    if (!parts) return null;
    const [, signed, rawSignature, keyId] = parts;
    if (Date.now() >= this.expires) {
      this.refreshing ??= this.refresh().finally(() => { this.refreshing = undefined; });
      await this.refreshing;
    }
    const key = this.keys.find((entry) => entry.keyId === Number(keyId));
    if (!key) return null;
    const signature = new URLSearchParams('signature=' + rawSignature).get('signature')!;
    const verifier = createVerify('SHA256');
    verifier.update(signed);
    if (!verifier.verify(key.pem, Buffer.from(signature, 'base64url'))) return null;
    const data = new URLSearchParams(signed);
    const view = data.get('custom_data');
    const transaction = data.get('transaction_id');
    const unit = data.get('ad_unit');
    if (!transaction || !unit || data.get('reward_amount') !== '1') return null;
    // AdMob's console can send a signed setup probe without a game view ticket.
    return { view, transaction, unit };
  }

  private async refresh() {
    const response = await fetch('https://www.gstatic.com/admob/reward/verifier-keys.json', { signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error('Could not load AdMob verification keys');
    const data = await response.json() as { keys: AdMobKey[] };
    this.keys = data.keys;
    this.expires = Date.now() + 30 * 60 * 1000;
  }
}
