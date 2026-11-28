import { CLASS_BADGE, CLASS_COLORS, CLASS_FALLBACK } from '../config';
import { clear, h, icon, toast } from '../dom';
import type { Folder, Folders, SavedParcel } from '../folders';
import { int, money, titleCase } from '../format';
import { loadUi, saveUi } from '../state';

export interface SavedParcelsHandlers {
  /** Open a saved parcel (fly to it). */
  open(p: SavedParcel): void;
  /** Spotlight a folder's parcels on the map and frame them; null stops. */
  show(f: Folder | null): void;
  /** The folder the map is showing, if any. */
  shownId(): string | null;
  exportCsv(f: Folder): void;
}

/**
 * The Saved panel's folders of parcels: open a folder to see its parcels, go to one, show them all
 * on the map, export them, rename or delete the folder. Parcels are added from the property page.
 */
export class SavedParcelsPanel {
  readonly el: HTMLElement;
  private list: HTMLElement;
  private newRow: HTMLElement;
  private expanded: Set<string>;
  /** The folder being renamed, the one asking to be deleted, and whether a new one is being named. */
  private renaming: string | null = null;
  private confirming: string | null = null;
  private creating = false;

  constructor(
    private folders: Folders,
    private handlers: SavedParcelsHandlers,
  ) {
    this.expanded = new Set(loadUi({ openFolders: [] as string[] }).openFolders);
    this.list = h('ul', { class: 'fd-list' });
    this.newRow = h('div', { class: 'fd-new' });
    this.el = h('div', { class: 'fd' }, this.list, this.newRow);
    folders.subscribe(() => this.render());
    this.render();
  }

  /** Redraw (the map's spotlight changed). */
  refresh(): void {
    this.render();
  }

  private toggle(id: string): void {
    if (this.expanded.has(id)) this.expanded.delete(id);
    else this.expanded.add(id);
    saveUi({ openFolders: [...this.expanded] });
    this.render();
  }

  private render(): void {
    const folders = this.folders.list();
    clear(this.list);
    if (!folders.length) this.list.append(h('li', { class: 'saved-empty' }, 'No saved parcels yet. Open a parcel and press Save to file it in a folder.'));
    for (const f of folders) this.list.append(this.folderEl(f));
    this.renderNew();
  }

  private folderEl(f: Folder): HTMLElement {
    const open = this.expanded.has(f.id);
    const shown = this.handlers.shownId() === f.id;
    const head =
      this.renaming === f.id
        ? this.nameForm(f.name, (name) => {
            if (!this.folders.rename(f.id, name)) {
              toast(`There is already a folder named “${name.trim()}”`);
              return false;
            }
            this.renaming = null;
            return true;
          }, () => {
            this.renaming = null;
            this.render();
          })
        : h(
            'button',
            { type: 'button', class: 'fd-head', 'aria-expanded': String(open), onclick: () => this.toggle(f.id) },
            icon('chevron', 14),
            h('span', { class: 'fd-name' }, f.name),
            shown ? h('span', { class: 'fd-shown' }, 'On map') : null,
            h('span', { class: 'fd-count' }, int(f.items.length)),
          );
    const li = h('li', { class: `fd-folder${open ? ' open' : ''}` }, head);
    if (!open) return li;

    if (this.confirming === f.id) {
      li.append(
        h(
          'div',
          { class: 'saved-item confirm' },
          h('span', { class: 'saved-q' }, `Delete “${f.name}”${f.items.length ? ` and its ${int(f.items.length)} ${f.items.length === 1 ? 'parcel' : 'parcels'}` : ''}?`),
          h('button', { type: 'button', class: 'btn ghost sm', onclick: () => this.remove(f) }, 'Delete'),
          h('button', { type: 'button', class: 'btn ghost sm', onclick: () => this.setConfirm(null) }, 'Keep'),
        ),
      );
    } else {
      li.append(
        h(
          'div',
          { class: 'fd-actions' },
          f.items.length
            ? h('button', { type: 'button', class: `btn ghost sm${shown ? ' on' : ''}`, 'aria-pressed': String(shown), onclick: () => this.handlers.show(shown ? null : f) }, icon('pin', 13), shown ? 'Shown on map' : 'Show on map')
            : null,
          f.items.length ? h('button', { type: 'button', class: 'btn ghost sm', onclick: () => this.handlers.exportCsv(f) }, icon('download', 13), 'CSV') : null,
          h('span', { class: 'fd-spacer' }),
          h('button', { type: 'button', class: 'icon-btn sm', title: 'Rename folder', 'aria-label': `Rename ${f.name}`, onclick: () => this.startRename(f.id) }, icon('edit', 14)),
          h('button', { type: 'button', class: 'icon-btn sm', title: 'Delete folder', 'aria-label': `Delete ${f.name}`, onclick: () => this.setConfirm(f.id) }, icon('trash', 14)),
        ),
      );
    }
    li.append(
      h(
        'ol',
        { class: 'fd-items' },
        f.items.length
          ? f.items.map((p) =>
              h(
                'li',
                { class: 'fd-item' },
                h(
                  'button',
                  { type: 'button', class: 'fd-open', title: 'Open this parcel', onclick: () => this.handlers.open(p) },
                  h('span', { class: 'fd-addr' }, h('i', { class: 'fd-sw', style: { background: CLASS_COLORS[p.cls] ?? CLASS_FALLBACK } }), p.addr || 'No site address'),
                  h('span', { class: 'fd-sub' }, [titleCase(p.city), p.use || CLASS_BADGE[p.cls] || p.cls, p.jv != null ? money(p.jv) : ''].filter(Boolean).join(' · ')),
                ),
                h('button', { type: 'button', class: 'icon-btn sm', 'aria-label': `Remove ${p.addr || p.pid} from ${f.name}`, title: 'Remove from this folder', onclick: () => this.folders.drop(f.id, p.pid) }, icon('close', 12)),
              ),
            )
          : h('li', { class: 'saved-empty' }, 'Empty. Open a parcel and press Save to add it here.'),
      ),
    );
    return li;
  }

  /** A name field with Save and Cancel; `done` returns false to keep it open. */
  private nameForm(value: string, done: (name: string) => boolean, cancel: () => void): HTMLElement {
    const input = h('input', {
      type: 'text',
      class: 'saved-input',
      maxlength: '80',
      value,
      placeholder: 'Folder name',
      'aria-label': 'Folder name',
      onkeydown: (e: KeyboardEvent) => {
        if (e.key === 'Enter') submit();
        if (e.key === 'Escape') {
          e.stopPropagation();
          cancel();
        }
      },
    }) as HTMLInputElement;
    const submit = () => {
      if (!input.value.trim()) return input.focus();
      if (done(input.value)) this.render();
    };
    const form = h(
      'div',
      { class: 'saved-form fd-form' },
      input,
      h('div', { class: 'saved-form-actions' },
        h('button', { type: 'button', class: 'btn solid sm', onclick: submit }, 'Save'),
        h('button', { type: 'button', class: 'btn ghost sm', onclick: cancel }, 'Cancel'),
      ),
    );
    window.setTimeout(() => {
      input.focus();
      input.select();
    }, 0);
    return form;
  }

  private renderNew(): void {
    clear(this.newRow);
    if (this.creating) {
      this.newRow.append(
        this.nameForm('', (name) => {
          const f = this.folders.create(name);
          this.creating = false;
          this.expanded.add(f.id);
          saveUi({ openFolders: [...this.expanded] });
          return true;
        }, () => {
          this.creating = false;
          this.render();
        }),
      );
      return;
    }
    this.newRow.append(h('button', { type: 'button', class: 'btn ghost sm', onclick: () => this.startCreate() }, icon('plus', 13), 'New folder'));
  }

  private startCreate(): void {
    this.creating = true;
    this.renaming = null;
    this.render();
  }

  private startRename(id: string): void {
    this.renaming = id;
    this.creating = false;
    this.render();
  }

  private setConfirm(id: string | null): void {
    this.confirming = id;
    this.render();
  }

  private remove(f: Folder): void {
    this.confirming = null;
    this.expanded.delete(f.id);
    saveUi({ openFolders: [...this.expanded] });
    if (this.handlers.shownId() === f.id) this.handlers.show(null);
    this.folders.remove(f.id);
  }
}
