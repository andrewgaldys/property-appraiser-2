export type Bbox = [number, number, number, number];

export interface TileSet {
  url: string;
  layer: string;
  minzoom: number;
  maxzoom: number;
  /** Polygons only: zoom from which tiles carry roof-rim features (`e: 1`). */
  rim_minzoom?: number;
}

export interface ManifestCounty {
  code: number;
  name: string;
  short: string;
  count: number;
  jv: number;
  bbox: Bbox;
}

export interface SalesCoverage {
  /** Year from which the county's sale records are complete (null: latest transfer only). */
  from: number | null;
  /** all: every recorded transfer · recent5: the five most recent · latest: the latest only · window: the roll's sale window. */
  depth: 'all' | 'recent5' | 'latest' | 'window';
  source: string;
}

export interface ManifestAssetClass {
  code: string;
  label: string;
  category: string;
  count: number;
  primary: boolean;
}

export interface Manifest {
  schema: string;
  pipeline_version: string;
  generated_at: string;
  source: {
    kind: string; // "sample" | "fdor"
    label: string;
    attribution: string;
    tax_roll_year: number | null;
    as_of_year: number;
  };
  bounds: Bbox;
  counties: ManifestCounty[];
  cities: { name: string; county: number; count: number; bbox: Bbox }[];
  asset_classes: ManifestAssetClass[];
  /** DOR use code -> description for codes present in the data (absent in older bundles). */
  use_codes?: Record<string, string>;
  stats: {
    parcels: number;
    just_value: number;
    /** Residential (multifamily + mixed-use) units. */
    units: number;
    building_sf: number;
    owner_name_groups: number;
    owner_addr_groups: number;
    nominal_parcels?: number;
  };
  /** Absent in older bundles. */
  data_quality?: {
    /** Just values below this are "nominal" (common areas, sub-parcels). */
    nominal_value_max: number;
    nominal_parcels: number;
    /** Transfers below this price are not sales (hold periods ignore them). */
    min_sale_price: number;
  };
  /** Per county code: how far back its sale records go (see SalesCoverage). */
  sales_coverage?: Record<string, SalesCoverage>;
  /** Prospecting thresholds the pipeline used (absent in older bundles). */
  prospecting?: {
    /** Florida owners inside the coverage area are "out of area" beyond this distance (miles). */
    out_of_area_miles: number;
    /** Owner-name group size range for "small portfolio owner". */
    small_portfolio: [number, number];
    flags?: Record<string, number>;
  };
  quantiles: Record<'just_value' | 'tot_lvg_area' | 'hold_period_years' | 'land_to_value_ratio' | 'lot_acres', number[]> & {
    q: number[];
  };
  tiles: {
    format: 'pmtiles' | 'geojson';
    polygons: TileSet;
    points: TileSet;
    fields: Record<string, string>;
  };
  details: { url: string; shard_hex: number };
  /** Every parcel in one compact table: search, results tables, CSV (absent in older bundles). */
  index?: {
    /** Uncompressed size of the file, for download progress (absent in older bundles). */
    bytes?: number; url: string; fields: string[] };
  owners: { url: string; shard_hex: number; item_fields: string[]; max_items: number; agent_addr_keys?: number[] };
  /** Sunbiz records matched to owners (absent until the pipeline's entity stage has run). */
  entities?: EntitiesManifest;
  /** Deal signals per parcel (absent until the pipeline's signals stage has run). */
  signals?: SignalsManifest;
  /** Securitized loans and federal liens per parcel (absent until the pipeline's debt stage has run). */
  debt?: DebtManifest;
  /** Every roll field, transfer, flood zone and coast distance per parcel (pipeline/build_records.py). */
  records?: RecordsManifest;
  /** Rezonings, land-use changes, development cases and public land deals (pipeline/build_radar.py). */
  radar?: RadarManifest;
  /** The live site's scheduled refresh (pipeline/refresh_live.py): absent from a plain data build. */
  refresh?: RefreshManifest;
  /** South Florida real estate headlines (pipeline/build_news.py), refreshed with the radar. */
  news?: NewsManifest;
}

export interface NewsManifest {
  schema: string;
  url: string;
  generated_at: string;
  /** Headlines are kept this many days. */
  days: number;
  items: number;
  sources: { name: string; home: string; items: number; ok: boolean }[];
}

export interface NewsItem {
  title: string;
  url: string;
  source: string;
  /** ISO time the publisher dated it. */
  date: string;
  /** The story's cover photo on the publisher's server (https), when one was found. */
  image: string | null;
}

/** What the live site refreshes on a schedule, how often, when (UTC) the new data is live, and when it last ran. */
export interface RefreshManifest {
  /** What the refresh covers (an older bundle says just 'radar'). */
  what: ('radar' | 'news')[] | 'radar';
  every: 'day';
  /** HH:MM UTC. */
  at_utc: string;
  /** ISO time of the data now published (the radar's own date). */
  last: string | null;
}

export interface RadarManifest {
  schema: string;
  generated_at: string;
  url: string;
  bytes?: number;
  since: string;
  items: number;
  placed: number;
  kinds: Record<string, string>;
  governments: string[];
  sources: Record<string, { label: string; governments?: string[] }>;
}

/** The full property record per parcel: see pipeline/build_records.py and src/roll.ts. */
export interface RecordsManifest {
  schema: string;
  generated_at: string;
  url: string;
  shard_hex: number;
  row: string[];
  /** Roll field names, indexed by the keys of each row's roll object. */
  fields: string[];
  /** Roll values published only when they differ from their reference field. */
  same_as: Record<string, string>;
  assessment_year?: string | null;
  /** Where each transfer came from, indexed by its last element. */
  sale_sources: string[];
  sources: Record<string, SignalSource>;
  parcels: number;
}

/** Debt records per parcel: see pipeline/build_debt.py. */
export interface DebtManifest {
  schema: string;
  generated_at: string;
  url: string;
  shard_hex: number;
  /** The shards that have a file (the others hold no records); absent in bundles built before it was added. */
  shards?: string[];
  /** sec: SEC loan reports · flr: Federal Lien Registry · treasury: the 10-year Treasury yield. */
  sources: Record<string, SignalSource>;
  parcels: number;
  per_county: Record<string, number>;
}

/** One deal signal: its bit in a parcel's mask, its name and the source it comes from. */
export interface SignalDef {
  bit: number;
  code: string;
  label: string;
  group: string;
  source: string;
}

export interface SignalSource {
  label: string;
  as_of?: string | null;
  pulled?: string | null;
  file?: string;
  /** Per county code, for sources that come county by county. */
  per_county?: Record<string, string | { file?: string; as_of?: string | null; pulled?: string | null; kind?: string }>;
  /** A single figure and its date (the 10-year Treasury yield). */
  value?: number;
  date?: string;
  /** SEC loan reports: deals read. */
  deals?: number;
}

/** Deal signals: see pipeline/build_signals.py. */
export interface SignalsManifest {
  schema: string;
  generated_at: string;
  defs: SignalDef[];
  sources: Record<string, SignalSource>;
  flags: { url: string; bytes?: number };
  detail: { url: string; shard_hex: number; fields: string[] };
  /** Parcels per signal code, overall and per county code. */
  counts: Record<string, number>;
  per_county: Record<string, Record<string, number>>;
  thresholds: Record<string, unknown>;
}

/** Florida Division of Corporations (Sunbiz) data matched to owners: see pipeline/build_entities.py. */
export interface EntitiesManifest {
  schema: string;
  label: string;
  source_url: string;
  /** When the Division made the quarterly file the data comes from. */
  file_date: string;
  /** The date annual-report status was judged against. */
  as_of: string;
  generated_at: string;
  links: { url: string; shard_hex: number; fields: string[] };
  docs: { url: string; shard_hex: number; fields: string[] };
  people: { url: string; shard_hex: number };
  /** Matches below this confidence were left out. */
  min_confidence: number;
  counts: { entities: number; parcels: number; groups: number; states: Record<string, number> };
  /** Per county code: parcels, company-owned parcels, matched parcels and how strongly. */
  coverage: Record<string, { parcels: number; company: number; matched: number; rate: number | null; strong: number; likely: number; possible: number }>;
  /** Synthetic data for a layout check: the app stamps it. */
  demo?: boolean;
}

/** Attributes carried in the vector tiles (short keys, see pipeline/pa2/config.py TILE_FIELDS). */
export interface TileProps {
  pid: string;
  co: number;
  cls: string;
  uc?: string;
  addr?: string;
  /** Owner name (polygon tiles only; dots fetch it on hover). */
  own?: string;
  /** House number for z15+ labels (dot tiles). */
  hn?: string;
  jv?: number;
  /** Assessed value, non-school (AV_NSD). */
  av?: number;
  lv?: number;
  bv?: number;
  ltv?: number;
  btl?: number;
  sf?: number;
  lot?: number;
  /** Residential units (multifamily and mixed-use parcels only). */
  u?: number;
  yb?: number;
  sp?: number;
  sy?: number;
  hold?: number;
  /** Lower bound on the hold when the last priced sale is not on record (as_of_year - no_sale_since). */
  hf?: number;
  onk?: number;
  oak?: number;
  /** Owner mailing address: 2 out of state; 1 elsewhere in Florida (outside the coverage area, or more than prospecting.out_of_area_miles from the parcel). */
  oa?: number;
  /** Small portfolio owner (2–10 parcels, one asset class). */
  spf?: number;
  /** Owner name reads as a trust or an estate. */
  et?: number;
}

export interface ParcelRecord {
  parcel_id: string;
  county_code: number;
  site_address: string;
  site_city: string;
  site_zip: string;
  use_code: string | null;
  use_description: string;
  use_category: string;
  asset_class: string;
  just_value: number | null;
  assessed_value?: number | null;
  land_value: number | null;
  building_value: number | null;
  land_to_value_ratio: number | null;
  bldg_to_land_ratio: number | null;
  tot_lvg_area: number | null;
  lnd_sqfoot: number | null;
  lot_acres: number | null;
  /** Dwelling units: multifamily and mixed-use parcels only (null elsewhere). */
  residential_units: number | null;
  no_buldng: number | null;
  act_yr_blt: number | null;
  eff_yr_blt: number | null;
  owner_name: string;
  owner_addr1: string;
  owner_addr2: string;
  owner_city: string;
  owner_state: string;
  owner_zip: string;
  owner_addr: string;
  last_sale_price: number | null;
  last_sale_year: number | null;
  last_sale_month: number | null;
  last_sale_qual_cd: string | null;
  last_sale_qualified: boolean | null;
  hold_period_years: number | null;
  /** When the hold is not known exactly: the year from which no priced sale is on record. */
  no_sale_since?: number | null;
  hold_floor_years?: number | null;
  /** Year from which the county's sale records are complete (null: latest transfer only). */
  sales_from?: number | null;
  owner_name_key: number | null;
  owner_addr_key: number | null;
  out_of_area?: number | null;
  small_portfolio?: number | null;
  estate_trust?: number | null;
  legal_desc: string;
  tax_roll_year: number | null;
  lon: number;
  lat: number;
  bbox: Bbox;
}

export type MatchType = 'name' | 'addr' | 'both';

export interface PortfolioItem {
  parcel_id: string;
  county_code: number;
  asset_class: string;
  site_address: string;
  site_city: string;
  just_value: number | null;
  tot_lvg_area: number | null;
  residential_units: number | null;
  owner_name: string;
  owner_name_key: number | null;
  owner_addr_key: number | null;
  lon: number;
  lat: number;
  match: MatchType;
}

export interface PortfolioGroup {
  label: string;
  count: number;
  jv: number;
  /** Residential units only. */
  units: number;
  /** Parcels that can carry residential units (multifamily, mixed use). */
  res?: number;
  /** Nominal-value parcels in the group. */
  nominal?: number;
  sf: number;
  counties: Record<string, number>;
  items: unknown[][];
  names?: number;
  agent?: boolean;
}

export interface Portfolio {
  byName: PortfolioGroup | null;
  byAddr: PortfolioGroup | null;
  items: PortfolioItem[];
  /** Exact parcel count of the union when both lists are complete, else a lower bound. */
  total: number;
  exact: boolean;
  jv: number;
  /** Residential units only; `allResidential` says whether every parcel can carry them. */
  units: number;
  allResidential: boolean;
  sf: number;
  counties: Record<string, number>;
}

export type ExtrudeMode = 'flat' | 'value' | 'sqft' | 'hold';
export type PresetId =
  | 'long' | 'underbuilt' | 'outside' | 'small' | 'trust' | 'sold'
  // Deal signals (data bundle's signals stage): see config SIGNAL_PRESETS.
  | 'entity' | 'fundexit' | 'taxgap' | 'flood' | 'transfer' | 'taxcert' | 'loanmat' | 'distress' | 'zoning' | 'publicland';
/** Top owners: group parcels by owner name, or by mailing address (reveals sponsors behind single-asset LLCs). */
export type OwnerGrouping = 'name' | 'addr';
/** "Color by": asset class (default) or a metric ramp. */
export type ShadeMode = 'class' | 'value' | 'sqft' | 'hold' | 'ltv';
export type BasemapMode = 'dark' | 'hybrid' | 'split';

export interface Filters {
  counties: number[]; // empty = all
  classes: string[]; // empty = all
  minHold: number; // years, 0 = any
  lotStep: number; // index into LOT_STEPS_AC
  btlStep: number; // index into BTL_STEPS (0 = any)
  /** Count nominal-value parcels in value screens and in-view totals (off by default). */
  includeNominal: boolean;
  /** Prospecting presets, all applied together (AND) with the rest. */
  presets: PresetId[];
}

/** How a search set was made, so links and saved screens can rebuild it from the data. */
export type SearchSpec =
  | { kind: 'query'; q: string }
  | { kind: 'owner'; name: string }
  | { kind: 'mail'; label: string };

/** Parcels picked by a search, shown on the map like a filter (see SearchBox). */
export interface SearchSet {
  /** What was searched for, as the filter chip shows it. */
  label: string;
  pids: string[];
  bbox: Bbox;
  spec: SearchSpec;
}

export interface Selection {
  pid: string;
  nameKey: number | null;
  addrKey: number | null;
}

export interface AppState {
  filters: Filters;
  extrude: ExtrudeMode;
  shade: ShadeMode;
  basemap: BasemapMode;
  /** Satellite spyglass lens around the cursor (dark basemap, zoom >= 14). */
  lens: boolean;
  selection: Selection | null;
  focus: boolean;
  ownerGroup: OwnerGrouping;
  /** Search results shown on the map (not saved between visits). */
  search: SearchSet | null;
  /** The owner whose profile is open: the map spotlights that group's parcels. */
  ownerFocus: OwnerRef | null;
  /** A folder of saved parcels shown on the map (spotlit like an owner's parcels). */
  folderFocus: { id: string; name: string; pids: string[] } | null;
}

/** An owner group: an owner name (n, name key), a shared mailing address (a, address key), or a lone parcel (p, its id). */
export interface OwnerRef {
  kind: 'n' | 'a' | 'p';
  id: number | string;
}

/** One owner group among the parcels in view (see MapController.computeStats). */
export interface OwnerRow {
  /** n<name key> | a<address key> | p<parcel id> (an owner with one parcel in the dataset). */
  key: string;
  kind: 'n' | 'a' | 'p';
  id: number | string;
  parcels: number;
  jv: number;
  units: number;
  sf: number;
  /** The group's most valuable parcel in view: what a click opens. */
  top: TileProps;
  /** Owner name from the tiles when they carry it (polygon zooms). */
  own?: string;
}

export interface ViewStats {
  parcels: number;
  jv: number;
  units: number;
  sf: number;
  /** Nominal-value parcels in view that the totals leave out. */
  nominal: number;
  /** Largest owner groups in view by assessed value (top 10), and how many groups there are. */
  owners: OwnerRow[];
  ownerCount: number;
}
