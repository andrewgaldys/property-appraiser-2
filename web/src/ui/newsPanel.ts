import type { DataStore } from '../data';
import { extLink, h, icon } from '../dom';
import type { Manifest, NewsItem } from '../types';

const DAY = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric' });

/** "Today", "Yesterday", else "Mon, Dec 7", in the viewer's time zone. */
function dayLabel(iso: string, now = new Date()): string {
  const d = new Date(iso);
  const key = (x: Date) => `${x.getFullYear()}-${x.getMonth()}-${x.getDate()}`;
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (key(d) === key(now)) return 'Today';
  if (key(d) === key(yesterday)) return 'Yesterday';
  return DAY.format(d);
}

/** A quiet tile where a story has no photo, or its photo would not load. */
const noPhoto = (): HTMLElement => h('span', { class: 'nw-img nw-noimg', 'aria-hidden': 'true' }, icon('news', 18));

/** The story's cover photo, loaded from the publisher's server when it scrolls into view. */
function photo(src: string | null): HTMLElement {
  if (!src) return noPhoto();
  const img = h('img', { class: 'nw-img', src, alt: '', loading: 'lazy', decoding: 'async' }) as HTMLImageElement;
  img.addEventListener('error', () => img.replaceWith(noPhoto()), { once: true });
  return img;
}

/**
 * News: South Florida real estate headlines from the publishers' feeds (pipeline/build_news.py,
 * refreshed daily with the radar), newest first, grouped by day. Each opens the article on the
 * publisher's site.
 */
export class NewsPanel {
  readonly el: HTMLElement;
  private list: HTMLElement;
  private note: HTMLElement;
  private loaded = false;

  constructor(
    private manifest: Manifest,
    private data: DataStore,
  ) {
    this.list = h('ol', { class: 'rd-list nw-list' });
    this.note = h('p', { class: 'sd-note' });
    this.el = h('div', { class: 'rd-panel nw-panel' }, this.list, this.note);
  }

  async open(): Promise<void> {
    if (this.loaded) return;
    this.list.replaceChildren(h('li', { class: 'rd-more' }, 'Loading…'));
    let items: NewsItem[];
    try {
      items = await this.data.news();
    } catch {
      this.list.replaceChildren(h('li', { class: 'rd-more' }, 'Could not load the news. Check your connection and try again.'));
      return;
    }
    this.loaded = true;
    this.render(items);
  }

  private render(items: NewsItem[]): void {
    const rows: HTMLElement[] = [];
    let day = '';
    for (const x of items) {
      const label = dayLabel(x.date);
      if (label !== day) {
        day = label;
        rows.push(h('li', { class: 'nw-day' }, label));
      }
      rows.push(
        h(
          'li',
          null,
          extLink(
            x.url,
            { class: 'rd-row nw-row' },
            photo(x.image),
            h('span', { class: 'nw-text' }, h('span', { class: 'nw-title' }, x.title), h('span', { class: 'rd-row-meta' }, x.source)),
          ),
        ),
      );
    }
    this.list.replaceChildren(...(rows.length ? rows : [h('li', { class: 'rd-more' }, 'No South Florida real estate headlines in the last few weeks.')]));
    const names = (this.manifest.news?.sources ?? []).filter((s) => s.items > 0).map((s) => s.name);
    this.note.textContent = names.length ? `From ${names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0]}.` : '';
  }
}
