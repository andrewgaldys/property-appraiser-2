import { clear, h, toast } from '../dom';
import { snapshot, type Folders } from '../folders';
import { int } from '../format';
import type { ParcelRecord } from '../types';

/**
 * "Save to": the property page's Save button opens it under itself. Each folder is a checkbox (a
 * parcel can sit in several), and a field at the bottom makes a new folder and saves the parcel there.
 */
export class SavePicker {
  readonly el: HTMLElement;
  private list: HTMLElement;
  private input: HTMLInputElement;
  private rec: ParcelRecord | null = null;
  private anchor: HTMLElement | null = null;

  constructor(private folders: Folders) {
    this.list = h('ul', { class: 'sv-list' });
    this.input = h('input', {
      type: 'text',
      class: 'saved-input sv-input',
      maxlength: '80',
      placeholder: 'New folder',
      'aria-label': 'New folder name',
      onkeydown: (e: KeyboardEvent) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          this.createFromInput();
        }
      },
    }) as HTMLInputElement;
    this.el = h(
      'div',
      { class: 'sv-pop', role: 'dialog', 'aria-label': 'Save to a folder', hidden: true },
      h('div', { class: 'sv-title' }, 'Save to'),
      this.list,
      h('div', { class: 'sv-new' }, this.input, h('button', { type: 'button', class: 'btn solid sm', onclick: () => this.createFromInput() }, 'Add')),
    );
    document.body.append(this.el);
    folders.subscribe(() => {
      if (this.isOpen) this.render();
    });
    // A press anywhere else closes it (the Save button toggles it itself).
    document.addEventListener(
      'pointerdown',
      (e) => {
        const t = e.target as Node;
        if (this.isOpen && !this.el.contains(t) && !this.anchor?.contains(t)) this.close();
      },
      true,
    );
    window.addEventListener('resize', () => {
      if (this.isOpen) this.place();
    });
  }

  get isOpen(): boolean {
    return !this.el.hidden;
  }

  /** Open under the Save button; a second press closes it. */
  toggle(anchor: HTMLElement, rec: ParcelRecord): void {
    if (this.isOpen && this.rec?.parcel_id === rec.parcel_id) {
      this.close();
      return;
    }
    this.anchor = anchor;
    this.rec = rec;
    this.el.hidden = false;
    this.render();
    this.place();
    const first = this.list.querySelector('input');
    (first ?? this.input).focus();
  }

  /** True when it was open (Escape closes it before anything else). */
  close(refocus = false): boolean {
    if (!this.isOpen) return false;
    this.el.hidden = true;
    this.input.value = '';
    this.rec = null;
    if (refocus) this.anchor?.focus();
    this.anchor = null;
    return true;
  }

  /** Under the button, right-aligned to it, kept on screen. */
  private place(): void {
    if (!this.anchor) return;
    const r = this.anchor.getBoundingClientRect();
    const w = Math.min(300, window.innerWidth - 24);
    const left = Math.max(12, Math.min(r.right - w, window.innerWidth - w - 12));
    const top = r.bottom + 6;
    Object.assign(this.el.style, { left: `${left}px`, top: `${top}px`, width: `${w}px`, maxHeight: `${Math.max(180, window.innerHeight - top - 12)}px` });
  }

  private render(): void {
    const rec = this.rec;
    if (!rec) return;
    // Keep the keyboard on the folder just toggled (the list is rebuilt on every change).
    const focused = (document.activeElement as HTMLElement | null)?.dataset?.fid;
    clear(this.list);
    for (const f of this.folders.list()) {
      const box = h('input', { type: 'checkbox', 'data-fid': f.id, onchange: () => this.set(f.id, box.checked) }) as HTMLInputElement;
      box.checked = f.items.some((x) => x.pid === rec.parcel_id);
      this.list.append(h('li', null, h('label', { class: 'sv-row' }, box, h('span', { class: 'sv-name' }, f.name), h('span', { class: 'sv-count' }, int(f.items.length)))));
      if (focused === f.id) box.focus();
    }
  }

  private set(id: string, on: boolean): void {
    const rec = this.rec;
    if (!rec) return;
    if (on) {
      this.folders.add(id, snapshot(rec));
      toast(`Saved to “${this.folders.get(id)?.name ?? 'folder'}”`);
    } else this.folders.drop(id, rec.parcel_id);
    this.warnIfNotKept();
  }

  private createFromInput(): void {
    const rec = this.rec;
    const name = this.input.value.trim();
    if (!rec || !name) {
      this.input.focus();
      return;
    }
    const f = this.folders.create(name);
    this.folders.add(f.id, snapshot(rec));
    this.input.value = '';
    toast(`Saved to “${f.name}”`);
    this.warnIfNotKept();
  }

  private warnIfNotKept(): void {
    if (!this.folders.stored) toast('This browser is not keeping saved parcels (a private window?): they last until the page closes.', 4500);
  }
}
