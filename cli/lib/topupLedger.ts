// Persists how much `watch --top-up` has sent per UTC day, so the daily cap holds across restarts,
// timeouts and crashes. The file is written as soon as a top-up is broadcast, before its receipt.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';

export const DEFAULT_LEDGER_FILE = '.gasless/watch-topups.json';
const KEEP_DAYS = 30;

const LedgerSchema = z.object({
  days: z.record(z.string().regex(/^\d{4}-\d{2}-\d{2}$/), z.string().regex(/^\d+$/)),
});
type LedgerFile = z.infer<typeof LedgerSchema>;

export interface TopUpLedger {
  readonly today: () => bigint;
  readonly add: (amountWei: bigint) => void;
}

export const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

function read(path: string): LedgerFile {
  if (!existsSync(path)) return { days: {} };
  const parsed = LedgerSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
  // A damaged ledger must not reset the cap to zero: refuse to top up until a human looks at it.
  if (!parsed.success) throw new Error(`${path} is not a valid top-up ledger; fix or remove it by hand`);
  return parsed.data;
}

export function fileLedger(path: string, now: () => number): TopUpLedger {
  return {
    today: () => BigInt(read(path).days[utcDay(now())] ?? '0'),
    add: (amountWei) => {
      const current = read(path);
      const day = utcDay(now());
      const kept = Object.entries(current.days)
        .sort(([a], [b]) => (a < b ? 1 : -1))
        .slice(0, KEEP_DAYS - 1);
      const next: LedgerFile = {
        days: { ...Object.fromEntries(kept), [day]: `${BigInt(current.days[day] ?? '0') + amountWei}` },
      };
      mkdirSync(dirname(path), { recursive: true });
      const tmp = `${path}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
      renameSync(tmp, path);
    },
  };
}
