import { registerLegalPages, type LegalConfig } from './legal-pages.js';
import { kitchenActions, kitchenProducts, orderActions } from './farm-kitchen.js';
import { fenceItems, layoutActions, layoutItems, layoutLimits } from './farm-layout.js';
import { materialPrices, maximumPurchase } from './production-stock.js';
import { registerAvatarRoutes, type PublicAvatarStore } from './public-avatar.js';
import { registerFarmRegistrationRoutes, type FarmRegistrationStore } from './farm-registration.js';
import { AdMobVerifier, type RewardedAds } from './rewarded-ads.js';
import type { EmailIdentity, EmailVerification } from './email-verification.js';
import { townDistricts, townNetworkKinds } from './town-networks.js';
import { coastalActions } from './regional.js';
import type { FastifyInstance } from 'fastify';
import type { AccountStore } from './account.js';
import { industryActions, industryCodes } from './industry.js';
import { farmReturnSummary } from './farm-return.js';
import type { TerrainStorage } from './terrain-storage.js';
import { registerTerrainDownload, type TerrainLinks } from './terrain-links.js';
import { randomUUID } from 'node:crypto';
import { bakeryActions } from './bakery.js';
import cors from '@fastify/cors';
import Fastify from 'fastify';
import { registerLeaderboardRoutes, type LeaderboardRoutes } from './leaderboard.js';
import { townOrderKeys } from './town-orders.js';
import { buildingKinds, townServiceActions, townZones } from './town.js';
import { millActions } from './mill.js';
import { animalSaleActions, animalSpecies } from './livestock.js';
import { crops, type FarmCommand, type FarmStore } from './farm.js';
import { registerProfileRoutes, type ProfileStore } from './profile.js';
import type { RegionOption } from './terrain-sources.js';
import type { createTerrainPreview } from './terrain-preview.js';
import { registerWorldRoutes, type WorldRoutes } from './world.js';

const analyticsEvents = [
  'farm_opened', 'starter_parcel_acquired', 'first_plant', 'first_harvest', 'first_sale',
  'terrain_opened', 'returned_day_1', 'returned_day_7', 'returned_day_30',
  'frame_rate_under_25', 'frame_rate_25_to_44', 'frame_rate_45_plus', 'runtime_exception',
  'account_created', 'world_requested', 'native_crash',
  'session_reached_1m', 'session_reached_5m', 'session_reached_15m',
  'unity_memory_under_256m', 'unity_memory_256_to_511m', 'unity_memory_512m_plus',
  'farm_load_under_2s', 'farm_load_2_to_7s', 'farm_load_8s_plus',
  'terrain_load_under_2s', 'terrain_load_2_to_7s', 'terrain_load_8s_plus',
] as const;

type FarmServices = {
  store: Pick<FarmStore, 'load' | 'execute'>;
  leaderboard?: LeaderboardRoutes;
  worldStore?: WorldRoutes;
  farmRegistration?: FarmRegistrationStore;
  profileStore?: Pick<ProfileStore, 'load' | 'save'>;
  avatarStore?: Pick<PublicAvatarStore, 'load' | 'save' | 'readPublic'>;
  accountStore?: Pick<AccountStore, 'erased' | 'erase'>;
  emailVerification?: Pick<EmailVerification, 'verified' | 'request' | 'confirm'>;
  rewardedAds?: Pick<RewardedAds, 'status' | 'start' | 'watch' | 'record' | 'claim' | 'cancel'>;
  registerPublicAuth?: (app: FastifyInstance) => void;
  terrainRoot?: string;
  terrainLinks?: TerrainLinks;
  terrainStorage?: Pick<TerrainStorage, 'links' | 'removeWorld'>;
  terrainRegions?: RegionOption[];
  terrainPreview?: ReturnType<typeof createTerrainPreview>;
  checkReady?: () => Promise<void>;
  verifyToken: (token: string) => Promise<EmailIdentity & { auth_time?: number }>;
};

const commandSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['commandId', 'expectedRevision', 'action'],
  properties: {
    commandId: { type: 'string', pattern: '^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$' },
    expectedRevision: { type: 'integer', minimum: 0, maximum: 2147483647 },
    action: { type: 'string', enum: ['buy_supply', 'plant', 'harvest', 'clear_withered', 'plant_both', 'harvest_both', 'water', 'fertilize', 'queue_crop', 'clear_crop_queue', 'install_irrigation', 'hire_farmhand', 'treat_pests', 'sell', 'buy_parcel', 'buy_starter_parcel', 'buy_tractor', 'buy_world_parcel', 'buy_animal', 'build_hatchery', 'queue_poultry_feed', 'build_meat_processor', 'feed_animal', 'water_animal', 'treat_animal', 'collect_animal', 'process_animal', 'start_breeding', 'collect_offspring', 'build_town', 'zone_town_site', 'set_town_network', 'buy_regional_adaptation', ...coastalActions, ...townServiceActions, 'pay_city_services', 'claim_season', 'claim_daily_quest', 'claim_daily_reward', 'claim_weekly_quest', 'claim_prestige', 'fulfil_town_order', 'cancel_town_order', ...animalSaleActions, ...millActions, ...bakeryActions, ...industryActions, ...layoutActions, ...kitchenActions, ...orderActions] },
    industryCode: { type: 'string', enum: industryCodes },
    crop: { type: 'string', enum: crops },
    supplyCode: { type: 'string', enum: [...crops, ...Object.keys(materialPrices)] },
    quantity: { type: 'integer', minimum: 1, maximum: maximumPurchase },
    animalId: { type: 'string', pattern: '^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$' },
    partnerId: { type: 'string', pattern: '^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$' },
    buyFeed: { type: 'boolean' },
    orderKey: { type: 'string', enum: townOrderKeys },
    orderDate: { type: 'string', pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' },
    townBuildingId: { type: 'string', pattern: '^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$' },
    townSite: { type: 'string', pattern: '^[a-z]+:[1-9][0-9]?$' },
    townZone: { type: 'string', enum: townZones },
    townRotation: { type: 'integer', enum: [0, 90, 180, 270] },
    townNetworkKey: { type: 'string', enum: townDistricts.flatMap((district) => townNetworkKinds.map((kind) => `${district}:${kind}`)) },
    townNetworkOpen: { type: 'boolean' },
    building: { type: 'string', enum: buildingKinds },
    species: { type: 'string', enum: animalSpecies },
    parcelCode: { type: 'string', pattern: '^[0-3]-[0-3]$' },
    plotId: { type: 'string', enum: ['starter', 'expansion'] },
    fieldCols: { type: 'integer', minimum: layoutLimits.minSide, maximum: layoutLimits.maxSide },
    fieldRows: { type: 'integer', minimum: layoutLimits.minSide, maximum: layoutLimits.maxSide },
    farmItem: { type: 'string', enum: layoutItems },
    placeX: { type: 'integer', minimum: layoutLimits.area.minX, maximum: layoutLimits.area.maxX },
    placeY: { type: 'integer', minimum: layoutLimits.area.minY, maximum: layoutLimits.area.maxY },
    kitchenRecipe: { type: 'string', enum: kitchenProducts },
    orderId: { type: 'integer', minimum: 1, maximum: 1_000_000_000 },
  },
  allOf: [
    { if: { properties: { action: { const: 'cook' } } },
      then: { required: ['kitchenRecipe'], not: { anyOf: [{ required: ['crop'] }, { required: ['plotId'] }] } },
      else: { not: { required: ['kitchenRecipe'] } } },
    { if: { properties: { action: { enum: orderActions } } },
      then: { required: ['orderId'], not: { anyOf: [{ required: ['crop'] }, { required: ['plotId'] }] } },
      else: { not: { required: ['orderId'] } } },
    { if: { properties: { action: { const: 'shape_field' } } },
      then: { required: ['fieldCols', 'fieldRows'], not: { required: ['crop'] } },
      else: { not: { anyOf: [{ required: ['fieldCols'] }, { required: ['fieldRows'] }] } } },
    { if: { properties: { action: { const: 'place_farm_item' } } },
      then: { required: ['farmItem', 'placeX', 'placeY'], not: { anyOf: [{ required: ['crop'] }, { required: ['plotId'] }] } },
      else: { not: { anyOf: [{ required: ['placeX'] }, { required: ['placeY'] }] } } },
    { if: { properties: { action: { const: 'build_fence' } } },
      then: { required: ['farmItem'], properties: { farmItem: { enum: fenceItems } }, not: { anyOf: [{ required: ['crop'] }, { required: ['plotId'] }] } } },
    { if: { not: { properties: { action: { enum: ['place_farm_item', 'build_fence'] } } } },
      then: { not: { required: ['farmItem'] } } },
    { if: { properties: { action: { const: 'buy_supply' } } },
      then: { required: ['supplyCode', 'quantity'], not: { anyOf: [{ required: ['crop'] }, { required: ['plotId'] }] } },
      else: { not: { anyOf: [{ required: ['supplyCode'] }, { required: ['quantity'] }] } } },
    { if: { properties: { action: { enum: industryActions } } },
      then: { required: ['industryCode'] }, else: { not: { required: ['industryCode'] } } },
    { if: { properties: { action: { const: 'plant_both' } } },
      then: { required: ['crop'], not: { required: ['plotId'] } } },
    { if: { properties: { action: { const: 'harvest_both' } } },
      then: { not: { anyOf: [{ required: ['crop'] }, { required: ['plotId'] }] } } },
    { if: { properties: { action: { const: 'buy_world_parcel' } } },
      then: { required: ['parcelCode'], not: { anyOf: [{ required: ['crop'] }, { required: ['plotId'] }] } },
      else: { not: { required: ['parcelCode'] } } },
    { if: { properties: { action: { enum: ['fulfil_town_order', 'cancel_town_order'] } } },
      then: { required: ['orderKey', 'orderDate'], not: { anyOf: [{ required: ['crop'] }, { required: ['plotId'] }] } },
      else: { not: { anyOf: [{ required: ['orderKey'] }, { required: ['orderDate'] }] } } },
    { if: { properties: { action: { enum: townServiceActions } } },
      then: { required: ['townBuildingId'], not: { anyOf: [{ required: ['crop'] }, { required: ['plotId'] }] } },
      else: { not: { required: ['townBuildingId'] } } },
    { if: { properties: { action: { const: 'build_town' } } },
      then: { required: ['building'], not: { anyOf: [{ required: ['crop'] }, { required: ['plotId'] }] } },
      else: { not: { anyOf: [{ required: ['building'] }, { required: ['townRotation'] }] } } },
    { if: { properties: { action: { const: 'zone_town_site' } } },
      then: { required: ['townSite', 'townZone'], not: { anyOf: [{ required: ['crop'] }, { required: ['plotId'] }] } },
      else: { not: { required: ['townZone'] } } },
    { if: { not: { properties: { action: { enum: ['build_town', 'zone_town_site'] } } } },
      then: { not: { required: ['townSite'] } } },
    { if: { properties: { action: { const: 'set_town_network' } } },
      then: { required: ['townNetworkKey', 'townNetworkOpen'], not: { anyOf: [{ required: ['crop'] }, { required: ['plotId'] }] } },
      else: { not: { anyOf: [{ required: ['townNetworkKey'] }, { required: ['townNetworkOpen'] }] } } },
    { if: { required: ['townRotation'] }, then: { required: ['townSite'] } },
    { if: { properties: { action: { const: 'start_breeding' } } },
      then: { required: ['partnerId'] }, else: { not: { required: ['partnerId'] } } },
    { if: { properties: { action: { enum: ['collect_offspring', 'build_hatchery', 'queue_poultry_feed', 'build_meat_processor', ...animalSaleActions, ...millActions, ...bakeryActions, ...industryActions] } } },
      then: { not: { anyOf: [{ required: ['crop'] }, { required: ['plotId'] }] } } },
    { if: { properties: { action: { enum: ['feed_animal', 'water_animal', 'treat_animal', 'collect_animal', 'process_animal', 'start_breeding'] } } },
      then: { required: ['animalId'], not: { anyOf: [{ required: ['crop'] }, { required: ['plotId'] }] } },
      else: { not: { required: ['animalId'] } } },
    { if: { properties: { action: { const: 'feed_animal' } } }, else: { not: { required: ['buyFeed'] } } },
    { if: { properties: { action: { const: 'buy_animal' } } },
      then: { required: ['species'], not: { anyOf: [{ required: ['crop'] }, { required: ['plotId'] }] } },
      else: { not: { required: ['species'] } } },
    { if: { properties: { action: { enum: ['harvest', 'clear_withered', 'water', 'fertilize', 'clear_crop_queue', 'install_irrigation', 'hire_farmhand', 'treat_pests'] } } }, then: { not: { required: ['crop'] } } },
    { if: { properties: { action: { const: 'queue_crop' } } }, then: { required: ['crop'] } },
    { if: { properties: { action: { const: 'sell' } } }, then: { required: ['crop'], not: { required: ['plotId'] } } },
    { if: { properties: { action: { enum: ['buy_parcel', 'buy_starter_parcel', 'buy_tractor', 'pay_city_services', 'claim_season', 'claim_daily_quest', 'claim_daily_reward', 'claim_weekly_quest', 'claim_prestige', 'buy_regional_adaptation', ...coastalActions] } } },
      then: { not: { anyOf: [{ required: ['crop'] }, { required: ['plotId'] }] } } },
  ],
} as const;

export function createApp(services?: FarmServices, webOrigin?: string, basePath = '', legal?: LegalConfig) {
  if (basePath && !/^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+$/.test(basePath)) {
    throw new Error('API_BASE_PATH must be an absolute path without a trailing slash.');
  }
  const app = Fastify({
    rewriteUrl: (request) => {
      const url = request.url ?? '/';
      if (basePath && url.startsWith(basePath + '/')) return url.slice(basePath.length);
      if (basePath && (url === basePath || url.startsWith(basePath + '?'))) return '/' + url.slice(basePath.length);
      return url;
    },
    logger: true,
    routerOptions: { maxParamLength: 204 },
    requestIdHeader: false,
    genReqId: () => randomUUID(),
    disableRequestLogging: true,
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false } },
  });
  app.addHook('onRequest', async (request, reply) => {
    reply.header('X-Request-Id', request.id);
  });
  app.addHook('onResponse', async (request, reply) => {
    request.log.info({
      event: 'api_request',
      method: request.method,
      route: request.routeOptions.url ?? 'unmatched',
      status: reply.statusCode,
      durationMs: Math.round(reply.elapsedTime),
    });
  });
  app.get('/healthz', async () => ({ status: 'ok' }));
  app.get('/readyz', async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!services?.checkReady) return reply.code(503).send({ status: 'unavailable' });
    try {
      await services.checkReady();
      return { status: 'ready' };
    } catch {
      return reply.code(503).send({ status: 'unavailable' });
    }
  });
  if (legal) registerLegalPages(app, legal);
  if (!services) return app;
  services.registerPublicAuth?.(app);
  const rewards = services.rewardedAds;
  if (rewards) {
    const verifier = new AdMobVerifier();
    app.get('/v1/ads/admob/callback', async (request, reply) => {
      const verified = await verifier.verify(request.raw.url ?? '');
      if (!verified) return reply.code(403).send();
      if (verified.view) await rewards.record(verified.view, verified.transaction, verified.unit);
      return reply.code(200).send();
    });
  }


  if (webOrigin) app.register(cors, { origin: webOrigin, methods: ['GET', 'HEAD', 'POST', 'PUT'], exposedHeaders: ['X-Request-Id'] });

  if (services.terrainRoot && services.terrainLinks)
    registerTerrainDownload(app, services.terrainRoot, services.terrainLinks);

  app.register(async (farmApi) => {
    const emailVerification = services.emailVerification;
    const emailPath = '/v1/account/email-verification';
    farmApi.decorateRequest('emailIdentity', null);
    farmApi.addHook('preHandler', async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const token = /^Bearer ([^\s]+)$/i.exec(request.headers.authorization ?? '')?.[1];
      if (!token) return reply.code(401).send({ code: 'unauthorized' });
      try {
        const player = await services.verifyToken(token);
        request.playerUid = player.uid;
        request.emailIdentity = player;
        if (request.routeOptions.url === '/v1/account/delete' && request.method === 'POST') {
          if (!player.auth_time || Date.now() / 1000 - player.auth_time > 300)
            return reply.code(403).send({ code: 'recent_sign_in_required' });
        } else if (services.accountStore && await services.accountStore.erased(player.uid)) {
          return reply.code(401).send({ code: 'unauthorized' });
        } else if (emailVerification && !request.routeOptions.url?.startsWith(emailPath) &&
            !await emailVerification.verified(player)) {
          return reply.code(403).send({ code: 'email_verification_required' });
        }
      } catch {
        return reply.code(401).send({ code: 'unauthorized' });
      }
    });
    farmApi.decorateRequest('playerUid', '');
    if (emailVerification) {
      farmApi.get('/account/email-verification', async (request, reply) =>
        reply.code(await emailVerification.verified(request.emailIdentity!) ? 204 : 409).send());
      farmApi.post('/account/email-verification/send', async (request, reply) =>
        reply.code(await emailVerification.request(request.emailIdentity!)).send());
      farmApi.post<{ Body: { code: string } }>('/account/email-verification/confirm', {
        schema: { body: { type: 'object', additionalProperties: false, required: ['code'],
          properties: { code: { type: 'string', pattern: '^[0-9]{6}$' } } } },
      }, async (request, reply) =>
        reply.code(await emailVerification.confirm(request.emailIdentity!, request.body.code) ? 204 : 409).send());
    }
    if (services.accountStore) {
      const account = services.accountStore;
      farmApi.post('/account/delete', {
        schema: { body: { type: 'object', additionalProperties: false, required: ['confirm'],
          properties: { confirm: { const: true } } } },
      }, async (request, reply) => {
        try {
          if (!await account.erase(request.playerUid))
            return reply.code(409).send({ code: 'terrain_generation_active' });
          return reply.code(204).send();
        } catch (error) {
          request.log.error({ err: error }, 'Account deletion failed');
          return reply.code(503).send({ code: 'account_deletion_unavailable' });
        }
      });
    }
    if (services.leaderboard) registerLeaderboardRoutes(farmApi, services.leaderboard);
    if (services.farmRegistration) registerFarmRegistrationRoutes(farmApi, services.farmRegistration);
    if (services.avatarStore) registerAvatarRoutes(farmApi, services.avatarStore);
    if (services.profileStore) registerProfileRoutes(farmApi, services.profileStore);
    farmApi.get('/world/regions', async () => ({ regions: services.terrainRegions ?? [] }));
    if (services.worldStore) registerWorldRoutes(farmApi, services.worldStore, services.terrainRoot, services.terrainPreview, services.terrainLinks, services.terrainStorage);
    farmApi.post<{ Body: { event: typeof analyticsEvents[number]; platform: 'web' | 'android' | 'ios' } }>('/analytics', {
      bodyLimit: 256,
      attachValidation: true,
      schema: { body: {
        type: 'object', additionalProperties: false, required: ['event', 'platform'],
        properties: {
          event: { type: 'string', enum: analyticsEvents },
          platform: { enum: ['web', 'android', 'ios'] },
        },
      } },
    }, async (request, reply) => {
      if (request.validationError || request.body.event === 'native_crash' && request.body.platform === 'web')
        return reply.code(400).send({ code: 'invalid_analytics_event' });
      request.log.info({ event: 'opt_in_client_event', name: request.body.event, platform: request.body.platform });
      return reply.code(204).send();
    });
    if (rewards) {
      farmApi.get('/farm/rewards', async (request) => ({ offer: await rewards.status(request.playerUid) }));
      farmApi.post<{ Body: { purchase: FarmCommand | null } }>('/farm/rewards', {
        schema: { body: { type: 'object', required: ['purchase'], additionalProperties: false,
          properties: { purchase: { anyOf: [commandSchema, { type: 'null' }] } } } },
      }, async (request, reply) => {
        const offer = await rewards.start(request.playerUid, request.body.purchase);
        return offer ? { offer } : reply.code(409).send();
      });
      farmApi.post<{ Params: { id: string }; Body: { platform: 'android' | 'ios' } }>('/farm/rewards/:id/watch', {
        schema: { body: { type: 'object', required: ['platform'], additionalProperties: false,
          properties: { platform: { type: 'string', enum: ['android', 'ios'] } } } },
      }, async (request, reply) => {
        const ticket = await rewards.watch(request.playerUid, request.params.id, request.body.platform);
        return ticket ?? reply.code(409).send();
      });
      farmApi.post<{ Params: { id: string } }>('/farm/rewards/:id/claim', async (request, reply) => {
        const claimed = await rewards.claim(request.playerUid, request.params.id);
        return reply.code(claimed ? 204 : 409).send();
      });
      farmApi.post<{ Params: { id: string } }>('/farm/rewards/:id/cancel', async (request, reply) => {
        await rewards.cancel(request.playerUid, request.params.id);
        return reply.code(204).send();
      });
    }
    farmApi.get('/farm', async (request) => {
      const farm = await services.store.load(request.playerUid);
      return { ...farm, returnSummary: farmReturnSummary(farm) };
    });
    farmApi.post<{ Body: FarmCommand }>('/farm/commands', {
      schema: { body: commandSchema },
    }, async (request, reply) => {
      const result = await services.store.execute(request.playerUid, request.body);
      request.log.info({
        event: 'farm_command_response',
        action: request.body.action,
        outcome: result.ok ? 'success' : result.code,
      });
      if (result.ok) return result.state;
      return reply.code(409).send({ code: result.code, state: result.state });
    });
  }, { prefix: '/v1' });
  return app;
}

declare module 'fastify' {
  interface FastifyRequest {
    playerUid: string;
    emailIdentity: EmailIdentity | null;
  }
}
