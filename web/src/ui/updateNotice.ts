import { h } from '../dom';
import type { Manifest, RefreshManifest } from '../types';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** The first daily slot (HH:MM UTC) strictly after `after`. */
export function slotAfter(after: number, atUtc: string): number {
  const [hh, mm] = atUtc.split(':').map(Number);
  const d = new Date(after);
  let t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), hh ?? 0, mm ?? 0);
  while (t <= after) t += DAY;
  return t;
}

/**
 * When new data is next due: the slot after the run that made the current data (a run finishes a few
 * minutes before its slot), or, when runs were missed and that slot is long past, the next one from now.
 */
export function nextRefresh(r: RefreshManifest, now = Date.now()): number {
  const last = r.last ? Date.parse(r.last) : NaN;
  const next = Number.isFinite(last) ? slotAfter(last + 10 * MINUTE, r.at_utc) : slotAfter(now, r.at_utc);
  return next < now - 3 * HOUR ? slotAfter(now, r.at_utc) : next;
}

const FULL = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
const SHORT = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

/**
 * The strip across the top of the map: how often the live site refreshes its data, when it last did
 * and when it next will (pipeline/refresh_live.py, run by the site's daily build). Null when the
 * bundle has no refresh schedule (a plain data build).
 */
export function updateNotice(manifest: Manifest): HTMLElement | null {
  const r = manifest.refresh;
  if (!r) return null;
  const roll = manifest.records?.assessment_year ?? null;
  const withNews = Array.isArray(r.what) && r.what.includes('news') && !!manifest.news;
  const el = h('div', {
    class: 'update-notice',
    role: 'status',
    title: `The radar (rezonings, land-use changes, development applications and public land deals) is fetched again every day from city and county agendas and Miami-Dade case records${withNews ? ', and so are the South Florida real estate headlines under News' : ''}.${roll ? ` Parcels, owners, values and sales come from the ${roll} tax roll, which the state publishes once a year.` : ''}`,
  });
  const render = () => {
    const last = r.last ? new Date(r.last) : null;
    const next = new Date(nextRefresh(r));
    el.replaceChildren(
      h('i', { class: 'un-dot', 'aria-hidden': 'true' }),
      h(
        'span',
        { class: 'un-full' },
        withNews ? 'Radar and news update daily' : 'Radar data updates daily',
        h('span', { class: 'un-sep' }, '·'),
        'Last update ',
        h('b', null, last ? FULL.format(last) : 'not yet'),
        h('span', { class: 'un-sep' }, '·'),
        'Next update about ',
        h('b', null, FULL.format(next)),
        roll ? h('span', { class: 'un-roll' }, h('span', { class: 'un-sep' }, '·'), `Property records: ${roll} tax roll`) : null,
      ),
      h(
        'span',
        { class: 'un-short' },
        'Updated ',
        h('b', null, last ? SHORT.format(last) : 'not yet'),
        h('span', { class: 'un-sep' }, '·'),
        'next ',
        h('b', null, SHORT.format(next)),
        h('span', { class: 'un-sep' }, '·'),
        'daily',
      ),
    );
  };
  render();
  // A tab left open past the next update moves on to the one after.
  window.setInterval(render, 10 * MINUTE);
  return el;
}
