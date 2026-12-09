import type { IndexRow, ParcelIndex } from './parcelIndex';

/**
 * "Recently sold": a parcel whose last priced sale is in the last 12 months. Read from the parcel table
 * (its last sale's price, year and month), so the map's filter is a parcel list built once that table
 * has loaded, like the deal signals.
 */

/** Below this a transfer is a nominal deed (into an LLC, between relatives), not a sale. */
export const SOLD_MIN_PRICE = 10_000;

export interface YearMonth {
  y: number;
  m: number;
}

/** The first month counted: this month last year (in December 2026, from December 2025). */
export function soldSince(now = new Date()): YearMonth {
  return { y: now.getFullYear() - 1, m: now.getMonth() + 1 };
}

export function isRecentSale(r: Pick<IndexRow, 'sp' | 'sy' | 'sm'>, since: YearMonth = soldSince()): boolean {
  if (!r.sy || (r.sp ?? 0) < SOLD_MIN_PRICE) return false;
  return r.sy > since.y || (r.sy === since.y && (r.sm ?? 0) >= since.m);
}

let rows: IndexRow[] | null = null;
let pids: string[] = [];
let through = new Map<number, YearMonth>();

/** Build the list from the loaded parcel table (newest first) and note how far each county's sales run. */
export function setSoldIndex(ix: ParcelIndex): void {
  const since = soldSince();
  rows = ix.rows.filter((r) => isRecentSale(r, since)).sort((a, b) => (b.sy ?? 0) - (a.sy ?? 0) || (b.sm ?? 0) - (a.sm ?? 0));
  pids = rows.map((r) => r.pid);
  through = new Map();
  for (const r of ix.rows) {
    if (!r.sy || !r.sm) continue;
    const t = through.get(r.co);
    if (!t || r.sy > t.y || (r.sy === t.y && r.sm > t.m)) through.set(r.co, { y: r.sy, m: r.sm });
  }
}

export const soldReady = (): boolean => rows !== null;
export const recentSales = (): IndexRow[] => rows ?? [];
/** For the map filter (empty until the parcel table has loaded). */
export const recentSalePids = (): string[] => pids;
/** The latest month with a recorded sale, per county. */
export const salesThrough = (): Map<number, YearMonth> => through;
