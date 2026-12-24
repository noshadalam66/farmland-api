/**
 * The daily login reward: one claim per UTC day. Claims on consecutive days
 * build a streak that pays more each day for seven days, then starts the
 * week again. Missing a day starts the streak over at day one.
 */
export const dailyRewardCoins = [10, 15, 20, 25, 35, 45, 75] as const;

export type DailyReward = {
  /** The day of the week-long streak that today's claim is, or was, for (1-7). */
  day: number;
  /** Consecutive days claimed, counting today once claimed. */
  streak: number;
  claimedToday: boolean;
  /** Coins for today's claim. */
  coins: number;
  /** Coins for each day of the streak. */
  rewards: number[];
  /** UTC day of today's claim. */
  today: string;
  /** When tomorrow's reward can be claimed. */
  nextAt: string;
};

const utcDay = (time: Date) => time.toISOString().slice(0, 10);
const addDays = (day: string, days: number) => utcDay(new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000));

/** Today's reward from the days the player claimed, newest first or in any order. */
export function dailyRewardState(claimed: readonly string[], now: Date): DailyReward {
  const days = new Set(claimed);
  const today = utcDay(now);
  const claimedToday = days.has(today);
  // Count the run of claimed days ending today, or yesterday when today is still open.
  let streak = 0;
  for (let day = claimedToday ? today : addDays(today, -1); days.has(day); day = addDays(day, -1)) streak += 1;
  const day = claimedToday ? (streak - 1) % 7 + 1 : streak % 7 + 1;
  return {
    day, streak, claimedToday, coins: dailyRewardCoins[day - 1], rewards: [...dailyRewardCoins],
    today, nextAt: `${addDays(today, 1)}T00:00:00.000Z`,
  };
}
