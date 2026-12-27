import * as fs from 'fs';
import * as path from 'path';

export interface Watching {
  /** Looks again at which files to watch, and in which folders they are. */
  refresh(): void;
  close(): void;
}

/**
 * Calls `changed` when one of the files is saved, replaced, created or deleted. Folders are watched, not files,
 * because many editors save by replacing the file. A folder that does not exist yet is noticed in the one above it.
 *
 * @param files Paths relative to the root.
 */
export function watchFiles(root: string, files: () => string[], changed: () => void): Watching {
  const watchers = new Map<string, fs.FSWatcher>();
  let wanted = new Map<string, Set<string>>();
  const drop = (dir: string) => {
    watchers.get(dir)?.close();
    watchers.delete(dir);
  };
  const refresh = () => {
    wanted = new Map([[path.resolve(root), new Set<string>()]]);
    for (const file of files()) {
      let at = path.resolve(root, file);
      if (path.relative(root, at).startsWith('..')) continue;
      while (at !== path.resolve(root) && at !== path.dirname(at)) {
        const dir = path.dirname(at);
        (wanted.get(dir) ?? wanted.set(dir, new Set()).get(dir)!).add(path.basename(at));
        at = dir;
      }
    }
    for (const dir of [...watchers.keys()]) if (!wanted.has(dir) || !fs.existsSync(dir)) drop(dir);
    for (const dir of wanted.keys()) {
      if (watchers.has(dir) || !fs.existsSync(dir)) continue;
      const watcher = fs.watch(dir, (_event, filename) => {
        const name = filename?.toString();
        // Some systems don't say which file it was.
        if (name !== undefined && !wanted.get(dir)?.has(name) && !(dir === path.resolve(root) && /\.(drawio|dio)(\.svg|\.png|\.xml)?$/i.test(name))) return;
        // A folder that was replaced needs a new watcher.
        if (!fs.existsSync(dir)) drop(dir);
        changed();
      });
      watcher.on('error', () => drop(dir));
      watchers.set(dir, watcher);
    }
  };
  refresh();
  return {
    refresh,
    close: () => {
      for (const dir of [...watchers.keys()]) drop(dir);
    },
  };
}
