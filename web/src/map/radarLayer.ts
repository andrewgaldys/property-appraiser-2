import { Popup, type FilterSpecification, type GeoJSONSource, type Map as MapLibreMap, type MapMouseEvent } from 'maplibre-gl';
import { extLink, h, icon } from '../dom';
import { RADAR_COLORS, RADAR_GROUP, changeText, isUpcoming, radarDate, type RadarItem } from '../radar';
import type { Tooltip } from '../ui/tooltip';

const SRC = 'radar';
const L_HALO = 'radar-halo';
const L_DOT = 'radar-dot';

export interface RadarHandlers {
  /** An item on one of the dataset's parcels: open that parcel (on its Radar tab). */
  onParcel(pid: string): void;
}

/** One item in a few lines: what, where, when (the tooltip and the card share it). */
export function radarSummary(x: RadarItem): HTMLElement[] {
  const change = changeText(x);
  const when = x.date ? `${isUpcoming(x.date) ? 'Scheduled ' : ''}${radarDate(x.date)}` : '';
  return [
    h('div', { class: 'rd-kind' }, h('i', { class: 'rd-sw', style: { borderColor: RADAR_COLORS[RADAR_GROUP[x.kind]] } }), x.label),
    h('div', { class: 'rd-title' }, x.title.length > 150 ? `${x.title.slice(0, 147)}…` : x.title),
    h('div', { class: 'rd-meta' }, [x.gov, change, x.acres ? `${x.acres.toLocaleString('en-US', { maximumFractionDigits: 2 })} ac` : '', when, x.status].filter(Boolean).join(' · ')),
  ];
}

/**
 * The radar on the map: a ring at each placed item, colored by what it is. It takes hover and click
 * before the parcels do (MapController asks it first), so a ring over a parcel opens the ring.
 */
export class RadarLayer {
  private items: RadarItem[] = [];
  /** Items by point: several cases on one parcel share a ring. */
  private spots = new Map<string, RadarItem[]>();
  private groups = new Set<string>(Object.keys(RADAR_COLORS));
  private visible = false;
  private popup: Popup | null = null;

  constructor(
    private map: MapLibreMap,
    private tooltip: Tooltip,
    private handlers: RadarHandlers,
  ) {}

  get isVisible(): boolean {
    return this.visible;
  }

  setItems(items: RadarItem[]): void {
    this.items = items;
    this.spots.clear();
    for (const x of items) {
      if (x.lon == null || x.lat == null) continue;
      const k = `${x.lon},${x.lat}`;
      const at = this.spots.get(k);
      if (at) at.push(x);
      else this.spots.set(k, [x]);
    }
    for (const at of this.spots.values()) at.sort((a, b) => (b.date ?? '').localeCompare(a.date ?? ''));
    const fc = {
      type: 'FeatureCollection' as const,
      features: items.flatMap((x, i) =>
        x.lon != null && x.lat != null
          ? [{ type: 'Feature' as const, id: i, properties: { i, g: RADAR_GROUP[x.kind] }, geometry: { type: 'Point' as const, coordinates: [x.lon, x.lat] } }]
          : [],
      ),
    };
    const src = this.map.getSource(SRC) as GeoJSONSource | undefined;
    if (src) src.setData(fc);
    else {
      this.map.addSource(SRC, { type: 'geojson', data: fc });
      const color = ['match', ['get', 'g'], 'zoning', RADAR_COLORS.zoning, 'development', RADAR_COLORS.development, RADAR_COLORS.land] as unknown as string;
      this.map.addLayer({
        id: L_HALO,
        type: 'circle',
        source: SRC,
        layout: { visibility: 'none' },
        paint: {
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 8, 7, 13, 11, 17, 16],
          'circle-color': color,
          'circle-opacity': 0.16,
          'circle-pitch-alignment': 'map',
        },
      });
      this.map.addLayer({
        id: L_DOT,
        type: 'circle',
        source: SRC,
        layout: { visibility: 'none' },
        paint: {
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 8, 3.5, 13, 5.5, 17, 8],
          'circle-color': '#0b0b0b',
          'circle-opacity': 0.85,
          'circle-stroke-color': color,
          'circle-stroke-width': ['interpolate', ['linear'], ['zoom'], 8, 1.5, 14, 2.5],
          'circle-pitch-alignment': 'map',
        },
      });
    }
    this.apply();
  }

  setVisible(on: boolean): void {
    this.visible = on;
    if (!on) this.popup?.remove();
    this.apply();
  }

  private apply(): void {
    for (const id of [L_HALO, L_DOT]) {
      if (this.map.getLayer(id)) {
        this.map.setLayoutProperty(id, 'visibility', this.visible ? 'visible' : 'none');
        this.map.moveLayer(id); // stay above the parcels and labels
      }
    }
  }

  /** The ring nearest the pointer, with every shown item at that spot (newest first). */
  private at(e: MapMouseEvent): RadarItem[] {
    if (!this.visible || !this.map.getLayer(L_DOT)) return [];
    const { x, y } = e.point;
    let best: RadarItem | null = null;
    let dist = Infinity;
    for (const f of this.map.queryRenderedFeatures([[x - 7, y - 7], [x + 7, y + 7]], { layers: [L_DOT] })) {
      const i = f.properties?.i;
      const it = typeof i === 'number' ? this.items[i] : undefined;
      if (!it || it.lon == null || it.lat == null) continue;
      const p = this.map.project([it.lon, it.lat]);
      const d = (p.x - x) ** 2 + (p.y - y) ** 2;
      if (d < dist) [best, dist] = [it, d];
    }
    if (!best) return [];
    return (this.spots.get(`${best.lon},${best.lat}`) ?? [best]).filter((it) => this.groups.has(RADAR_GROUP[it.kind]));
  }

  /** Hover: a summary next to the pointer. True when the pointer is on a ring. */
  hover(e: MapMouseEvent): boolean {
    const xs = this.at(e);
    if (!xs.length) return false;
    this.map.getCanvas().style.cursor = 'pointer';
    const more = xs.length > 1 ? h('div', { class: 'rd-meta' }, `+${xs.length - 1} more here`) : null;
    this.tooltip.showContent(xs.map((x) => x.id).join('|'), [...radarSummary(xs[0]!), ...(more ? [more] : [])], e.originalEvent.clientX, e.originalEvent.clientY);
    return true;
  }

  /** Click: the parcel's page (its Radar tab lists every case) when it is in the dataset, else a card. */
  click(e: MapMouseEvent): boolean {
    const xs = this.at(e);
    if (!xs.length) return false;
    this.tooltip.hide();
    const onParcel = xs.find((x) => x.pids.length);
    if (onParcel) {
      this.handlers.onParcel(onParcel.pids[0]!);
      return true;
    }
    this.openCard(xs);
    return true;
  }

  /** Close the card, if one is open (Escape). */
  closeCard(): boolean {
    if (!this.popup?.isOpen()) return false;
    this.popup.remove();
    return true;
  }

  /** Which groups show (zoning, development, land). */
  setGroups(groups: string[]): void {
    this.groups = new Set(groups);
    const flt = ['in', ['get', 'g'], ['literal', groups]] as unknown as FilterSpecification;
    for (const id of [L_HALO, L_DOT]) if (this.map.getLayer(id)) this.map.setFilter(id, flt);
  }

  /** The records' card at their point (items outside the dataset): every case at that spot, newest first. */
  openCard(x: RadarItem | RadarItem[]): void {
    const xs = Array.isArray(x) ? x : (this.spots.get(`${x.lon},${x.lat}`) ?? [x]);
    const first = Array.isArray(x) ? xs[0] : x;
    if (!first || first.lon == null || first.lat == null) return;
    this.popup?.remove();
    const shown = [first, ...xs.filter((it) => it !== first)].slice(0, 4);
    const card = h(
      'div',
      { class: 'rd-card' },
      shown.map((it) =>
        h(
          'div',
          { class: 'rd-card-item' },
          ...radarSummary(it),
          it.addr ? h('div', { class: 'rd-meta' }, it.addr) : null,
          it.case ? h('div', { class: 'rd-meta' }, `Case ${it.case}`) : null,
          it.url ? extLink(it.url, { class: 'rd-link' }, 'Official record', icon('external', 12)) : null,
        ),
      ),
      xs.length > shown.length ? h('div', { class: 'rd-meta' }, `+${xs.length - shown.length} more here`) : null,
    );
    this.popup = new Popup({ closeButton: true, closeOnClick: true, maxWidth: '320px', className: 'rd-pop', offset: 10 })
      .setLngLat([first.lon, first.lat])
      .setDOMContent(card)
      .addTo(this.map);
  }
}
