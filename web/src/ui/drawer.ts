import { CLASS_BADGE, CLASS_COLORS, CLASS_FALLBACK, CLASS_SHORT, COUNTY_META } from '../config';
import type { DataStore } from '../data';
import { clear, copyButton, extLink, h, icon, type Child } from '../dom';
import { acres, compact, int, money, moneyFull, parcelId, pct, psf, ratio, saleDate, signedPct, sqft, titleCase } from '../format';
import { classifiedRows, floodText, qualLong, qualShort, recording, rollRows, rollSales, type PropertyRecord, type Transfer } from '../roll';
import { RADAR_COLORS, RADAR_GROUP, changeText, isUpcoming, radarDate, type RadarItem } from '../radar';
import type { Manifest, ParcelRecord, Portfolio, PortfolioItem, TileProps } from '../types';
import type { AerialCard } from './aerial';
import type { DebtCard } from './debtCard';
import type { EntityCard } from './entityCard';
import { area, holdInfo, isNominal, parentSite, portfolioMetrics, portfolioSummary, signals, unitsApply } from './facts';
import { entityBadge, lookupRow } from './lookups';
import type { SignalChips } from './signalChips';

export interface DrawerHandlers {
  onClose(): void;
  onSelectItem(item: PortfolioItem): void;
  onFitPortfolio(items: PortfolioItem[]): void;
  onToggleFocus(): void;
  onExport(): void;
  onCopyLink(): void;
  /** Back to the owner profile this parcel was opened from. */
  onBack(): void;
  /** Open the owner profile of this parcel's owner. */
  onOwnerProfile(): void;
  /** The Save button: open the folder picker under it. */
  onSave(anchor: HTMLElement, r: ParcelRecord): void;
  /** Names of the folders this parcel is saved in. */
  savedIn(pid: string): string[];
}

export type TabId = 'overview' | 'radar' | 'building' | 'value' | 'sales' | 'owner' | 'debt';
const TABS: { id: TabId; label: string }[] = [
  { id: 'overview', label: 'Overview' },
  { id: 'radar', label: 'Radar' },
  { id: 'building', label: 'Building & land' },
  { id: 'value', label: 'Value & tax' },
  { id: 'sales', label: 'Sales' },
  { id: 'owner', label: 'Owner' },
  { id: 'debt', label: 'Liens' },
];

type Row = [string, Child] | null | false | undefined;

/** Label / value rows; rows with nothing to show are left out. */
function rows(list: Row[]): HTMLElement | null {
  const items = list.filter((r): r is [string, Child] => !!r && r[1] != null && r[1] !== '' && r[1] !== '—');
  return items.length
    ? h('dl', { class: 'pp-rows' }, items.map(([k, v]) => h('div', { class: 'pp-row' }, h('dt', null, k), h('dd', null, v))))
    : null;
}

/** A titled block of a tab; nothing when it would be empty. */
function group(title: string | null, ...children: (HTMLElement | null)[]): HTMLElement | null {
  const kids = children.filter((c): c is HTMLElement => !!c);
  return kids.length ? h('section', { class: 'pp-group' }, title ? h('h3', null, title) : null, ...kids) : null;
}

const note = (text: string | null | undefined): HTMLElement | null => (text ? h('p', { class: 'pp-note' }, text) : null);
const has = (v: number | null | undefined): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;
const num = (v: unknown): number | null => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const ym = (year: number, month: number) => (month >= 1 && month <= 12 ? `${MONTHS[month - 1]} ${year}` : String(year));

/**
 * The property page: a header with the four numbers that matter most, then tabs that hold every
 * field on record (the tax roll, every transfer, the owner and their state record, flood zone,
 * liens). Rows are plain label and value; anything a parcel does not have is left out.
 */
export class Drawer {
  readonly el: HTMLElement;
  private head: HTMLElement;
  private tabBar: HTMLElement;
  private scroller: HTMLElement;
  private panes = new Map<TabId, HTMLElement>();
  private tabButtons = new Map<TabId, HTMLButtonElement>();
  private tab: TabId = 'overview';
  /** The header's Save button, while a record is shown. */
  private saveBtn: HTMLButtonElement | null = null;
  /** A tab asked for before its data has loaded (a radar ring opens its parcel on the Radar tab). */
  private wanted: TabId | null = null;
  private back: string | null = null;
  private last: { r: ParcelRecord; portfolio: Portfolio | null | undefined; focus: boolean } | null = null;
  private rec: PropertyRecord | null = null;
  private recPid: string | null = null;
  private recState: 'none' | 'loading' | 'ready' = 'none';
  /** The parcel's radar items (rezonings, development cases, public land deals), once loaded. */
  private radar: RadarItem[] = [];

  constructor(
    root: HTMLElement,
    private manifest: Manifest,
    private handlers: DrawerHandlers,
    private aerial: AerialCard,
    private data: DataStore,
    private entity: EntityCard | null = null,
    private signalChips: SignalChips | null = null,
    private debt: DebtCard | null = null,
  ) {
    this.el = root;
    this.el.classList.add('pp');
    this.head = h('header', { class: 'pp-head' });
    this.tabBar = h('nav', { class: 'pp-tabs', role: 'tablist', 'aria-label': 'Property record' });
    for (const t of TABS) {
      const b = h('button', { type: 'button', role: 'tab', class: 'pp-tab', 'aria-selected': 'false', onclick: () => this.pickTab(t.id) }, t.label) as HTMLButtonElement;
      this.tabButtons.set(t.id, b);
      this.tabBar.append(b);
      this.panes.set(t.id, h('div', { class: 'pp-pane', role: 'tabpanel', hidden: true }));
    }
    this.scroller = h('div', { class: 'pp-scroll' }, ...this.panes.values());
    root.append(this.head, this.tabBar, this.scroller);
    if (debt) {
      // A parcel's liens arrive after it renders: show their tab and the overview's pointer to it.
      debt.onLoad = (pid, any) => {
        if (any && this.last?.r.parcel_id === pid) this.render(this.last.r, this.last.portfolio, this.last.focus);
      };
    }
  }

  get isOpen(): boolean {
    return this.el.classList.contains('open');
  }

  open(): void {
    this.el.classList.add('open');
    this.el.setAttribute('aria-hidden', 'false');
    document.body.classList.add('drawer-open');
  }

  close(): void {
    this.el.classList.remove('open');
    this.el.setAttribute('aria-hidden', 'true');
    document.body.classList.remove('drawer-open');
    this.wanted = null;
  }

  /** Open the next parcel on this tab (a radar ring opens its parcel on the Radar tab), once it has something to show. */
  preferTab(id: TabId): void {
    this.tab = id;
    this.wanted = id;
  }

  private pickTab(id: TabId): void {
    this.wanted = null;
    this.setTab(id);
  }

  /** Show "Back to <owner>" at the top while this parcel was opened from an owner profile. */
  setBack(label: string | null): void {
    this.back = label;
  }

  private setTab(id: TabId): void {
    this.tab = id;
    for (const [tid, b] of this.tabButtons) {
      b.setAttribute('aria-selected', String(tid === id));
      b.classList.toggle('on', tid === id);
    }
    for (const [tid, p] of this.panes) p.hidden = tid !== id;
    this.scroller.scrollTop = 0;
    // On a phone the whole sheet scrolls: bring the tab bar back to the top of it.
    if (this.el.scrollTop > this.tabBar.offsetTop) this.el.scrollTop = this.tabBar.offsetTop;
    // The aerial map was laid out while hidden: size it now that it shows.
    if (id === 'overview' && this.last) this.aerial.show(this.last.r.parcel_id, this.last.r.bbox);
  }

  private syncDebtTab(pid: string): void {
    const show = !!this.debt?.enabled && this.debt.hasItems(pid);
    const b = this.tabButtons.get('debt')!;
    b.hidden = !show;
    b.textContent = this.debt?.title ?? 'Liens';
    if (!show && this.tab === 'debt') this.setTab('overview');
  }

  private headButtons(r?: ParcelRecord): HTMLElement {
    this.saveBtn = r
      ? (h('button', { type: 'button', class: 'icon-btn pp-save', 'aria-label': 'Save to a folder', onclick: () => this.handlers.onSave(this.saveBtn!, r) }, icon('save', 15)) as HTMLButtonElement)
      : null;
    this.syncSaved();
    return h(
      'div',
      { class: 'pp-actions' },
      this.saveBtn,
      h('button', { type: 'button', class: 'icon-btn', title: 'Copy a link to this property', 'aria-label': 'Copy link', onclick: () => this.handlers.onCopyLink() }, icon('link', 15)),
      h('button', { type: 'button', class: 'icon-btn', title: 'Print or save a one-page brief', 'aria-label': 'Export property brief', onclick: () => this.handlers.onExport() }, icon('print', 15)),
      h('button', { type: 'button', class: 'icon-btn', title: 'Close', 'aria-label': 'Close property panel', onclick: () => this.handlers.onClose() }, icon('close', 15)),
    );
  }

  private backButton(): HTMLElement | null {
    return this.back
      ? h('button', { type: 'button', class: 'pp-back', onclick: () => this.handlers.onBack() }, icon('back', 14), h('span', null, `Back to ${this.back}`))
      : null;
  }

  showLoading(hint?: TileProps): void {
    clear(this.head);
    this.head.append(
      this.headButtons(),
      this.backButton() ?? '',
      h('div', { class: 'pp-kicker' }, hint ? CLASS_BADGE[hint.cls] ?? hint.cls : ' '),
      h('h2', { class: 'pp-addr' }, hint?.addr || 'Loading…'),
      h('div', { class: 'skeleton' }),
    );
    for (const p of this.panes.values()) clear(p);
    this.panes.get(this.tab)!.append(h('div', { class: 'dr-loading' }, h('span', { class: 'spinner' }), 'Loading the property record'));
    this.open();
  }

  showError(message: string): void {
    clear(this.head);
    this.head.append(this.headButtons());
    for (const p of this.panes.values()) clear(p);
    this.aerial.hide();
    this.panes.get(this.tab)!.append(h('p', { class: 'dr-error' }, message));
    this.open();
  }

  /** portfolio: undefined = still resolving, null = no other parcels. */
  render(r: ParcelRecord, portfolio: Portfolio | null | undefined, focus: boolean): void {
    const samePid = this.last?.r.parcel_id === r.parcel_id;
    const scrollTop = samePid ? this.scroller.scrollTop : 0;
    this.last = { r, portfolio, focus };
    if (this.recPid !== r.parcel_id) this.loadRecord(r);

    this.renderHead(r);
    const m = this.manifest;
    const build: Record<TabId, () => (HTMLElement | null)[]> = {
      overview: () => this.overview(r, portfolio),
      building: () => this.building(r),
      value: () => this.value(r, m),
      sales: () => this.sales(r, m),
      owner: () => this.owner(r, portfolio, focus),
      debt: () => this.debtPane(r),
      radar: () => this.radarPane(),
    };
    for (const t of TABS) {
      const pane = this.panes.get(t.id)!;
      clear(pane);
      pane.append(...build[t.id]().filter((x): x is HTMLElement => !!x));
    }
    this.syncDebtTab(r.parcel_id);
    this.tabButtons.get('radar')!.hidden = !this.radar.length;
    if (this.wanted && !this.tabButtons.get(this.wanted)!.hidden) {
      this.setTab(this.wanted);
      this.wanted = null;
    } else if (!this.tabButtons.get(this.tab)!.hidden) this.setTab(this.tab);
    else this.setTab('overview');
    this.scroller.scrollTop = scrollTop;
    this.open();
  }

  /** The full roll record, transfers, flood zone and coast distance: fetched once per parcel. */
  private loadRecord(r: ParcelRecord): void {
    this.recPid = r.parcel_id;
    this.rec = null;
    this.radar = [];
    if (this.manifest.radar) {
      const rpid = r.parcel_id;
      void this.data.radarFor(rpid).then((items) => {
        if (this.recPid !== rpid) return;
        if (!items.length) {
          this.wanted = null;
          return;
        }
        this.radar = [...items].sort((a, b) => (b.date ?? '').localeCompare(a.date ?? ''));
        if (this.last?.r.parcel_id === rpid) this.render(this.last.r, this.last.portfolio, this.last.focus);
      }, () => undefined);
    }
    this.recState = this.manifest.records ? 'loading' : 'none';
    if (!this.manifest.records) return;
    const pid = r.parcel_id;
    this.data.record(pid, { JV: r.just_value ?? null, AV_NSD: r.assessed_value ?? null }).then(
      (rec) => {
        if (this.recPid !== pid) return;
        this.rec = rec;
        this.recState = 'ready';
        if (this.last?.r.parcel_id === pid) this.render(this.last.r, this.last.portfolio, this.last.focus);
      },
      () => {
        if (this.recPid !== pid) return;
        this.recState = 'none';
      },
    );
  }

  /** The Save button shows whether this parcel is in a folder (call when the folders change). */
  syncSaved(): void {
    const b = this.saveBtn;
    const pid = this.last?.r.parcel_id;
    if (!b || !pid) return;
    const names = this.handlers.savedIn(pid);
    b.classList.toggle('on', names.length > 0);
    b.setAttribute('aria-pressed', String(names.length > 0));
    b.title = names.length ? `Saved in ${names.join(', ')}` : 'Save to a folder';
  }

  private renderHead(r: ParcelRecord): void {
    const m = this.manifest;
    const county = COUNTY_META[r.county_code];
    const nominal = isNominal(r.just_value, m);
    const use = r.use_description || CLASS_BADGE[r.asset_class] || r.asset_class;
    const units = unitsApply(r.asset_class, r.use_code) && has(r.residential_units) ? r.residential_units : null;
    const stats: [string, string][] = [
      ['Market value', nominal ? 'Nominal' : money(r.just_value)],
      units ? ['Units', int(units)] : ['Building', has(r.tot_lvg_area) ? `${r.tot_lvg_area >= 100_000 ? compact(r.tot_lvg_area) : int(r.tot_lvg_area)} SF` : '—'],
      ['Lot', has(r.lnd_sqfoot) ? acres(r.lnd_sqfoot) : '—'],
      ['Built', has(r.act_yr_blt) ? String(r.act_yr_blt) : '—'],
    ];
    clear(this.head);
    this.head.append(
      this.headButtons(r),
      this.backButton() ?? '',
      h(
        'div',
        { class: 'pp-kicker' },
        h('i', { class: 'pp-sw', style: { background: CLASS_COLORS[r.asset_class] ?? CLASS_FALLBACK } }),
        [use, county?.name].filter(Boolean).join(' · '),
      ),
      h('h2', { class: 'pp-addr' }, r.site_address || 'No site address'),
      h(
        'div',
        { class: 'pp-sub' },
        h('span', null, [titleCase(r.site_city), r.site_zip ? `FL ${r.site_zip}` : 'FL'].filter(Boolean).join(', ')),
        h(
          'button',
          {
            type: 'button',
            class: 'pp-pid',
            title: 'Copy the parcel ID',
            onclick: () => void navigator.clipboard?.writeText(r.parcel_id).catch(() => undefined),
          },
          parcelId(r.parcel_id, r.county_code),
          icon('copy', 12),
        ),
      ),
      h(
        'dl',
        { class: 'pp-stats' },
        stats.map(([k, v]) => h('div', { class: `pp-stat${v === 'Nominal' ? ' nominal' : ''}` }, h('dt', null, k), h('dd', null, v))),
      ),
    );
  }

  // ---- Tabs ------------------------------------------------------------------------------------

  private overview(r: ParcelRecord, portfolio: Portfolio | null | undefined): (HTMLElement | null)[] {
    const m = this.manifest;
    const hold = holdInfo(r, m);
    const flags = signals(r, m);
    const deal = this.signalChips?.enabled ? this.signalChips.show(r.parcel_id) : null;
    deal?.classList.add('pp-signals');
    this.aerial.show(r.parcel_id, r.bbox);
    const debtTab = this.debt?.enabled && this.debt.hasItems(r.parcel_id);
    return [
      isNominal(r.just_value, m) ? this.nominalNote(r, portfolio) : null,
      this.aerial.el,
      group(
        null,
        rows([
          ['Type', r.use_description || CLASS_BADGE[r.asset_class] || r.asset_class],
          ['Owner', h('button', { type: 'button', class: 'pp-link', onclick: () => this.pickTab('owner') }, r.owner_name || 'Not reported')],
          ['Last sale', r.last_sale_price != null ? `${moneyFull(r.last_sale_price)} · ${saleDate(r.last_sale_year, r.last_sale_month)}` : 'Not on record'],
          ['Held', hold.text],
          ['Assessed value', r.assessed_value != null && !isNominal(r.just_value, m) ? moneyFull(r.assessed_value) : null],
          ['Flood zone', floodText(this.rec?.flood ?? null)],
          ['Distance to coast', this.rec?.coast != null ? `${this.rec.coast < 0.1 ? 'Under 0.1' : this.rec.coast.toFixed(1)} mi` : null],
          debtTab ? [this.debt!.title, h('button', { type: 'button', class: 'pp-link', onclick: () => this.pickTab('debt') }, 'On record: see the tab')] : null,
          this.radar.length
            ? ['Radar', h('button', { type: 'button', class: 'pp-link', onclick: () => this.pickTab('radar') }, `${this.radar[0]!.label}${this.radar[0]!.date ? ` · ${radarDate(this.radar[0]!.date)}` : ''}${this.radar.length > 1 ? ` (+${this.radar.length - 1})` : ''}`)]
            : null,
        ]),
      ),
      flags.length || deal ? this.signalGroup(flags, deal) : null,
    ];
  }

  private building(r: ParcelRecord): (HTMLElement | null)[] {
    const rec = this.rec;
    const units = unitsApply(r.asset_class, r.use_code) && has(r.residential_units) ? r.residential_units : null;
    const far = has(r.tot_lvg_area) && has(r.lnd_sqfoot) ? (r.tot_lvg_area / r.lnd_sqfoot).toFixed(2) : null;
    const lat = r.lat?.toFixed(6);
    const lon = r.lon?.toFixed(6);
    return [
      group(
        'Building',
        rows([
          ['Year built', has(r.act_yr_blt) ? String(r.act_yr_blt) : null],
          ['Effective year built', has(r.eff_yr_blt) && r.eff_yr_blt !== r.act_yr_blt ? String(r.eff_yr_blt) : null],
          ['Building area', has(r.tot_lvg_area) ? sqft(r.tot_lvg_area) : null],
          ['Buildings', has(r.no_buldng) ? int(r.no_buldng) : null],
          ['Residential units', units ? int(units) : null],
          ['Floor area ratio', far],
          ...rollRows(rec, ['IMP_QUAL', 'CONST_CLAS', 'DT_LAST_IN']),
        ]),
      ),
      group(
        'Land',
        rows([
          ['Lot area', has(r.lnd_sqfoot) ? `${int(r.lnd_sqfoot)} SF` : null],
          ['Acres', has(r.lnd_sqfoot) ? (r.lnd_sqfoot / 43560).toFixed(r.lnd_sqfoot >= 435600 ? 1 : 3) : null],
          ['Land use', r.use_code ? `${r.use_description} (state code ${r.use_code})` : r.use_description],
          ...rollRows(rec, ['PA_UC', 'LND_UNTS_C', 'NO_LND_UNT', 'PUBLIC_LND', 'PAR_SPLT', 'DISTR_CD', 'DISTR_YR']),
        ]),
      ),
      group(
        'Location',
        rows([
          ['Address', r.site_address],
          ...rollRows(rec, ['PHY_ADDR2']),
          ['City', titleCase(r.site_city)],
          ['ZIP', r.site_zip],
          ['County', COUNTY_META[r.county_code]?.name ?? String(r.county_code)],
          ...rollRows(rec, ['TRS', 'CENSUS_BK', 'NBRHD_CD', 'MKT_AR', 'TAX_AUTH_C']),
          ['Flood zone', floodText(rec?.flood ?? null)],
          ['Coastal high-hazard (V) share', rec?.flood && rec.flood.v >= 0.05 ? pct(rec.flood.v) : null],
          ['Distance to coast', rec?.coast != null ? `${rec.coast.toFixed(2)} mi` : null],
          ['Coordinates', lat && lon ? `${lat}, ${lon}` : null],
        ]),
      ),
      group('Legal description', r.legal_desc ? h('p', { class: 'pp-text' }, r.legal_desc) : null),
      group('Identifiers', rows([['Parcel ID', parcelId(r.parcel_id, r.county_code)], ...rollRows(rec, ['ALT_KEY', 'PARCELNO', 'SPC_CIR_CD', 'SPC_CIR_YR', 'SPC_CIR_TX'])])),
      this.recState === 'loading' ? h('div', { class: 'dr-loading sm' }, h('span', { class: 'spinner' }), 'Loading the full roll record') : null,
    ];
  }

  private value(r: ParcelRecord, m: Manifest): (HTMLElement | null)[] {
    const rec = this.rec;
    const nominal = isNominal(r.just_value, m);
    const gap = has(r.just_value) && r.assessed_value != null && !nominal ? 1 - r.assessed_value / r.just_value : null;
    const roll = rec?.roll ?? {};
    const tv = num(roll.TV_NSD);
    const year = m.records?.assessment_year ?? (r.tax_roll_year ? String(r.tax_roll_year) : null);
    return [
      group(
        'Market value',
        rows([
          ['Market (just) value', moneyFull(r.just_value)],
          ['Land', r.land_value != null ? moneyFull(r.land_value) : null],
          ['Buildings and improvements', r.building_value != null ? moneyFull(r.building_value) : null],
          ...rollRows(rec, ['SPEC_FEAT_', 'NCONST_VAL', 'DEL_VAL', 'JV_CHNG', 'JV_CHNG_CD']),
          ['Value per building SF', nominal ? null : psf(r.just_value, r.tot_lvg_area)],
          ['Land value per SF', psf(r.land_value, r.lnd_sqfoot)],
          ['Building-to-land value', nominal ? null : ratio(r.bldg_to_land_ratio)],
        ]),
      ),
      group(
        'Assessed and taxable',
        rows([
          ['Assessed, non-school', r.assessed_value != null ? moneyFull(r.assessed_value) : null],
          ...rollRows(rec, ['AV_SD']),
          ['Taxable, non-school', tv != null ? (tv === 0 ? '$0 (exempt)' : moneyFull(tv)) : null],
          ['Taxable, school', num(roll.TV_SD) != null ? (num(roll.TV_SD) === 0 ? '$0 (exempt)' : moneyFull(num(roll.TV_SD))) : null],
          ['Assessed below market', gap != null && gap >= 0.005 ? `${pct(gap)}` : null],
          ...rollRows(rec, ['SPASS_CD']),
        ]),
        note(year ? `${year} tax roll.` : null),
      ),
      group('Classification', rows(classifiedRows(rec, r.just_value))),
      group('Homestead transfer', rows(rollRows(rec, ['ASS_TRNSFR', 'PREV_HMSTD', 'ASS_DIF_TR', 'CONO_PRV_H', 'PARCEL_ID_', 'YR_VAL_TRN', 'APP_STAT', 'CO_APP_STA']))),
      this.recState === 'loading' ? h('div', { class: 'dr-loading sm' }, h('span', { class: 'spinner' }), 'Loading the full roll record') : null,
    ];
  }

  private sales(r: ParcelRecord, m: Manifest): (HTMLElement | null)[] {
    const hold = holdInfo(r, m);
    const nominal = isNominal(r.just_value, m);
    const vsSale = has(r.last_sale_price) && has(r.just_value) && !nominal ? r.just_value / r.last_sale_price - 1 : null;
    const rec = this.rec;
    const recorded = rollSales(rec);
    // Every transfer on file, newest first; the roll's own two latest add their recording details.
    let transfers: Transfer[] = rec?.sales ?? [];
    if (!transfers.length && r.last_sale_year) {
      transfers = [{ year: r.last_sale_year, month: r.last_sale_month ?? 0, price: r.last_sale_price ?? 0, qual: r.last_sale_qual_cd ?? '', source: '' }];
    }
    const extra = (t: Transfer) => recorded.find((s) => s.year === t.year && (s.month === t.month || !t.month) && s.price === t.price);
    for (const s of recorded) {
      if (!transfers.some((t) => t.year === s.year && t.price === s.price && (t.month === s.month || !t.month))) {
        transfers = [...transfers, { year: s.year, month: s.month, price: s.price, qual: s.qual, source: 'tax roll' }];
      }
    }
    transfers = [...transfers].sort((a, b) => b.year - a.year || b.month - a.month);
    const sources = [...new Set(transfers.map((t) => t.source).filter((s) => s && s !== 'latest sale' && s !== 'tax roll'))];
    const table = transfers.length
      ? h(
          'table',
          { class: 'pp-table' },
          h('thead', null, h('tr', null, h('th', null, 'Date'), h('th', { class: 'num' }, 'Price'), h('th', null, 'Type'))),
          h(
            'tbody',
            null,
            transfers.map((t) => {
              const x = extra(t);
              const detail = x ? [recording(x), x.vacant, x.multi, x.change ? `Changed after sale: ${x.change.toLowerCase()}` : ''].filter(Boolean).join(' · ') : '';
              return h(
                'tr',
                null,
                h('td', null, ym(t.year, t.month)),
                h('td', { class: 'num' }, t.price > 0 ? moneyFull(t.price) : '$0'),
                h('td', { title: qualLong(t.qual || x?.qual) || null }, qualShort(t.qual || x?.qual) || (t.price < 100 ? 'Nominal transfer' : ''), detail ? h('small', null, detail) : null),
              );
            }),
          ),
        )
      : h('p', { class: 'pp-note' }, 'No transfer on record.');
    return [
      group(
        null,
        rows([
          ['Last sale', r.last_sale_price != null ? `${moneyFull(r.last_sale_price)} · ${saleDate(r.last_sale_year, r.last_sale_month)}` : 'Not on record'],
          ['Held', hold.minimum ? `${hold.text} (at least)` : hold.text],
          ['Sale price per building SF', psf(r.last_sale_price, r.tot_lvg_area)],
          ['Market value vs. last sale', signedPct(vsSale)],
        ]),
      ),
      group('Transfers', table, note(sources.length ? `From ${sources.join('; ')}.` : null)),
    ];
  }

  private owner(r: ParcelRecord, portfolio: Portfolio | null | undefined, focus: boolean): (HTMLElement | null)[] {
    const lookups = (): Child[] => [lookupRow(r.owner_name, r.county_code)];
    return [
      group(
        null,
        rows([
          ['Owner', h('span', { class: 'pp-owner' }, r.owner_name || 'Not reported', entityBadge(r.owner_name))],
          ['Mailing address', r.owner_addr ? h('span', { class: 'pp-owner' }, r.owner_addr, copyButton(r.owner_addr, 'mailing address')) : null],
          ...rollRows(this.rec, ['OWN_STATE_', 'FIDU_NAME', 'FIDU_ADDR1', 'FIDU_ADDR2', 'FIDU_CITY', 'FIDU_STATE', 'FIDU_ZIPCD', 'FIDU_CD']),
        ]),
        h(
          'div',
          { class: 'pp-buttons' },
          h('button', { type: 'button', class: 'btn solid sm', onclick: () => this.handlers.onOwnerProfile() }, icon('user', 14), 'Owner profile'),
          h(
            'button',
            { type: 'button', class: `btn ghost sm${focus ? ' on' : ''}`, 'aria-pressed': String(focus), onclick: () => this.handlers.onToggleFocus() },
            icon('focus', 14),
            focus ? 'Highlighted on map' : 'Highlight on map',
          ),
        ),
      ),
      group('State business record', this.entity?.enabled ? this.entity.show(r.parcel_id, lookups) : h('div', null, ...lookups().filter((x): x is HTMLElement => x instanceof HTMLElement))),
      this.portfolioGroup(r, portfolio),
    ];
  }

  /** Every radar item on this parcel, newest first: what, who decides, the change, when, and the record. */
  private radarPane(): (HTMLElement | null)[] {
    return this.radar.map((x) => {
      const steps = [...x.steps].reverse();
      return h(
        'section',
        { class: 'pp-group rd-item' },
        h('div', { class: 'rd-kind' }, h('i', { class: 'rd-sw', style: { borderColor: RADAR_COLORS[RADAR_GROUP[x.kind]] } }), x.label),
        h('p', { class: 'rd-title' }, x.title),
        rows([
          ['Government', x.body ? `${x.gov} · ${x.body}` : x.gov],
          ['Case', x.case],
          ['Change', changeText(x) || null],
          ['Acreage', x.acres ? `${x.acres.toLocaleString('en-US', { maximumFractionDigits: 2 })} ac` : null],
          ['Address', x.addr],
          [isUpcoming(x.date) ? 'Scheduled' : 'Latest', [x.status, radarDate(x.date)].filter(Boolean).join(' · ') || null],
          ['Placed by', x.how],
        ]),
        steps.length > 1
          ? h(
              'ol',
              { class: 'rd-steps' },
              steps.map(([d, stage, status, url]) =>
                h('li', null, h('span', null, radarDate(d)), extLink(url, { class: 'rd-step' }, [stage, status].filter(Boolean).join(' · ') || 'Agenda item')),
              ),
            )
          : null,
        x.url ? h('div', { class: 'pp-buttons' }, extLink(x.url, { class: 'btn ghost sm ext' }, icon('external', 13), 'Official record')) : null,
      );
    });
  }

  private debtPane(r: ParcelRecord): (HTMLElement | null)[] {
    if (!this.debt?.enabled) return [];
    return [this.debt.show(r.parcel_id)];
  }

  // ---- Pieces ----------------------------------------------------------------------------------

  /** Screening flags and deal signals in one list (the group hides itself when both are empty). */
  private signalGroup(flags: string[], deal: HTMLElement | null): HTMLElement {
    return h(
      'section',
      { class: 'pp-group pp-sig' },
      h('h3', null, 'Signals'),
      flags.length ? h('ul', { class: 'pp-signals' }, flags.map((s) => h('li', null, s))) : null,
      deal,
    );
  }

  /** The nominal-value callout, with the valued parcel it most likely belongs to. */
  private nominalNote(r: ParcelRecord, portfolio: Portfolio | null | undefined): HTMLElement {
    const parent = parentSite(r, portfolio, this.manifest);
    return h(
      'div',
      { class: 'pp-callout', role: 'note' },
      h('b', null, 'Nominal value'),
      h('span', null, `Assessed at ${moneyFull(r.just_value)}: most likely common area or part of another parcel.`),
      parent
        ? h(
            'button',
            { type: 'button', class: 'pp-link', onclick: () => this.handlers.onSelectItem(parent.item) },
            `Open ${parent.item.site_address || 'the main parcel'} (${money(parent.item.just_value)}, ${Math.round(parent.metres)} m away)`,
          )
        : null,
    );
  }

  private portfolioGroup(r: ParcelRecord, p: Portfolio | null | undefined): HTMLElement | null {
    const m = this.manifest;
    if (p === undefined) return group('Other properties', h('div', { class: 'dr-loading sm' }, h('span', { class: 'spinner' }), 'Finding them'));
    if (p === null) return group('Other properties', note(`None in ${area(m).the} with this owner name or mailing address.`));
    const counties = Object.entries(p.counties)
      .sort((a, b) => b[1] - a[1])
      .map(([co, n]) => `${COUNTY_META[Number(co)]?.name ?? co} ${n}`)
      .join(' · ');
    const by: string[] = [];
    if (p.byName) by.push(`${int(p.byName.count)} by owner name`);
    if (p.byAddr) by.push(`${int(p.byAddr.count)} by mailing address`);
    return group(
      'Other properties',
      rows([
        ['Portfolio', portfolioSummary(p)],
        ['Matched', by.join(', ')],
        ['Size', portfolioMetrics(p)],
        ['Counties', counties],
      ]),
      p.byAddr?.agent ? note('Many owners share this mailing address: it may be a manager or registered agent rather than one owner.') : null,
      h('div', { class: 'pp-buttons' }, h('button', { type: 'button', class: 'btn ghost sm', onclick: () => this.handlers.onFitPortfolio(p.items) }, icon('fit', 14), 'Show all on the map')),
      h(
        'ol',
        { class: 'pf-list' },
        p.items.map((it) => {
          const current = it.parcel_id === r.parcel_id;
          const otherName = it.owner_name && it.owner_name !== r.owner_name;
          return h(
            'li',
            null,
            h(
              'button',
              { type: 'button', class: `pf-item${current ? ' current' : ''}`, 'aria-current': current ? 'true' : null, onclick: () => this.handlers.onSelectItem(it) },
              h('i', { class: 'pf-sw', style: { background: CLASS_COLORS[it.asset_class] ?? CLASS_FALLBACK } }),
              h(
                'span',
                { class: 'pf-main' },
                h('span', { class: 'pf-addr' }, it.site_address || 'No site address'),
                h('span', { class: 'pf-sub' }, [titleCase(it.site_city), CLASS_SHORT[it.asset_class] ?? it.asset_class, otherName ? it.owner_name : null].filter(Boolean).join(' · ')),
              ),
              isNominal(it.just_value, m) ? h('span', { class: 'pf-val nominal' }, 'Nominal') : h('span', { class: 'pf-val' }, money(it.just_value)),
            ),
          );
        }),
      ),
      p.exact ? null : note(`The ${int(p.items.length)} highest-value of them.`),
    );
  }
}
