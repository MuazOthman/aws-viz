import { spawnSync } from 'child_process';
import * as path from 'path';
import { extractDrawioFromPng } from '../core/parser/drawio.js';
import { isDiagram, loadConfig, ProjectError } from './project.js';

const EMPTY_DIAGRAM = '<mxfile><diagram id="empty" name="Page-1"><mxGraphModel><root/></mxGraphModel></diagram></mxfile>';

/** A project at an earlier commit, in the form `planProject` takes. */
export interface ProjectAtCommit {
  diagrams: string[];
  diagramText: Record<string, string>;
  read(path: string): string | undefined;
}

/**
 * Reads the project at `ref`, to compare with the one now. Its config, lock file and templates are the ones of that
 * commit: with those of now, a changed default or a changed logical ID would be in both versions and show nowhere.
 *
 * A diagram that was part of the project then and isn't now is included, so what it held shows as removed. One that
 * is new is compared with an empty diagram.
 *
 * @param now The diagrams of the project now, as the plan lists them.
 * @param chosen True if the caller named them. Then only those are compared.
 */
export function projectAtCommit(root: string, ref: string, now: string[], chosen: boolean): ProjectAtCommit {
  const git = (args: string[]): Buffer | undefined => {
    const r = spawnSync('git', args, { cwd: root, maxBuffer: 64 * 1024 * 1024 });
    return r.status === 0 ? r.stdout : undefined;
  };
  const prefix = git(['rev-parse', '--show-prefix'])?.toString('utf-8').trim();
  if (prefix === undefined) throw new ProjectError('This folder is not in a Git repository.');
  // A ref that starts with a dash would be read by git as an option.
  if (ref.startsWith('-') || git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]) === undefined) throw new ProjectError(`'${ref}' is not a commit, branch or tag in this repository.`);
  const clean = (file: string) => path.posix.normalize(file.replace(/\\/g, '/'));
  const files = new Set((git(['ls-tree', '-r', '--full-tree', '-z', '--name-only', `${ref}:${prefix}`])?.toString('utf-8') ?? '').split('\0'));
  const show = (file: string) => (files.has(clean(file)) ? git(['show', `${ref}:${prefix}${clean(file)}`]) : undefined);
  const texts = new Map<string, string | undefined>();
  const read = (file: string) => {
    if (!texts.has(file)) texts.set(file, show(file)?.toString('utf-8'));
    return texts.get(file);
  };

  let then: string[] | undefined;
  if (!chosen) {
    const configured = loadConfig(root, read).config.diagrams;
    // Without a list in the config, the diagrams are the files in the project folder.
    then = configured.length > 0 ? configured.map(clean).filter((f) => files.has(f)) : [...files].filter((f) => !f.includes('/') && isDiagram(f)).sort();
  }
  const names = new Set(now.map(clean));
  const diagrams = [...now, ...(then ?? []).filter((f) => !names.has(f))];
  const diagramText: Record<string, string> = {};
  for (const file of diagrams) {
    const content = then && !then.includes(clean(file)) ? undefined : show(file);
    const text = content && file.toLowerCase().endsWith('.png') ? extractDrawioFromPng(new Uint8Array(content)) : content?.toString('utf-8');
    diagramText[file] = text ?? EMPTY_DIAGRAM;
  }
  return { diagrams, diagramText, read };
}
