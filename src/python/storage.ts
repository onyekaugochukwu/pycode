// File history, recycle bin and storage usage, kept in a hidden folder inside the
// workspace (/workspace/.pycode) so they persist in IndexedDB with everything else.
// The Explorer, `ls` and backups leave this folder out.

export const ROOT = '/workspace';
export const META = `${ROOT}/.pycode`;
const HISTORY = `${META}/history`;
const TRASH = `${META}/trash`;

/** Snapshot a file at most every 5 minutes, keep 20 versions, skip files over 2 MB. */
const SNAPSHOT_EVERY = 5 * 60_000;
const KEEP_VERSIONS = 20;
const MAX_SNAPSHOT = 2 * 1024 * 1024;
/** Deleted files stay in the recycle bin for 30 days. */
const TRASH_DAYS = 30;

type FS = any;

export interface Usage {
  files: number;
  bytes: number;
  historyBytes: number;
  trashBytes: number;
  largest: { path: string; size: number }[];
}

export interface TrashItem {
  id: string;
  path: string;
  time: number;
  dir: boolean;
  size: number;
}

export function createStorage(FS: FS) {
  const exists = (p: string) => FS.analyzePath(p).exists;
  const isDir = (p: string) => FS.isDir(FS.stat(p).mode);
  const entries = (p: string): string[] => (exists(p) ? FS.readdir(p).filter((n: string) => n !== '.' && n !== '..') : []);
  const rel = (p: string) => p.slice(ROOT.length + 1);
  const key = (p: string) => encodeURIComponent(rel(p));

  function walk(p: string, fn: (path: string, size: number) => void) {
    for (const n of entries(p)) {
      const full = `${p}/${n}`;
      const st = FS.stat(full);
      if (FS.isDir(st.mode)) walk(full, fn);
      else fn(full, st.size);
    }
  }

  function size(p: string) {
    if (!exists(p)) return 0;
    if (!isDir(p)) return FS.stat(p).size;
    let total = 0;
    walk(p, (_, s) => (total += s));
    return total;
  }

  function removeTree(p: string) {
    if (!exists(p)) return;
    if (isDir(p)) {
      for (const n of entries(p)) removeTree(`${p}/${n}`);
      FS.rmdir(p);
    } else FS.unlink(p);
  }

  function versions(path: string): number[] {
    return entries(`${HISTORY}/${key(path)}`)
      .map(Number)
      .filter((n) => !Number.isNaN(n))
      .sort((a, b) => b - a);
  }

  return {
    /** Call before overwriting `path` with `next`: keeps the old content as a version. */
    snapshot(path: string, next: string | Uint8Array, force = false) {
      if (!path.startsWith(ROOT + '/') || path.startsWith(META + '/') || !exists(path) || isDir(path)) return;
      const st = FS.stat(path);
      if (st.size > MAX_SNAPSHOT || st.size === 0) return;
      const list = versions(path);
      if (!force && list.length && Date.now() - list[0] < SNAPSHOT_EVERY) return;
      const old: Uint8Array = FS.readFile(path);
      const nextBytes = typeof next === 'string' ? new TextEncoder().encode(next) : next;
      if (old.length === nextBytes.length && old.every((b, i) => b === nextBytes[i])) return;
      const dir = `${HISTORY}/${key(path)}`;
      FS.mkdirTree(dir);
      // Named by when it was replaced: "this is how the file looked at <time>".
      FS.writeFile(`${dir}/${Date.now()}`, old);
      for (const t of versions(path).slice(KEEP_VERSIONS)) FS.unlink(`${dir}/${t}`);
    },

    history(path: string) {
      const dir = `${HISTORY}/${key(path)}`;
      return versions(path).map((time) => ({ time, size: FS.stat(`${dir}/${time}`).size }));
    },

    historyRead(path: string, time: number): string {
      return FS.readFile(`${HISTORY}/${key(path)}/${time}`, { encoding: 'utf8' });
    },

    /** Keeps history with a file (or a folder's files) when it's renamed. */
    renameHistory(from: string, to: string) {
      const prefix = key(from);
      for (const k of entries(HISTORY)) {
        if (k === prefix || k.startsWith(prefix + '%2F')) {
          const target = `${HISTORY}/${key(to)}${k.slice(prefix.length)}`;
          if (!exists(target)) FS.rename(`${HISTORY}/${k}`, target);
        }
      }
    },

    /** Moves a file or folder to the recycle bin instead of deleting it. */
    trash(path: string) {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const dir = `${TRASH}/${id}`;
      FS.mkdirTree(dir);
      const dirFlag = isDir(path);
      const name = path.slice(path.lastIndexOf('/') + 1);
      FS.rename(path, `${dir}/${name}`);
      FS.writeFile(`${dir}.json`, JSON.stringify({ path, time: Date.now(), dir: dirFlag }));
      return id;
    },

    trashList(): TrashItem[] {
      return entries(TRASH)
        .filter((n) => n.endsWith('.json'))
        .flatMap((n) => {
          const id = n.slice(0, -5);
          try {
            const meta = JSON.parse(FS.readFile(`${TRASH}/${n}`, { encoding: 'utf8' }));
            return [{ id, path: meta.path, time: meta.time, dir: !!meta.dir, size: size(`${TRASH}/${id}`) }];
          } catch {
            return [];
          }
        })
        .sort((a, b) => b.time - a.time);
    },

    /** Puts an item back where it was (with " (restored)" added if that name is taken). Returns the new path. */
    trashRestore(id: string): string {
      const meta = JSON.parse(FS.readFile(`${TRASH}/${id}.json`, { encoding: 'utf8' }));
      const name = meta.path.slice(meta.path.lastIndexOf('/') + 1);
      let target: string = meta.path;
      if (exists(target)) {
        const dot = meta.dir ? -1 : name.lastIndexOf('.');
        const stem = dot > 0 ? name.slice(0, dot) : name;
        const ext = dot > 0 ? name.slice(dot) : '';
        let n = 1;
        do target = `${meta.path.slice(0, meta.path.lastIndexOf('/'))}/${stem} (restored${n > 1 ? ' ' + n : ''})${ext}`;
        while (exists(target) && ++n);
      }
      FS.mkdirTree(target.slice(0, target.lastIndexOf('/')));
      FS.rename(`${TRASH}/${id}/${name}`, target);
      removeTree(`${TRASH}/${id}`);
      FS.unlink(`${TRASH}/${id}.json`);
      return target;
    },

    trashDelete(id?: string) {
      for (const item of this.trashList()) {
        if (id && item.id !== id) continue;
        removeTree(`${TRASH}/${item.id}`);
        FS.unlink(`${TRASH}/${item.id}.json`);
      }
    },

    /** Empties bin items older than 30 days. */
    purge() {
      const cutoff = Date.now() - TRASH_DAYS * 86_400_000;
      for (const item of this.trashList()) if (item.time < cutoff) this.trashDelete(item.id);
    },

    usage(): Usage {
      let files = 0;
      let bytes = 0;
      const all: { path: string; size: number }[] = [];
      for (const n of entries(ROOT)) {
        const full = `${ROOT}/${n}`;
        if (full === META) continue;
        const add = (p: string, s: number) => {
          files++;
          bytes += s;
          all.push({ path: p, size: s });
        };
        if (isDir(full)) walk(full, add);
        else add(full, FS.stat(full).size);
      }
      all.sort((a, b) => b.size - a.size);
      return { files, bytes, historyBytes: size(HISTORY), trashBytes: size(TRASH), largest: all.slice(0, 5) };
    },
  };
}
