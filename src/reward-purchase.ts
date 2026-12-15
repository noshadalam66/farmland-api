import type { FarmCommand, FarmStore } from './farm.js';

type Result = Awaited<ReturnType<FarmStore['executeRewardPurchase']>>;
type RewardTransaction = {
  savepoint(): Promise<unknown>;
  fund(uid: string, coins: number): Promise<unknown>;
  rollback(): Promise<unknown>;
  release(): Promise<unknown>;
};

export async function executeRewardPurchase(transaction: RewardTransaction,
  execute: (sponsored: boolean) => Promise<Result>, uid: string, funding: number, preview: boolean) {
  await transaction.savepoint();
  try {
    if (funding) await transaction.fund(uid, funding);
    const result = await execute(funding > 0);
    if (preview || !result.ok) await transaction.rollback();
    await transaction.release();
    return result;
  } catch (error) {
    await transaction.rollback();
    await transaction.release();
    throw error;
  }
}

export async function quoteRewardPurchase(
  probe: (command: FarmCommand, funding: number) => Promise<Result>, command: FarmCommand,
) {
  const original = await probe(command, 0);
  if (original.ok || original.code !== 'insufficient_coins') return null;
  const probeFunding = 100_000;
  const funded = await probe(command, probeFunding);
  if (!funded.ok) return null;
  const cost = original.state.wallet.coins + probeFunding - funded.state.wallet.coins;
  return Number.isSafeInteger(cost) && cost > 0 && cost <= probeFunding ? cost : null;
}
