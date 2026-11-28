import type { DataStore } from '../data';
import { clear, extLink, h, icon } from '../dom';
import { int } from '../format';
import type { RadarLayer } from '../map/radarLayer';
import { RADAR_COLORS, RADAR_GROUP, RADAR_GROUP_LABEL, changeText, isUpcoming, radarDate, type RadarItem } from '../radar';
import { loadUi, saveUi } from '../state';
import type { Bbox, Manifest } from '../types';

type Group = keyof typeof RADAR_COLORS;
const GROUPS: Group[] = ['zoning', 'development', 'land'];
const SHOWN = 80;

export interface RadarPanelHandlers {
  /** The layer, once the map has made it. */
  layer(): RadarLayer | null;
  viewBbox(): Bbox;
  /** Go to an item: its parcel's page when it is in the dataset, else its card on the map. */
  onPick(x: RadarItem): void;
}

/**
 * The Radar panel: rings on the map for rezonings, land-use changes, development applications and
 * public land deals, a switch per kind (the three colors are the legend), and the items in the map
 * view, upcoming hearings first.
 */
export class RadarPanel {
  readonly el: HTMLElement;
  private show: HTMLInputElement;
  private boxes = new Map<Group, HTMLInputElement>();
  private counts = new Map<Group, HTMLElement>();
  private sum: HTMLElement;
  private list: HTMLElement;
  /** Items whose record names no parcel or address (only cross streets or an area): listed, not drawn. */
  private off: HTMLDetailsElement;
  private offSum: HTMLElement;
  private offList: HTMLElement;
  private offKey = '';
  private items: RadarItem[] = [];
  private loaded = false;
  /** The layer that has the items (the map makes it once it is ready, maybe after the panel loaded). */
  private fed: RadarLayer | null = null;
  private ui = loadUi({ radar: { on: true, groups: GROUPS as string[] } });

  constructor(
    private manifest: Manifest,
    private data: DataStore,
    private handlers: RadarPanelHandlers,
  ) {
    this.show = h('input', { type: 'checkbox', role: 'switch', onchange: () => this.setOn(this.show.checked) }) as HTMLInputElement;
    this.show.checked = this.ui.radar.on;
    this.sum = h('p', { class: 'rd-sum' });
    this.list = h('ol', { class: 'rd-list' });
    this.offSum = h('span');
    this.offList = h('ol', { class: 'rd-list' });
    this.off = h('details', { class: 'rd-off', hidden: true }, h('summary', null, this.offSum, icon('chevron', 14)), this.offList) as HTMLDetailsElement;
    const kinds = h(
      'ul',
      { class: 'rd-kinds' },
      GROUPS.map((g) => {
        const box = h('input', { type: 'checkbox', onchange: () => this.applyGroups() }) as HTMLInputElement;
        box.checked = this.ui.radar.groups.includes(g);
        this.boxes.set(g, box);
        const n = h('span', { class: 'switch-count' });
        this.counts.set(g, n);
        return h('li', null, h('label', null, box, h('i', { class: 'rd-sw', style: { borderColor: RADAR_COLORS[g] } }), RADAR_GROUP_LABEL[g], n));
      }),
    );
    this.el = h(
      'div',
      { class: 'rd-panel' },
      h('label', { class: 'switch rd-show' }, this.show, h('span', { class: 'switch-track', 'aria-hidden': 'true' }), h('span', { class: 'switch-label' }, 'Show on the map')),
      kinds,
      this.sum,
      this.list,
      this.off,
    );
  }

  /** The panel opened: load the items once and draw them (the layer stays on after it closes). */
  async open(): Promise<void> {
    await this.load();
    if (this.show.checked) this.setOn(true);
    this.refresh();
  }

  private async load(): Promise<void> {
    if (this.loaded) return;
    this.sum.textContent = 'Loading…';
    const { items } = await this.data.radar();
    this.items = items;
    this.loaded = true;
    for (const g of GROUPS) this.counts.get(g)!.textContent = int(items.filter((x) => RADAR_GROUP[x.kind] === g).length);
    this.applyGroups();
  }

  /** Give the map layer the items once it exists (and once only). */
  private feed(): RadarLayer | null {
    const layer = this.handlers.layer();
    if (layer && this.loaded && this.fed !== layer) {
      layer.setItems(this.items);
      layer.setGroups(GROUPS.filter((g) => this.boxes.get(g)!.checked));
      this.fed = layer;
    }
    return layer;
  }

  /** After a link or a reload: put the layer back if it was on. */
  async restore(): Promise<void> {
    if (!this.ui.radar.on || !this.manifest.radar) return;
    await this.load();
    this.setOn(true);
  }

  private setOn(on: boolean): void {
    this.ui.radar.on = on;
    saveUi({ radar: this.ui.radar });
    void this.load().then(() => {
      this.feed()?.setVisible(on);
      this.refresh();
    });
  }

  private applyGroups(): void {
    const groups = GROUPS.filter((g) => this.boxes.get(g)!.checked);
    this.ui.radar.groups = groups;
    saveUi({ radar: this.ui.radar });
    this.feed()?.setGroups(groups);
    this.refresh();
  }

  /** The list: items in the map view (of the kinds switched on), upcoming hearings first, then the newest. */
  refresh(): void {
    if (!this.loaded) return;
    const groups = new Set(GROUPS.filter((g) => this.boxes.get(g)!.checked));
    const [w, s, e, n] = this.handlers.viewBbox();
    const inView = this.items.filter(
      (x) => groups.has(RADAR_GROUP[x.kind]) && x.lon != null && x.lat != null && x.lon >= w && x.lon <= e && x.lat >= s && x.lat <= n,
    );
    const rows = byDate(inView);
    const scheduled = rows.filter((x) => isUpcoming(x.date)).length;
    this.sum.textContent = `${int(rows.length)} in view${scheduled ? `, ${int(scheduled)} scheduled` : ''} · ${int(this.items.length)} in all, since ${radarDate(this.manifest.radar?.since ?? null)}`;
    clear(this.list);
    for (const x of rows.slice(0, SHOWN)) this.list.append(h('li', null, this.row(x, true)));
    if (rows.length > SHOWN) this.list.append(h('li', { class: 'rd-more' }, `Zoom in to see the other ${int(rows.length - SHOWN)}.`));
    if (!rows.length) this.list.append(h('li', { class: 'rd-more' }, 'Nothing on the radar in this view.'));
    // The unplaced items do not depend on the view: rebuild them only when the kinds change.
    const key = [...groups].join();
    if (key === this.offKey) return;
    this.offKey = key;
    const off = byDate(this.items.filter((x) => groups.has(RADAR_GROUP[x.kind]) && (x.lon == null || x.lat == null)));
    this.off.hidden = !off.length;
    this.offSum.textContent = `Not on the map · ${int(off.length)}`;
    clear(this.offList);
    for (const x of off) this.offList.append(h('li', null, this.row(x, false)));
  }

  /** One item: on the map it goes to the item; off the map it opens the official record. */
  private row(x: RadarItem, placed: boolean): HTMLElement {
    const meta = [changeText(x), x.gov].filter(Boolean).join(' · ');
    const body = [
      h('span', { class: 'rd-row-top' }, h('i', { class: 'rd-sw', style: { borderColor: RADAR_COLORS[RADAR_GROUP[x.kind]] } }), h('b', null, x.label), h('span', { class: 'rd-date' }, `${isUpcoming(x.date) ? 'Scheduled ' : ''}${radarDate(x.date)}`)),
      h('span', { class: 'rd-row-title' }, x.title),
      meta ? h('span', { class: 'rd-row-meta' }, meta) : null,
    ];
    if (placed) return h('button', { type: 'button', class: 'rd-row', onclick: () => this.handlers.onPick(x) }, ...body);
    if (x.url) return extLink(x.url, { class: 'rd-row', title: 'Official record' }, ...body);
    return h('div', { class: 'rd-row static' }, ...body);
  }
}

/** Upcoming hearings first (soonest first), then the rest, newest first. */
function byDate(xs: RadarItem[]): RadarItem[] {
  const upcoming = xs.filter((x) => isUpcoming(x.date)).sort((a, b) => (a.date ?? '').localeCompare(b.date ?? ''));
  const past = xs.filter((x) => !isUpcoming(x.date)).sort((a, b) => (b.date ?? '').localeCompare(a.date ?? ''));
  return [...upcoming, ...past];
}
