/** Turns what a shape says into what a template can use. */

/** "Get Items" becomes "GetItems". Names that are already letters and digits are returned unchanged. */
export function toLogicalId(label: string): string {
  const words = label
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .split(/[^A-Za-z0-9]+/)
    .filter((w) => w !== '');
  let id = words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join('');
  if (/^[0-9]/.test(id)) id = `R${id}`;
  return id.slice(0, 200);
}

/** Letters and digits only, as aws-viz 0.0.x named things. Kept so that adopted projects keep their names. */
export function cleanString(s: string): string {
  return s.replace(/[^a-zA-Z0-9]/g, '');
}

/** How two labels are compared when matching by name: case, spacing and punctuation are ignored. */
export function normaliseLabel(label: string): string {
  return label
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
}

/** The resource that a name in a setting such as `dlq=` means: the one with that logical ID, or else with that label. */
export function resourceByName<T extends { logicalId: string; label: string }>(resources: T[], name: string): T | undefined {
  const n = normaliseLabel(name);
  return resources.find((r) => r.logicalId === name) ?? resources.find((r) => normaliseLabel(r.label) === n);
}

/** "ItemsTable" becomes "itemsTable", for variable names in generated code. */
export function toCamelCase(id: string): string {
  if (/^[A-Z0-9]+$/.test(id)) return id.toLowerCase();
  return id.replace(/^[A-Z]+(?=[A-Z][a-z]|$)|^[A-Z]/, (m) => m.toLowerCase());
}

/** "ItemsTable" becomes "items_table", for Python. */
export function toSnakeCase(id: string): string {
  return id
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase();
}

/** Picks a name that is not taken yet, adding the kind's suffix first and a number after that. */
export function uniqueName(wanted: string, suffix: string, taken: Set<string>): { name: string; clashed: boolean } {
  if (!taken.has(wanted)) return { name: wanted, clashed: false };
  const withSuffix = wanted.endsWith(suffix) ? wanted : `${wanted}${suffix}`;
  if (!taken.has(withSuffix)) return { name: withSuffix, clashed: true };
  for (let i = 2; ; i++) {
    if (!taken.has(`${withSuffix}${i}`)) return { name: `${withSuffix}${i}`, clashed: true };
  }
}
