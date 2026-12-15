import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import type { EconomyMetrics } from './economy.js';
import type { FarmReceipt } from './farm-receipt.js';
import type { FarmState } from './farm.js';

export async function insertMySqlFarmReceipt(client: PoolConnection, receipt: FarmReceipt) {
  const columns = Object.keys(receipt);
  const values = Object.values({ ...receipt, response: JSON.stringify(receipt.response) });
  await client.execute(
    `INSERT INTO starter_farm_commands (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
    values);
  const [[row]] = await client.execute<(RowDataPacket & { track: string | null })[]>(
    'SELECT farm_progression_event(?) AS track', [receipt.action]);
  return row.track;
}

export async function saveMySqlFarmResponse(client: PoolConnection, uid: string, id: string, response: FarmState) {
  await client.execute('UPDATE starter_farm_commands SET response = ? WHERE player_uid = ? AND command_id = ?',
    [JSON.stringify(response), uid, id]);
}

export async function appendMySqlWalletEntry(client: PoolConnection, entry: {
  uid: string; id: string; reason: string; delta: number; balance: number; createdAt: Date;
}) {
  await client.execute(
    `INSERT INTO farm_wallet_entries (player_uid, command_id, reason, coin_delta, balance_after, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`, [entry.uid, entry.id, entry.reason, entry.delta, entry.balance, entry.createdAt]);
}

export async function readMySqlEconomyMetrics(client: PoolConnection, uid: string, now: Date): Promise<EconomyMetrics> {
  const [[row]] = await client.execute<(RowDataPacket & { metrics: string | EconomyMetrics })[]>(
    'SELECT farm_economy_metrics(?, ?) AS metrics', [uid, now]);
  return typeof row.metrics === 'string' ? JSON.parse(row.metrics) : row.metrics;
}
