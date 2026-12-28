/**
 * The playground page. Text from diagrams and generated files is untrusted: it is only ever put in the
 * page with `textContent`, and the picture is shown through an <img>, where SVG cannot run script.
 */
import { extractDrawioFromPng } from 'aws-viz-engine';
import type { Plugin } from 'aws-viz-engine';
import examples from 'aws-viz-examples';
import builtInPlugins from 'aws-viz-plugins';
import { deflateRaw } from 'pako';
import { analyse, Analysis, drawPage, Finding, readConfig } from './analyse.js';
import { checkPlugin, loadPluginText } from './plugins.js';
import { createZip } from './zip.js';

const byId = <T extends HTMLElement>(id: string): T => {
  const node = document.getElementById(id);
  if (!node) throw new Error(`The page has no element with the ID ${id}.`);
  return node as T;
};

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

const SEVERITY_WORD = { error: 'Error', warning: 'Warning', info: 'Note' } as const;
const SOURCE_WORD = { diagram: 'reading the diagram', review: 'architecture review', config: 'config' } as const;

interface State {
  source?: { name: string; text: string };
  example?: string;
  analysis?: Analysis;
  page: number;
  file?: string;
  pictureUrl?: string;
  plugins: Array<{ file: string; plugin: Plugin; chosen: boolean }>;
}
const state: State = { page: 0, plugins: [] };

// ---------------------------------------------------------------------------------------------
// Tabs

const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="tab"]'));

function selectTab(tab: HTMLButtonElement, focus = false): void {
  for (const t of tabs) {
    const selected = t === tab;
    t.setAttribute('aria-selected', String(selected));
    t.tabIndex = selected ? 0 : -1;
    byId(t.getAttribute('aria-controls') ?? '').hidden = !selected;
  }
  if (focus) tab.focus();
}

for (const tab of tabs) {
  tab.addEventListener('click', () => selectTab(tab));
  tab.addEventListener('keydown', (event) => {
    const shown = tabs.filter((t) => !t.hidden);
    const at = shown.indexOf(tab);
    const next =
      event.key === 'ArrowRight' ? shown[(at + 1) % shown.length] : event.key === 'ArrowLeft' ? shown[(at + shown.length - 1) % shown.length] : event.key === 'Home' ? shown[0] : event.key === 'End' ? shown[shown.length - 1] : undefined;
    if (!next) return;
    event.preventDefault();
    selectTab(next, true);
  });
}

// ---------------------------------------------------------------------------------------------
// Showing results

function findingItem(f: Finding): HTMLLIElement {
  const li = element('li', undefined, f.severity);
  li.append(element('span', `${SEVERITY_WORD[f.severity]} ${f.code}`, 'head'));
  li.append(element('p', f.message));
  if (f.hint) li.append(element('p', f.hint, 'more'));
  li.append(element('p', f.where ? `From ${SOURCE_WORD[f.source]}: ${f.where}` : `From ${SOURCE_WORD[f.source]}`, 'more'));
  return li;
}

function showFindings(list: HTMLElement, findings: Finding[], none: string): void {
  list.replaceChildren(...(findings.length > 0 ? findings.map(findingItem) : [element('li', none, 'info')]));
}

function showError(message: string | undefined): void {
  const box = byId('error');
  box.textContent = message ?? '';
  box.hidden = message === undefined;
}

function showPicture(): void {
  const picture = byId<HTMLImageElement>('picture');
  const analysis = state.analysis;
  if (state.pictureUrl) URL.revokeObjectURL(state.pictureUrl);
  state.pictureUrl = undefined;
  if (!analysis) {
    picture.hidden = true;
    return;
  }
  const page = analysis.pages[state.page];
  const svg = drawPage(analysis, page, { cost: byId<HTMLInputElement>('cost-toggle').checked });
  state.pictureUrl = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
  picture.src = state.pictureUrl;
  const model = analysis.plan.model;
  picture.alt = `${analysis.file}${page?.pageName ? `, page ${page.pageName}` : ''}: ${model.resources.length} resources and ${model.connections.length} connections, drawn by aws-viz. The Model tab has the same content as text.`;
  picture.hidden = false;
}

function showFile(path: string | undefined): void {
  const analysis = state.analysis;
  const entry = analysis?.files.find(([p]) => p === path) ?? analysis?.files[0];
  state.file = entry?.[0];
  byId('file-name').textContent = entry?.[0] ?? '';
  byId('file-content').textContent = entry?.[1] ?? '';
  for (const button of Array.from(byId('file-list').querySelectorAll('button'))) {
    if (button.dataset['path'] === state.file) button.setAttribute('aria-current', 'true');
    else button.removeAttribute('aria-current');
  }
}

function show(): void {
  const analysis = state.analysis;
  const pageSelect = byId<HTMLSelectElement>('page');
  const several = (analysis?.pages.length ?? 0) > 1;
  pageSelect.replaceChildren(
    ...(analysis?.pages ?? []).map((p, i) => {
      const option = element('option', p.pageName ?? p.pageId);
      option.value = String(i);
      return option;
    }),
  );
  pageSelect.value = String(state.page);
  pageSelect.hidden = !several;
  byId('page-label').hidden = !several;

  const hasCost = analysis?.cost !== undefined;
  byId('tab-cost').hidden = !hasCost;
  byId('cost-toggle-label').hidden = !hasCost;
  byId('cost').textContent = analysis?.cost?.text ?? '';
  if (!hasCost && byId('tab-cost').getAttribute('aria-selected') === 'true') selectTab(tabs[0]);

  showPicture();
  byId<HTMLButtonElement>('svg-download').disabled = !analysis;
  byId<HTMLButtonElement>('zip-download').disabled = !analysis || analysis.files.length === 0;

  showFindings(byId('findings'), analysis?.findings ?? [], analysis ? 'No findings.' : 'No diagram is open.');
  byId('findings-text').textContent = analysis?.findingsText ?? '';
  byId('tab-findings').textContent = analysis ? `Findings (${analysis.findings.length})` : 'Findings';
  byId('plan').textContent = analysis?.planText ?? '';
  byId('model').textContent = analysis?.modelJson ?? '';
  byId('mermaid').textContent = analysis?.mermaid ?? '';

  const files = analysis?.files ?? [];
  byId('tab-files').textContent = analysis ? `Files (${files.length})` : 'Files';
  byId('files-count').textContent = analysis ? `${files.length} ${files.length === 1 ? 'file' : 'files'} would be written to an empty folder.` : '';
  byId('file-list').replaceChildren(
    ...files.map(([path]) => {
      const li = element('li');
      const button = element('button', path);
      button.type = 'button';
      button.dataset['path'] = path;
      button.addEventListener('click', () => showFile(path));
      li.append(button);
      return li;
    }),
  );
  showFile(state.file !== undefined && files.some(([p]) => p === state.file) ? state.file : files.find(([p]) => p === analysis?.config.template)?.[0]);

  for (const button of Array.from(byId('examples').querySelectorAll('button'))) button.setAttribute('aria-pressed', String(button.dataset['file'] === state.example));

  if (analysis) {
    const model = analysis.plan.model;
    const errors = analysis.findings.filter((f) => f.severity === 'error').length;
    const warnings = analysis.findings.filter((f) => f.severity === 'warning').length;
    const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
    byId('status').textContent = `${analysis.file}: ${count(model.resources.length, 'resource', 'resources')}, ${count(model.connections.length, 'connection', 'connections')}, ${count(errors, 'error', 'errors')}, ${count(warnings, 'warning', 'warnings')}.`;
  }
}

/** Reads the config editor, then plans the open diagram again. */
function run(): void {
  const configResult = readConfig(byId<HTMLTextAreaElement>('config').value);
  const configStatus = byId('config-status');
  if (byId<HTMLTextAreaElement>('config').value.trim() === '') configStatus.replaceChildren();
  else showFindings(configStatus, configResult.problems, 'The config is valid.');
  if (!state.source) return;
  try {
    state.analysis = analyse({ name: state.source.name, text: state.source.text, config: configResult.config, plugins: state.plugins.map((p) => p.plugin) });
    if (state.page >= state.analysis.pages.length) state.page = 0;
    showError(undefined);
  } catch (e) {
    state.analysis = undefined;
    byId('status').textContent = `${state.source.name} could not be read.`;
    showError(`aws-viz failed on this diagram: ${e instanceof Error ? e.message : String(e)}`);
  }
  show();
}

function open(name: string, text: string, example?: string): void {
  state.source = { name, text };
  state.example = example;
  state.page = 0;
  state.file = undefined;
  run();
}

// ---------------------------------------------------------------------------------------------
// Input

async function openFile(file: File): Promise<void> {
  try {
    if (/\.png$/i.test(file.name)) {
      const text = extractDrawioFromPng(new Uint8Array(await file.arrayBuffer()));
      if (text === undefined) {
        showError(`${file.name} holds no draw.io diagram. Export it from draw.io with "Include a copy of my diagram".`);
        return;
      }
      open(file.name, text);
    } else {
      open(file.name, await file.text());
    }
  } catch (e) {
    showError(`${file.name} could not be read: ${e instanceof Error ? e.message : String(e)}`);
  }
}

const fileInput = byId<HTMLInputElement>('file');
byId('choose').addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', () => {
  const file = fileInput.files?.[0];
  if (file) void openFile(file);
  fileInput.value = '';
});

const drop = byId('drop');
// Without these, a file dropped next to the box would replace the page.
for (const type of ['dragover', 'drop'] as const) {
  window.addEventListener(type, (event) => event.preventDefault());
}
drop.addEventListener('dragover', () => drop.classList.add('over'));
drop.addEventListener('dragleave', () => drop.classList.remove('over'));
window.addEventListener('drop', (event) => {
  drop.classList.remove('over');
  const file = event.dataTransfer?.files[0];
  if (file) void openFile(file);
});

byId('paste-run').addEventListener('click', () => {
  const text = byId<HTMLTextAreaElement>('paste').value;
  if (text.trim() === '') showError('Paste the text of a draw.io file first.');
  else open('pasted.drawio', text);
});

// ---------------------------------------------------------------------------------------------
// Plugins

function showPlugins(): void {
  byId('plugin-list').replaceChildren(
    ...state.plugins.map((entry) => {
      const { plugin } = entry;
      const parts = [
        [plugin.kinds?.length, 'kinds'],
        [plugin.rules?.length, 'arrows'],
        [plugin.reviewRules?.length, 'review rules'],
        [plugin.languages?.length, 'languages'],
        [plugin.targets?.length, 'targets'],
      ].filter(([n]) => n);
      const li = element('li', undefined, 'info');
      li.append(element('span', plugin.name, 'head'), element('p', `${entry.file}: ${parts.map(([n, what]) => `${n} ${what}`).join(', ') || 'adds nothing'}.`, 'more'));
      if (entry.chosen) {
        const button = element('button', 'Remove');
        button.type = 'button';
        button.setAttribute('aria-label', `Remove ${plugin.name}`);
        button.addEventListener('click', () => {
          state.plugins = state.plugins.filter((p) => p !== entry);
          showPlugins();
          run();
        });
        li.append(button);
      }
      return li;
    }),
  );
}

function showPluginError(message: string | undefined): void {
  const box = byId('plugin-error');
  box.textContent = message ?? '';
  box.hidden = message === undefined;
}

for (const { file, plugin } of builtInPlugins) {
  try {
    state.plugins.push({ file, plugin: checkPlugin(plugin, file), chosen: false });
  } catch (e) {
    showPluginError(`${file} could not be loaded: ${e instanceof Error ? e.message : String(e)}`);
  }
}
if (state.plugins.length > 0) byId<HTMLDetailsElement>('plugins').open = true;
showPlugins();

const pluginInput = byId<HTMLInputElement>('plugin-file');
byId('plugin-choose').addEventListener('click', () => pluginInput.click());
pluginInput.addEventListener('change', async () => {
  const files = Array.from(pluginInput.files ?? []);
  pluginInput.value = '';
  showPluginError(undefined);
  for (const file of files) {
    try {
      const plugin = await loadPluginText(await file.text(), file.name);
      // Choosing a plugin again replaces it, so that its author can try a change.
      state.plugins = [...state.plugins.filter((p) => p.plugin.name !== plugin.name), { file: file.name, plugin, chosen: true }];
    } catch (e) {
      showPluginError(`${file.name} could not be loaded: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  showPlugins();
  run();
});

byId('config-run').addEventListener('click', run);
byId<HTMLSelectElement>('page').addEventListener('change', (event) => {
  state.page = Number((event.target as HTMLSelectElement).value) || 0;
  showPicture();
});
byId('cost-toggle').addEventListener('change', showPicture);

// ---------------------------------------------------------------------------------------------
// Examples

const exampleList = byId('examples');
if (examples.length === 0) exampleList.append(element('li', 'This build has no examples.'));
for (const example of examples) {
  const li = element('li');
  const button = element('button', example.title);
  button.type = 'button';
  button.dataset['file'] = example.file;
  button.setAttribute('aria-pressed', 'false');
  button.addEventListener('click', async () => {
    try {
      // A script of this site: the only thing the page loads after it has started, and only when asked.
      const loaded = (await import(example.module)) as { default: string };
      open(example.file, loaded.default, example.file);
    } catch (e) {
      showError(`The example could not be loaded: ${e instanceof Error ? e.message : String(e)}`);
    }
  });
  const link = element('a', 'file');
  link.href = `examples/${encodeURIComponent(example.file)}`;
  link.download = example.file;
  link.setAttribute('aria-label', `Download ${example.file}`);
  li.append(button, link, element('p', example.description));
  exampleList.append(li);
}

// ---------------------------------------------------------------------------------------------
// Downloads

function download(name: string, data: BlobPart, type: string): void {
  const url = URL.createObjectURL(new Blob([data], { type }));
  const link = element('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

const stem = (file: string) => file.replace(/\.(drawio\.svg|drawio\.png|drawio|dio|xml|svg|png)$/i, '').replace(/[^A-Za-z0-9._-]+/g, '-') || 'diagram';

byId('zip-download').addEventListener('click', () => {
  const analysis = state.analysis;
  if (!analysis) return;
  try {
    const zip = createZip(analysis.plan.writes, { deflateRaw: (data) => deflateRaw(data) });
    download(`${stem(analysis.file)}-aws-viz.zip`, new Uint8Array(zip), 'application/zip');
  } catch (e) {
    showError(`The zip file could not be made: ${e instanceof Error ? e.message : String(e)}`);
  }
});

byId('svg-download').addEventListener('click', () => {
  const analysis = state.analysis;
  if (!analysis) return;
  const svg = drawPage(analysis, analysis.pages[state.page], { cost: byId<HTMLInputElement>('cost-toggle').checked });
  download(`${stem(analysis.file)}.svg`, svg, 'image/svg+xml');
});

show();
document.documentElement.dataset['ready'] = 'true';
