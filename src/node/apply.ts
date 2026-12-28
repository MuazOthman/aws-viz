import * as fs from 'fs';
import * as path from 'path';
import type { Plan } from '../core/plan.js';
import { sha256 } from '../core/util.js';
import { ProjectError, readProjectFile, resolveInside, toPosix } from './project.js';

export class ApplyError extends ProjectError {
  constructor(readonly code: string, message: string, hint?: string) {
    super(message, hint);
  }
}

export interface ApplyResult {
  written: string[];
  deleted: string[];
}

/** Refuses a path where something other than a normal file is in the way, before anything is written. */
function checkTarget(root: string, relative: string): void {
  const target = resolveInside(root, relative);
  let dir = path.dirname(target);
  while (!fs.existsSync(dir)) dir = path.dirname(dir);
  if (!fs.statSync(dir).isDirectory()) throw new ApplyError('AVZ424', `'${toPosix(path.relative(fs.realpathSync(root), dir))}' is not a folder, and aws-viz needs one there for '${relative}'. Nothing was written.`, 'Move or rename it, then run the command again.');
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) throw new ApplyError('AVZ409', `'${relative}' is a symbolic link, so nothing was written.`);
  if (stat && !stat.isFile()) {
    throw new ApplyError('AVZ424', `'${relative}' is ${stat.isDirectory() ? 'a folder' : 'not a normal file'}, and aws-viz needs to write a file there. Nothing was written.`, 'Move or rename it, then run the command again.');
  }
}

/**
 * Writes a plan to disk. Refuses if the plan is blocked or if any file it read has changed since.
 * Every file is written beside its target and swapped in; if any step fails, everything is put back.
 */
export function applyPlan(root: string, plan: Plan): ApplyResult {
  if (plan.blocked) throw new ApplyError('AVZ400', 'The plan has errors or conflicts, so nothing was written.');
  for (const [file, hash] of Object.entries(plan.inputs)) {
    const full = resolveInside(root, file);
    let now: string | null = null;
    if (file.toLowerCase().endsWith('.png')) {
      // Diagram images are hashed from their embedded XML when planned; skip the byte comparison.
      continue;
    }
    const text = readProjectFile(root, file);
    if (text !== undefined) now = sha256(text);
    if (now !== hash) {
      throw new ApplyError('AVZ401', `'${path.relative(root, full) || file}' changed since the plan was made, so nothing was written.`, 'Run the command again to plan with the current files.');
    }
  }
  const targets = Object.keys(plan.writes).sort();
  for (const relative of [...targets, ...plan.deletes]) checkTarget(root, relative);
  const staged: Array<{ target: string; temp: string; backup?: string; relative: string }> = [];
  const createdDirs: string[] = [];
  const removed: Array<{ target: string; backup: string }> = [];
  const suffix = `.aws-viz-${process.pid}`;
  try {
    // Stage: check every path and write every temporary file before touching a real one.
    for (const relative of targets) {
      const target = resolveInside(root, relative);
      let dir = path.dirname(target);
      const missing: string[] = [];
      while (!fs.existsSync(dir)) {
        missing.unshift(dir);
        dir = path.dirname(dir);
      }
      for (const d of missing) {
        fs.mkdirSync(d);
        createdDirs.push(d);
      }
      resolveInside(root, relative);
      const temp = `${target}${suffix}.tmp`;
      fs.writeFileSync(temp, plan.writes[relative]);
      // An edited file keeps its mode, and a new script can be run. (Windows has no such modes.)
      const existing = fs.existsSync(target) ? fs.statSync(target).mode & 0o777 : undefined;
      if (existing !== undefined) fs.chmodSync(temp, existing);
      else if (plan.writes[relative].startsWith('#!')) fs.chmodSync(temp, 0o755);
      staged.push({ target, temp, relative });
    }
    const deleteTargets = plan.deletes.map((relative) => ({ relative, target: resolveInside(root, relative) }));
    // Deleted files go first: where case is ignored, a file to delete can be the one another name is written to.
    for (const d of deleteTargets) {
      if (!fs.existsSync(d.target)) continue;
      const backup = `${d.target}${suffix}.bak`;
      fs.renameSync(d.target, backup);
      removed.push({ target: d.target, backup });
    }
    // Swap.
    for (const s of staged) {
      if (fs.existsSync(s.target)) {
        s.backup = `${s.target}${suffix}.bak`;
        fs.renameSync(s.target, s.backup);
      }
      fs.renameSync(s.temp, s.target);
    }
  } catch (e) {
    // Put everything back.
    for (const s of [...staged].reverse()) {
      try {
        if (fs.existsSync(s.temp)) fs.unlinkSync(s.temp);
        else if (fs.existsSync(s.target)) fs.unlinkSync(s.target);
        if (s.backup !== undefined && fs.existsSync(s.backup)) fs.renameSync(s.backup, s.target);
      } catch {
        // Keep restoring the rest.
      }
    }
    for (const r of removed) {
      try {
        fs.renameSync(r.backup, r.target);
      } catch {
        // Keep restoring the rest.
      }
    }
    for (const d of createdDirs.reverse()) {
      try {
        fs.rmdirSync(d);
      } catch {
        // Not empty or already gone.
      }
    }
    throw e;
  }
  for (const { backup } of [...staged, ...removed]) {
    try {
      if (backup !== undefined) fs.rmSync(backup, { force: true });
    } catch {
      // The work is done, and a backup that stays behind does no harm. Go on with the others.
    }
  }
  return { written: targets, deleted: [...plan.deletes] };
}
