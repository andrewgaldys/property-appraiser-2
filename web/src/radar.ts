/**
 * The radar (pipeline/build_radar.py): rezonings, land-use changes, development applications and public
 * land purchases and sales, read from city and county agendas and case records before they reach the
 * tax roll. Each item is placed on a parcel only when its record names one (a parcel ID, an address, or
 * the applicant as owner of record with the acreage agreeing).
 */

export type RadarKind = 'rezoning' | 'land_use' | 'development' | 'public_purchase' | 'public_sale';

export interface RadarStep {
  date: string | null;
  stage: string;
  status: string;
  url: string;
}

export interface RadarItem {
  id: string;
  kind: RadarKind;
  /** "Rezoning", "Zoning hearing", "Site plan review", "Public land purchase"... */
  label: string;
  /** The government whose agenda or case record it is. */
  gov: string;
  /** The board that hears it (Miami-Dade's zoning boards), when known. */
  body: string | null;
  title: string;
  case: string | null;
  from: string | null;
  to: string | null;
  acres: number | null;
  addr: string | null;
  /** The latest meeting or filing date (ISO day or month). */
  date: string | null;
  status: string | null;
  url: string | null;
  lon: number | null;
  lat: number | null;
  /** The dataset's parcels it concerns (others are on the map only as a point). */
  pids: string[];
  how: string;
  conf: number;
  steps: [string | null, string, string, string][];
}

export const RADAR_GROUP: Record<RadarKind, 'zoning' | 'development' | 'land'> = {
  rezoning: 'zoning',
  land_use: 'zoning',
  development: 'development',
  public_purchase: 'land',
  public_sale: 'land',
};

/** Map colors: zoning and land use white, development gray, public land amber (the app's warning tone). */
export const RADAR_COLORS = { zoning: '#ffffff', development: '#9b9b9b', land: '#e0b354' } as const;
export const RADAR_GROUP_LABEL = { zoning: 'Rezoning or land-use change', development: 'Development application', land: 'Public land purchase or sale' } as const;

export function decodeRadar(raw: { fields: string[]; rows: unknown[][] }): RadarItem[] {
  const at = (f: string) => raw.fields.indexOf(f);
  const ix = Object.fromEntries(raw.fields.map((f) => [f, at(f)])) as Record<string, number>;
  return raw.rows.map((r) => {
    const o: Record<string, unknown> = {};
    for (const [f, i] of Object.entries(ix)) o[f] = r[i] ?? null;
    o.pids = (o.pids as string[] | null) ?? [];
    o.steps = (o.steps as RadarItem['steps'] | null) ?? [];
    return o as unknown as RadarItem;
  });
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** '2026-10-13' -> 'Oct 13, 2026'; '2026-08' -> 'Aug 2026'. */
export function radarDate(d: string | null): string {
  if (!d) return '';
  const m = /^(\d{4})-(\d{2})(?:-(\d{2}))?/.exec(d);
  if (!m) return d;
  const mon = MONTHS[Number(m[2]) - 1] ?? '';
  return m[3] ? `${mon} ${Number(m[3])}, ${m[1]}` : `${mon} ${m[1]}`;
}

/** Upcoming (a meeting still ahead), or how long ago. */
export function isUpcoming(d: string | null, today = new Date()): boolean {
  if (!d || d.length < 10) return false;
  return d >= today.toISOString().slice(0, 10);
}

/** "From CC to UUV-NW" when the record states it. */
export const changeText = (x: RadarItem): string => (x.from && x.to ? `${x.from} to ${x.to}` : '');
