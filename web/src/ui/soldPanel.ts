import { CLASS_COLORS, CLASS_FALLBACK, CLASS_SHORT, COUNTY_META } from '../config';
import { clear, h } from '../dom';
import { int, money, titleCase } from '../format';
import { nominalMax } from '../map/layers';
import type { IndexRow } from '../parcelIndex';
import { matcher } from '../results';
import { SOLD_MIN_PRICE, recentSales, salesThrough, soldReady, soldSince } from '../sold';
import type { Store } from '../state';
import type { AppState, Bbox, Manifest } from '../types';

const SHOWN = 80;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const ym = (y: number, m: number | null | undefined): string => (m ? `${MONTHS[m - 1]} ${y}` : String(y));

export interface SoldPanelHandlers {
  viewBbox(): Bbox;
  /** Load the parcel table (the sales come from it) if it isn't yet. */
  ensure(): Promise<void>;
  /** Go to a sold parcel. */
  onPick(r: IndexRow): void;
}

/**
 * Recently sold: parcels whose last sale ($10,000 and up) closed in the last 12 months, in the map view
 * and within the other filters, newest first. The switch shows only them on the map (the "Sold in
 * the last 12 months" filter).
 */
export class SoldPanel {
  readonly el: HTMLElement;
  private show: HTMLInputElement;
  private sum: HTMLElement;
  private note: HTMLElement;
  private list: HTMLElement;

  constructor(
    private manifest: Manifest,
    private store: Store<AppState>,
    private handlers: SoldPanelHandlers,
  ) {
    this.show = h('input', { type: 'checkbox', role: 'switch', onchange: () => this.setShown(this.show.checked) }) as HTMLInputElement;
    this.sum = h('p', { class: 'rd-sum' });
    this.note = h('p', { class: 'sd-note' });
    this.list = h('ol', { class: 'rd-list' });
    this.el = h(
      'div',
      { class: 'rd-panel sd-panel' },
      h('label', { class: 'switch rd-show' }, this.show, h('span', { class: 'switch-track', 'aria-hidden': 'true' }), h('span', { class: 'switch-label' }, 'Show only these on the map')),
      this.sum,
      this.list,
      this.note,
    );
    this.sync();
    store.subscribe((s, prev) => {
      if (s.filters === prev.filters && s.search === prev.search) return;
      this.sync();
      this.refresh();
    });
  }

  async open(): Promise<void> {
    this.sync();
    if (!soldReady()) {
      this.sum.textContent = 'Loading sales…';
      await this.handlers.ensure();
    }
    this.refresh();
  }

  private sync(): void {
    this.show.checked = this.store.get().filters.presets.includes('sold');
  }

  private setShown(on: boolean): void {
    const f = this.store.get().filters;
    const presets = on ? [...new Set([...f.presets, 'sold' as const])] : f.presets.filter((p) => p !== 'sold');
    this.store.set({ filters: { ...f, presets } });
  }

  /** The sales in view that pass the other filters (the panel lists sales whether or not its switch is on). */
  refresh(): void {
    if (!soldReady()) return;
    const s = this.store.get();
    const others = { ...s.filters, presets: s.filters.presets.filter((p) => p !== 'sold') };
    const keep = matcher(others, s.search, nominalMax(this.manifest), this.handlers.viewBbox());
    const rows = recentSales().filter(keep);
    // A sale of several parcels carries its whole price on each one: count each deal (owner, month, price) once.
    const deals = new Map(rows.map((r) => [`${r.onk ?? r.own}|${r.sy}|${r.sm}|${r.sp}`, r.sp ?? 0]));
    const total = [...deals.values()].reduce((a, v) => a + v, 0);
    const since = soldSince();
    this.sum.textContent = `${int(rows.length)} sold in view${rows.length ? `, ${money(total)} in all` : ''} · since ${ym(since.y, since.m)}, $${SOLD_MIN_PRICE.toLocaleString('en-US')} and up`;

    // How far the county sale records run: the latest month overall, and the counties well behind it.
    const t = salesThrough();
    const latest = [...t.values()].reduce<{ y: number; m: number } | null>((a, b) => (!a || b.y > a.y || (b.y === a.y && b.m > a.m) ? b : a), null);
    const behind = [...t.entries()].filter(([, v]) => latest && (latest.y - v.y) * 12 + (latest.m - v.m) >= 2).map(([co, v]) => `${COUNTY_META[co]?.name ?? co} through ${ym(v.y, v.m)}`);
    this.note.textContent = latest ? `Sale records run through ${ym(latest.y, latest.m)}${behind.length ? `; ${behind.join(', ')}` : ''}.` : '';

    clear(this.list);
    for (const r of rows.slice(0, SHOWN)) {
      this.list.append(
        h(
          'li',
          null,
          h(
            'button',
            { type: 'button', class: 'rd-row', onclick: () => this.handlers.onPick(r) },
            h('span', { class: 'rd-row-top' }, h('i', { class: 'sd-sw', style: { background: CLASS_COLORS[r.cls] ?? CLASS_FALLBACK } }), h('b', null, r.addr || 'No site address'), h('span', { class: 'rd-date' }, money(r.sp))),
            h('span', { class: 'rd-row-meta' }, [ym(r.sy ?? 0, r.sm), CLASS_SHORT[r.cls] ?? r.cls, titleCase(r.city)].filter(Boolean).join(' · ')),
            r.own ? h('span', { class: 'rd-row-meta' }, r.own) : null,
          ),
        ),
      );
    }
    if (rows.length > SHOWN) this.list.append(h('li', { class: 'rd-more' }, `Zoom in to see the other ${int(rows.length - SHOWN)}.`));
    if (!rows.length) this.list.append(h('li', { class: 'rd-more' }, 'No sales of $10,000 or more in this view in the last 12 months.'));
  }
}
