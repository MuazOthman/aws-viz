import { spawnSync } from 'child_process';
import * as path from 'path';
import { normaliseConfig } from '../core/config';
import { extractDrawioFromPng } from '../core/parser/drawio';
import { CONFIG_FILE_NAME, isDiagram, ProjectError } from './project';

const EMPTY_DIAGRAM = '<mxfile><diagram id="empty" name="Page-1"><mxGraphModel><root/></mxGraphModel></diagram></mxfile>';

/** The diagrams of a project at an earlier commit, in the form `planProject` takes. */
export interface BaseDiagrams {
  diagrams: string[];
  diagramText: Record<string, string>;
}

/**
 * Reads the diagrams at `ref`, to compare with the ones now. A diagram that was part of the project then and
 * isn't now is included, so what it held shows as removed. One that is new is compared with an empty diagram.
 *
 * @param now The diagrams of the project now, as the plan lists them.
 * @param chosen True if the caller named them. Then only those are compared.
 */
export function diagramsAtCommit(root: string, ref: string, now: string[], chosen: boolean): BaseDiagrams {
  const git = (args: string[]): Buffer | undefined => {
    const r = spawnSync('git', args, { cwd: root, maxBuffer: 64 * 1024 * 1024 });
    return r.status === 0 ? r.stdout : undefined;
  };
  const prefix = git(['rev-parse', '--show-prefix'])?.toString('utf-8').trim();
  if (prefix === undefined) throw new ProjectError('This folder is not in a Git repository.');
  // A ref that starts with a dash would be read by git as an option.
  if (ref.startsWith('-') || git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]) === undefined) throw new ProjectError(`'${ref}' is not a commit, branch or tag in this repository.`);
  const clean = (file: string) => path.posix.normalize(file.replace(/\\/g, '/'));
  const show = (file: string) => git(['show', `${ref}:${prefix}${clean(file)}`]);

  let then: string[] | undefined;
  if (!chosen) {
    let raw: unknown;
    try {
      raw = JSON.parse(show(CONFIG_FILE_NAME)?.toString('utf-8') ?? '{}');
    } catch {
      raw = undefined; // Not valid then: the defaults applied.
    }
    const configured = normaliseConfig(raw).diagrams;
    // Without a list in the config, the diagrams are the files in the project folder.
    const inFolder = () => (git(['ls-tree', '--full-tree', '-z', '--name-only', `${ref}:${prefix}`])?.toString('utf-8') ?? '').split('\0').filter(isDiagram).sort();
    then = (configured.length > 0 ? configured : inFolder()).map(clean).filter((f) => !f.startsWith('../') && !path.posix.isAbsolute(f));
  }
  const names = new Set(now.map(clean));
  const diagrams = [...now, ...(then ?? []).filter((f) => !names.has(f))];
  const diagramText: Record<string, string> = {};
  for (const file of diagrams) {
    const content = then && !then.includes(clean(file)) ? undefined : show(file);
    const text = content && file.toLowerCase().endsWith('.png') ? extractDrawioFromPng(new Uint8Array(content)) : content?.toString('utf-8');
    diagramText[file] = text ?? EMPTY_DIAGRAM;
  }
  return { diagrams, diagramText };
}
