import type { ParcelRecord } from './types';

/** A parcel kept in a folder: enough to list it and find it on the map without loading its record. */
export interface SavedParcel {
  pid: string;
  co: number;
  addr: string;
  city: string;
  cls: string;
  use: string;
  jv: number | null;
  own: string;
  lon: number;
  lat: number;
  savedAt: string;
}

export interface Folder {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  /** Newest first. */
  items: SavedParcel[];
}

/** The parcel as a folder keeps it (refreshed whenever it is opened again). */
export function snapshot(r: ParcelRecord, savedAt = new Date().toISOString()): SavedParcel {
  return {
    pid: r.parcel_id,
    co: r.county_code,
    addr: r.site_address || '',
    city: r.site_city || '',
    cls: r.asset_class,
    use: r.use_description || '',
    jv: r.just_value ?? null,
    own: r.owner_name || '',
    lon: r.lon,
    lat: r.lat,
    savedAt,
  };
}

const newId = (): string => crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;

/**
 * Folders of saved parcels, kept in this browser (localStorage) like saved searches; this class is
 * the one place a shared backend would plug in. Other tabs' changes arrive through the storage event.
 */
export class Folders {
  private folders: Folder[];
  private listeners = new Set<() => void>();
  /** False once a write failed (a private window, storage full): changes then last until the page closes. */
  stored = true;

  constructor(private key = 'pa2.folders.v1') {
    this.folders = this.read();
    window.addEventListener('storage', (e) => {
      if (e.key !== this.key) return;
      this.folders = this.read();
      this.emit();
    });
  }

  private read(): Folder[] {
    try {
      const raw = window.localStorage.getItem(this.key);
      const data = raw ? (JSON.parse(raw) as { v: number; folders: Folder[] }) : null;
      return data?.v === 1 && Array.isArray(data.folders) ? data.folders.filter((f) => f && typeof f.name === 'string' && Array.isArray(f.items)) : [];
    } catch {
      return [];
    }
  }

  private commit(): void {
    try {
      window.localStorage.setItem(this.key, JSON.stringify({ v: 1, folders: this.folders }));
      this.stored = true;
    } catch {
      this.stored = false;
    }
    this.emit();
  }

  private emit(): void {
    for (const fn of this.listeners) fn();
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** In the order they were made. */
  list(): Folder[] {
    return this.folders;
  }

  get(id: string): Folder | undefined {
    return this.folders.find((f) => f.id === id);
  }

  /** The folders holding this parcel. */
  of(pid: string): Folder[] {
    return this.folders.filter((f) => f.items.some((p) => p.pid === pid));
  }

  /** The folder with this name (any case), if there is one. */
  named(name: string): Folder | undefined {
    const key = name.trim().toLowerCase();
    return this.folders.find((f) => f.name.toLowerCase() === key);
  }

  /** A new folder, or the existing one of that name. */
  create(name: string): Folder {
    const clean = name.trim().slice(0, 80);
    const existing = this.named(clean);
    if (existing) return existing;
    const now = new Date().toISOString();
    const f: Folder = { id: newId(), name: clean, createdAt: now, updatedAt: now, items: [] };
    this.folders = [...this.folders, f];
    this.commit();
    return f;
  }

  /** False when another folder already has the name. */
  rename(id: string, name: string): boolean {
    const clean = name.trim().slice(0, 80);
    const other = this.named(clean);
    if (!clean || (other && other.id !== id)) return false;
    this.folders = this.folders.map((f) => (f.id === id ? { ...f, name: clean, updatedAt: new Date().toISOString() } : f));
    this.commit();
    return true;
  }

  remove(id: string): void {
    this.folders = this.folders.filter((f) => f.id !== id);
    this.commit();
  }

  add(id: string, p: SavedParcel): void {
    this.folders = this.folders.map((f) =>
      f.id === id && !f.items.some((x) => x.pid === p.pid) ? { ...f, items: [p, ...f.items], updatedAt: p.savedAt } : f,
    );
    this.commit();
  }

  drop(id: string, pid: string): void {
    this.folders = this.folders.map((f) => (f.id === id ? { ...f, items: f.items.filter((x) => x.pid !== pid), updatedAt: new Date().toISOString() } : f));
    this.commit();
  }

  /** Bring a saved parcel's details up to date (it was opened again); its place and save date stay. */
  refresh(p: SavedParcel): void {
    let changed = false;
    this.folders = this.folders.map((f) => {
      const i = f.items.findIndex((x) => x.pid === p.pid);
      if (i < 0) return f;
      const old = f.items[i]!;
      const next = { ...p, savedAt: old.savedAt };
      if (JSON.stringify(old) === JSON.stringify(next)) return f;
      changed = true;
      const items = [...f.items];
      items[i] = next;
      return { ...f, items };
    });
    if (changed) this.commit();
  }
}
