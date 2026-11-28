/**
 * The full property record (pipeline/build_records.py): every field of the state tax-roll record
 * beyond what the base bundle carries, every transfer on file, the FEMA flood zone and the distance
 * to the coast. Labels and code tables follow the Florida Department of Revenue's 2026 NAL user's
 * guide; the field names are the Statewide Cadastral service's (cut to 10 characters).
 */

import type { Manifest } from './types';

export interface Transfer {
  year: number;
  month: number;
  price: number;
  qual: string;
  source: string;
}

export interface FloodInfo {
  /** The 1% annual-chance zone covering most of the lot (blank when none). */
  zone: string;
  /** Share of the lot in the 1% zone, 0-1. */
  share: number;
  /** The zone at the lot's center (any zone, X included). */
  centre: string;
  /** Share of the lot in coastal high-hazard (V) zones. */
  v: number;
}

export interface PropertyRecord {
  roll: Record<string, string | number>;
  sales: Transfer[];
  flood: FloodInfo | null;
  /** Miles to the Census coastline. */
  coast: number | null;
}

type RawRoll = 0 | [string, number, ...(string | number)[]];
type RawFlood = string | [string, number, string, number] | null;
export type RawRecordRow = [RawRoll, [number, number, number, string, number][], RawFlood, number | null];

/**
 * One parcel's published row -> its record. Roll fields come as a presence mask (hex digits, lowest
 * field first, four fields a digit) and the present values in field order; a few values that usually
 * repeat another (school assessed value = market value, taxable = assessed...) come as "same as" bits,
 * resolved here against the base record's market and assessed values (`ref`).
 */
export function decodeRecord(row: RawRecordRow, m: Manifest, ref: { JV: number | null; AV_NSD: number | null }): PropertyRecord {
  const spec = m.records!;
  const roll: Record<string, string | number> = {};
  const enc = row[0];
  if (enc) {
    const [mask, same, ...vals] = enc;
    let k = 0;
    spec.fields.forEach((f, i) => {
      if ((parseInt(mask[i >> 2] ?? '0', 16) >> (i & 3)) & 1) roll[f] = vals[k++]!;
    });
    const sameFields = Object.keys(spec.same_as ?? {});
    const resolve = (f: string, depth = 0): string | number | null => {
      if (f in roll) return roll[f]!;
      if (f === 'JV') return ref.JV;
      if (f === 'AV_NSD') return ref.AV_NSD;
      const b = sameFields.indexOf(f);
      return b >= 0 && (same >> b) & 1 && depth < 4 ? resolve(spec.same_as[f]!, depth + 1) : null;
    };
    sameFields.forEach((f, b) => {
      if ((same >> b) & 1) {
        const v = resolve(spec.same_as[f]!);
        if (v != null) roll[f] = v;
      }
    });
  }
  const fl = row[2];
  return {
    roll,
    sales: (row[1] ?? []).map(([year, month, price, qual, src]) => ({ year, month, price, qual, source: spec.sale_sources[src] ?? '' })),
    flood: fl == null ? null : typeof fl === 'string' ? { zone: '', share: 0, centre: fl, v: 0 } : { zone: fl[0], share: fl[1], centre: fl[2], v: fl[3] },
    coast: row[3] ?? null,
  };
}

// ---- Code tables (2026 NAL user's guide) ------------------------------------------------------

export const QUAL_CODES: Record<string, string> = {
  '01': 'Qualified: arm’s-length (deed examined)',
  '02': 'Qualified: arm’s-length (documented)',
  '03': 'Qualified: property changed after the sale',
  '04': 'Qualified: legal characteristics changed after the sale',
  '05': 'Qualified: multi-parcel sale',
  '06': 'Qualified: parcel crosses county lines',
  '11': 'Corrective, quit-claim or tax deed; minimum or no stamps',
  '12': 'Financial institution or deed in lieu of foreclosure',
  '13': 'Cemetery lots',
  '14': 'Life estate reserved',
  '16': 'Less than 100% interest',
  '17': 'Religious, charitable or benevolent organization',
  '18': 'Government agency',
  '19': 'Bankruptcy trustee, executor, guardian or receiver',
  '20': 'Utility company',
  '21': 'Contract or agreement for deed',
  '30': 'Related parties or corporate affiliates',
  '31': 'Trade or exchange of land',
  '32': 'Long gap between contract and sale',
  '33': 'Incomplete common property',
  '34': 'Payoff of a prior contract',
  '35': 'Atypical personal property',
  '36': 'Atypical costs of sale',
  '37': 'Atypical exposure or motivation',
  '38': 'Forced, under duress or to prevent foreclosure',
  '39': 'Price differs from documentary stamps',
  '40': 'Non-market financing or lease',
  '41': 'Other (duplicate recording, rehab sale)',
  '42': 'Mortgage fraud',
  '43': 'Allocated price in a bulk sale',
  '98': 'Instrument errors: not processed',
  '99': 'Recently recorded: decision pending',
};
const QUALIFIED = new Set(['01', '02', '03', '04', '05', '06']);

/** "Arm’s-length" / "Related parties" …: a sale type in a few words (Palm Beach's own Q/D/U codes too). */
export function qualShort(code: string | null | undefined): string {
  const c = (code ?? '').trim().toUpperCase();
  if (!c) return '';
  if (/^\d{2}$/.test(c)) {
    if (QUALIFIED.has(c)) return c === '05' ? 'Arm’s-length, multi-parcel' : 'Arm’s-length';
    const short: Record<string, string> = {
      '11': 'Non-market deed', '12': 'Lender / deed in lieu', '16': 'Partial interest', '17': 'Charitable org.',
      '18': 'Government', '19': 'Estate / trustee', '20': 'Utility', '21': 'Contract for deed', '30': 'Related parties',
      '31': 'Exchange', '37': 'Atypical sale', '38': 'Forced sale', '43': 'Bulk allocation', '99': 'Pending review',
    };
    return short[c] ?? 'Not arm’s-length';
  }
  if (c.startsWith('Q')) return 'Qualified (county)';
  if (c.startsWith('D') || c.startsWith('U')) return 'Unqualified (county)';
  return c;
}

export function qualLong(code: string | null | undefined): string {
  const c = (code ?? '').trim();
  return QUAL_CODES[c] ? `${QUAL_CODES[c]} (code ${c})` : c ? `Code ${c}` : '';
}

const VI: Record<string, string> = { V: 'Vacant land', I: 'Improved property' };
const MULTI: Record<string, string> = { C: 'Multi-parcel sale (same instrument)', D: 'Multi-parcel sale (same book and page)' };
const SALE_CHANGE: Record<string, string> = {
  '1': 'Split', '2': 'Combined', '3': 'New construction', '4': 'Deletion', '5': 'Disaster', '6': 'Other',
  '7': 'Remodel or renovation', '8': 'Incomplete new construction',
};
const IMP_QUAL: Record<string, string> = {
  '1': 'Minimum / low cost', '2': 'Below average', '3': 'Average', '4': 'Above average', '5': 'Excellent', '6': 'Superior',
};
const CONST_CLASS: Record<string, string> = {
  '1': 'Fireproof steel (A)', '2': 'Reinforced concrete (B)', '3': 'Masonry (C)', '4': 'Wood or steel studs (D)',
  '5': 'Steel frame, incombustible walls and roof (S)',
};
const LAND_UNITS: Record<string, string> = {
  '1': 'Per acre', '2': 'Per square foot', '3': 'Per front foot (typical depth)', '4': 'Per front foot (non-typical depth)',
  '5': 'Per lot or tract', '6': 'Combination',
};
const SPECIAL_ASSESSMENT: Record<string, string> = {
  '1': 'Pollution control devices', '2': 'Conservation easement or development rights conveyed', '3': 'Building moratorium',
};
const JV_CHANGE: Record<string, string> = {
  '01': 'Value adjustment board', '02': 'Court order', '03': 'Appraiser revision (physical, VAB petition filed)',
  '04': 'Appraiser revision (physical)', '05': 'Appraiser revision (other, VAB petition filed)', '06': 'Appraiser revision (other)',
};
const DISASTER: Record<string, string> = {
  '1': 'Toxic drywall', '2': 'Hurricane', '3': 'Tornado', '4': 'Flooding', '5': 'Fire', '6': 'Wildfire', '7': 'Structural damage',
  '8': 'Sinkhole', '9': 'Other',
};
const PUBLIC_LAND: Record<string, string> = {
  F: 'Federal', S: 'State', C: 'County or school district', M: 'Municipal', D: 'Special district or authority',
  W: 'Water management district', T: 'State (Internal Improvement Trust Fund)', R: 'Railroad', P: 'Other public land',
};
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const str = (v: unknown): string => (v == null ? '' : String(v).trim());
const code = (table: Record<string, string>) => (v: unknown) => {
  const c = str(v);
  const key = table[c] ? c : table[c.padStart(2, '0')] ? c.padStart(2, '0') : table[String(Number(c))] ? String(Number(c)) : '';
  return key ? table[key]! : c ? `Code ${c}` : '';
};
const money = (v: unknown): string => {
  const n = Number(v);
  return Number.isFinite(n) && str(v) !== '' ? `${n < 0 ? '−' : ''}$${Math.abs(Math.round(n)).toLocaleString('en-US')}` : '';
};
const int = (v: unknown): string => (Number.isFinite(Number(v)) && str(v) !== '' ? Math.round(Number(v)).toLocaleString('en-US') : str(v));

/** 'MMYY' (date of last inspection) -> 'Mar 2015'. */
export function inspection(v: unknown): string {
  const s = str(v).padStart(4, '0');
  const mo = Number(s.slice(0, 2));
  const yy = Number(s.slice(2));
  if (!(mo >= 1 && mo <= 12)) return str(v);
  const year = yy + (yy > (new Date().getFullYear() % 100) + 1 ? 1900 : 2000);
  return `${MONTHS[mo - 1]} ${year}`;
}

/** Parcel split / combine flag: '10416' -> 'Split, Apr 2016'. */
function splitFlag(v: unknown): string {
  const s = str(v);
  if (!/^\d{5}$/.test(s)) return s;
  const what = s[0] === '1' ? 'Split' : s[0] === '2' ? 'Combined' : `Code ${s[0]}`;
  const mo = Number(s.slice(1, 3));
  return mo >= 1 && mo <= 12 ? `${what}, ${MONTHS[mo - 1]} 20${s.slice(3)}` : what;
}

/** '120110903033' -> 'Tract 903.03, block group 3' (state 12, county 011, tract 090303, block group 3). */
function blockGroup(v: unknown): string {
  const s = str(v).replace(/\D/g, '');
  if (s.length < 12) return str(v);
  return `Tract ${Number(s.slice(5, 9))}.${s.slice(9, 11)}, block group ${s.slice(11, 12)}`;
}

export interface RollField {
  label: string;
  fmt?: (v: unknown) => string;
}

/** Every roll field the property page can show. */
export const ROLL: Record<string, RollField> = {
  PA_UC: { label: 'County use code' },
  SPASS_CD: { label: 'Special assessment', fmt: code(SPECIAL_ASSESSMENT) },
  JV_CHNG: { label: 'Change on the final roll', fmt: money },
  JV_CHNG_CD: { label: 'Reason for the change', fmt: code(JV_CHANGE) },
  AV_SD: { label: 'Assessed value, school', fmt: money },
  TV_SD: { label: 'Taxable value, school', fmt: money },
  TV_NSD: { label: 'Taxable value, non-school', fmt: money },
  SPEC_FEAT_: { label: 'Special features value', fmt: money },
  NCONST_VAL: { label: 'New construction value', fmt: money },
  DEL_VAL: { label: 'Demolished or removed value', fmt: money },
  JV_HMSTD: { label: 'Homestead: market value', fmt: money },
  AV_HMSTD: { label: 'Homestead: assessed value', fmt: money },
  JV_NON_HMS: { label: 'Non-homestead residential: market value', fmt: money },
  AV_NON_HMS: { label: 'Non-homestead residential: assessed value', fmt: money },
  JV_RESD_NO: { label: '10% capped portion: market value', fmt: money },
  AV_RESD_NO: { label: '10% capped portion: assessed value', fmt: money },
  JV_CLASS_U: { label: 'Agricultural: market value', fmt: money },
  AV_CLASS_U: { label: 'Agricultural: assessed value', fmt: money },
  JV_H2O_REC: { label: 'High-water recharge: market value', fmt: money },
  AV_H2O_REC: { label: 'High-water recharge: assessed value', fmt: money },
  JV_CONSRV_: { label: 'Conservation land: market value', fmt: money },
  AV_CONSRV_: { label: 'Conservation land: assessed value', fmt: money },
  JV_HIST_CO: { label: 'Historic commercial: market value', fmt: money },
  AV_HIST_CO: { label: 'Historic commercial: assessed value', fmt: money },
  JV_HIST_SI: { label: 'Historically significant: market value', fmt: money },
  AV_HIST_SI: { label: 'Historically significant: assessed value', fmt: money },
  JV_WRKNG_W: { label: 'Working waterfront: market value', fmt: money },
  AV_WRKNG_W: { label: 'Working waterfront: assessed value', fmt: money },
  IMP_QUAL: { label: 'Construction quality', fmt: code(IMP_QUAL) },
  CONST_CLAS: { label: 'Construction class', fmt: code(CONST_CLASS) },
  DT_LAST_IN: { label: 'Last inspected', fmt: inspection },
  LND_UNTS_C: { label: 'Land valued', fmt: code(LAND_UNITS) },
  NO_LND_UNT: { label: 'Land units', fmt: int },
  PAR_SPLT: { label: 'Split or combined', fmt: splitFlag },
  DISTR_CD: { label: 'Disaster', fmt: code(DISASTER) },
  DISTR_YR: { label: 'Disaster year' },
  OWN_STATE_: { label: 'Owner’s state of domicile', fmt: (v) => (str(v) === 'FC' ? 'Foreign country' : str(v)) },
  FIDU_NAME: { label: 'Fiduciary' },
  FIDU_ADDR1: { label: 'Fiduciary address' },
  FIDU_ADDR2: { label: 'Fiduciary address, line 2' },
  FIDU_CITY: { label: 'Fiduciary city' },
  FIDU_STATE: { label: 'Fiduciary state' },
  FIDU_ZIPCD: { label: 'Fiduciary ZIP' },
  FIDU_CD: { label: 'Fiduciary code' },
  APP_STAT: { label: 'Homestead applicant status' },
  CO_APP_STA: { label: 'Homestead co-applicant status' },
  PHY_ADDR2: { label: 'Address, line 2' },
  TRS: { label: 'Township, range, section' },
  CENSUS_BK: { label: 'Census', fmt: blockGroup },
  MKT_AR: { label: 'Market area' },
  NBRHD_CD: { label: 'Neighborhood code' },
  TAX_AUTH_C: { label: 'Taxing district code' },
  PUBLIC_LND: { label: 'Public land', fmt: code(PUBLIC_LAND) },
  ASS_TRNSFR: { label: 'Assessment difference transferred', fmt: (v) => (str(v) === '1' ? 'Yes' : str(v)) },
  PREV_HMSTD: { label: 'Owners of the previous homestead', fmt: int },
  ASS_DIF_TR: { label: 'Difference transferred', fmt: money },
  CONO_PRV_H: { label: 'County of the previous homestead' },
  PARCEL_ID_: { label: 'Previous homestead parcel' },
  YR_VAL_TRN: { label: 'Year the value transferred' },
  ALT_KEY: { label: 'Alternate key' },
  PARCELNO: { label: 'Parcel number (state layer)' },
  SPC_CIR_CD: { label: 'Special circumstance code' },
  SPC_CIR_YR: { label: 'Special circumstance year' },
  SPC_CIR_TX: { label: 'Special circumstance' },
};

/** [label, value] rows for these fields, the ones the record has. */
export function rollRows(rec: PropertyRecord | null, fields: string[]): [string, string][] {
  if (!rec) return [];
  const out: [string, string][] = [];
  for (const f of fields) {
    const v = rec.roll[f];
    if (v == null || v === '') continue;
    const spec = ROLL[f];
    const text = spec?.fmt ? spec.fmt(v) : str(v);
    if (text) out.push([spec?.label ?? f, text]);
  }
  return out;
}

/** The roll's two latest transfers with their recording details, keyed by year-month-price. */
export interface RollSale {
  year: number;
  month: number;
  price: number;
  qual: string;
  vacant: string;
  multi: string;
  book: string;
  page: string;
  instrument: string;
  change: string;
}

export function rollSales(rec: PropertyRecord | null): RollSale[] {
  if (!rec) return [];
  const out: RollSale[] = [];
  for (const n of ['1', '2']) {
    const year = Number(rec.roll[`SALE_YR${n}`] ?? 0);
    if (!year) continue;
    out.push({
      year,
      month: Number(rec.roll[`SALE_MO${n}`] ?? 0),
      price: Number(rec.roll[`SALE_PRC${n}`] ?? 0),
      qual: str(rec.roll[`QUAL_CD${n}`]),
      vacant: VI[str(rec.roll[`VI_CD${n}`])] ?? str(rec.roll[`VI_CD${n}`]),
      multi: MULTI[str(rec.roll[`M_PAR_SAL${n}`])] ?? str(rec.roll[`M_PAR_SAL${n}`]),
      book: str(rec.roll[`OR_BOOK${n}`]),
      page: str(rec.roll[`OR_PAGE${n}`]),
      instrument: str(rec.roll[`CLERK_NO${n}`]),
      change: SALE_CHANGE[str(rec.roll[`S_CHNG_CD${n}`])] ?? str(rec.roll[`S_CHNG_CD${n}`]),
    });
  }
  return out;
}

/** "OR 31234 / 1450" or "Instrument 2024000123456". */
export function recording(s: RollSale): string {
  if (s.book && s.page) return `Book ${s.book}, page ${s.page}`;
  if (s.instrument) return `Instrument ${s.instrument}`;
  return '';
}

export const FLOOD_ZONE: Record<string, string> = {
  A: 'A (1% annual chance)',
  AE: 'AE (1% annual chance)',
  AH: 'AH (1% annual chance, ponding)',
  AO: 'AO (1% annual chance, sheet flow)',
  A99: 'A99 (1% annual chance, levee)',
  AR: 'AR (1% annual chance, levee)',
  V: 'V (coastal high hazard)',
  VE: 'VE (coastal high hazard)',
  X: 'X (outside the 1% zone)',
  D: 'D (undetermined)',
};
const SFHA = new Set(['A', 'AE', 'AH', 'AO', 'AR', 'A99', 'V', 'VE']);

/** "AE (95% of the lot)" / "X (outside the 1% flood zone)". */
export function floodText(f: FloodInfo | null): string {
  if (!f) return '';
  if (f.zone && f.share >= 0.05) {
    const pct = Math.round(f.share * 100);
    return `${FLOOD_ZONE[f.zone] ?? f.zone}${pct < 95 ? ` (${pct}% of the lot)` : ''}`;
  }
  if (f.centre) return SFHA.has(f.centre) ? FLOOD_ZONE[f.centre] ?? f.centre : FLOOD_ZONE[f.centre] ?? `${f.centre}`;
  return '';
}

const CLASSIFIED: [string, string, string][] = [
  ['JV_RESD_NO', 'AV_RESD_NO', 'Non-homestead (10% cap)'],
  ['JV_NON_HMS', 'AV_NON_HMS', 'Non-homestead residential (10% cap)'],
  ['JV_HMSTD', 'AV_HMSTD', 'Homestead (3% cap)'],
  ['JV_CLASS_U', 'AV_CLASS_U', 'Agricultural (classified use)'],
  ['JV_H2O_REC', 'AV_H2O_REC', 'High-water recharge'],
  ['JV_CONSRV_', 'AV_CONSRV_', 'Conservation land'],
  ['JV_HIST_CO', 'AV_HIST_CO', 'Historic commercial'],
  ['JV_HIST_SI', 'AV_HIST_SI', 'Historically significant'],
  ['JV_WRKNG_W', 'AV_WRKNG_W', 'Working waterfront'],
];

/** How the roll classifies the value: [classification, "Whole parcel" or "$market · $assessed assessed"]. */
export function classifiedRows(rec: PropertyRecord | null, jv: number | null | undefined): [string, string][] {
  if (!rec) return [];
  const out: [string, string][] = [];
  for (const [j, a, label] of CLASSIFIED) {
    const mv = Number(rec.roll[j] ?? NaN);
    const av = Number(rec.roll[a] ?? NaN);
    if (!Number.isFinite(mv) && !Number.isFinite(av)) continue;
    if (Number.isFinite(mv) && jv != null && mv === jv) out.push([label, 'Whole parcel']);
    else out.push([label, [Number.isFinite(mv) ? money(mv) : '', Number.isFinite(av) ? `${money(av)} assessed` : ''].filter(Boolean).join(' · ')]);
  }
  return out;
}
