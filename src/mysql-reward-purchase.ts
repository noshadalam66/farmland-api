import type { PoolConnection } from 'mysql2/promise';
import type { FarmCommand, FarmStore } from './farm.js';
import { executeRewardPurchase, quoteRewardPurchase } from './reward-purchase.js';

type LockedCommand = (client: PoolConnection, uid: string, command: FarmCommand, sponsored: boolean) =>
  ReturnType<FarmStore['executeRewardPurchase']>;

export function createMySqlRewardPurchase(runLockedCommand: LockedCommand) {
  const execute = (client: PoolConnection, uid: string, command: FarmCommand, funding: number, preview = false) =>
    executeRewardPurchase({
      savepoint: () => client.query('SAVEPOINT reward_purchase'),
      fund: (playerUid, coins) => client.execute(
        'UPDATE starter_farms SET coins = coins + ? WHERE player_uid = ?', [coins, playerUid]),
      rollback: () => client.query('ROLLBACK TO SAVEPOINT reward_purchase'),
      release: () => client.query('RELEASE SAVEPOINT reward_purchase'),
    }, (sponsored) => runLockedCommand(client, uid, command, sponsored), uid, funding, preview);
  return {
    executeRewardPurchase: execute,
    quoteRewardPurchase: (client: PoolConnection, uid: string, command: FarmCommand) =>
      quoteRewardPurchase((candidate, funding) => execute(client, uid, candidate, funding, true), command),
  };
}
