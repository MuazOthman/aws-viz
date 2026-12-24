/**
 * A small ZIP writer with no dependencies.
 *
 * Entries are stored as they are, or compressed when a `deflateRaw` function is given (the playground
 * passes pako's). The output is the same for the same input: entries are sorted by name and carry a
 * fixed date. Names are UTF-8 (flag bit 11).
 */

export interface ZipOptions {
  /** Raw DEFLATE (no zlib header). Used for an entry only when it makes the entry smaller. */
  deflateRaw?: (data: Uint8Array) => Uint8Array;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** CRC-32 as ZIP, PNG and gzip use it. */
export function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * The name an entry gets, or undefined when the path cannot be stored safely: absolute paths, drive
 * letters, `..` segments and control characters are refused, so unpacking never writes outside the
 * folder it is unpacked into.
 */
export function safeZipName(path: string): string | undefined {
  const name = path.replace(/\\/g, '/').replace(/^(\.\/)+/, '');
  // eslint-disable-next-line no-control-regex
  if (name === '' || name.startsWith('/') || /^[A-Za-z]:/.test(name) || /[\u0000-\u001f\u007f]/.test(name)) return undefined;
  const parts = name.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..')) return undefined;
  return name;
}

// 1980-01-01 00:00:00, the earliest date the format has. A fixed date keeps the output reproducible.
const DOS_TIME = 0;
const DOS_DATE = (0 << 9) | (1 << 5) | 1;
const UTF8_NAMES = 0x0800;
const LIMIT_16 = 0xffff;
const LIMIT_32 = 0xffffffff;

/**
 * Builds a ZIP archive from path → text. Throws when a path is not safe (see `safeZipName`), when two
 * paths give the same name, or when the archive would need ZIP64.
 */
export function createZip(files: Record<string, string | Uint8Array>, options: ZipOptions = {}): Uint8Array {
  const encoder = new TextEncoder();
  const entries: Array<{ name: Uint8Array; data: Uint8Array; method: number; crc: number; size: number; offset: number }> = [];
  const seen = new Set<string>();
  const paths = Object.keys(files).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (paths.length > LIMIT_16) throw new Error('Too many files for a ZIP archive without ZIP64.');

  let offset = 0;
  for (const path of paths) {
    const name = safeZipName(path);
    if (name === undefined) throw new Error(`'${path}' cannot be put in a ZIP archive: it is not a plain relative path.`);
    if (seen.has(name)) throw new Error(`Two files have the name '${name}'.`);
    seen.add(name);
    const content = files[path];
    const raw = typeof content === 'string' ? encoder.encode(content) : content;
    let data = raw;
    let method = 0;
    if (options.deflateRaw && raw.length > 0) {
      const packed = options.deflateRaw(raw);
      if (packed.length < raw.length) {
        data = packed;
        method = 8;
      }
    }
    const nameBytes = encoder.encode(name);
    if (nameBytes.length > LIMIT_16) throw new Error(`The name '${name}' is too long for a ZIP archive.`);
    entries.push({ name: nameBytes, data, method, crc: crc32(raw), size: raw.length, offset });
    offset += 30 + nameBytes.length + data.length;
  }
  const directoryOffset = offset;
  const directorySize = entries.reduce((n, e) => n + 46 + e.name.length, 0);
  const total = directoryOffset + directorySize + 22;
  if (total > LIMIT_32) throw new Error('The files are too large for a ZIP archive without ZIP64.');

  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  let at = 0;
  const u16 = (v: number) => {
    view.setUint16(at, v, true);
    at += 2;
  };
  const u32 = (v: number) => {
    view.setUint32(at, v, true);
    at += 4;
  };
  const bytes = (b: Uint8Array) => {
    out.set(b, at);
    at += b.length;
  };

  for (const e of entries) {
    u32(0x04034b50); // local file header
    u16(e.method === 8 ? 20 : 10); // version needed
    u16(UTF8_NAMES);
    u16(e.method);
    u16(DOS_TIME);
    u16(DOS_DATE);
    u32(e.crc);
    u32(e.data.length);
    u32(e.size);
    u16(e.name.length);
    u16(0); // extra field length
    bytes(e.name);
    bytes(e.data);
  }
  for (const e of entries) {
    u32(0x02014b50); // central directory header
    u16(20); // made by: MS-DOS attribute format, version 2.0
    u16(e.method === 8 ? 20 : 10);
    u16(UTF8_NAMES);
    u16(e.method);
    u16(DOS_TIME);
    u16(DOS_DATE);
    u32(e.crc);
    u32(e.data.length);
    u32(e.size);
    u16(e.name.length);
    u16(0); // extra
    u16(0); // comment
    u16(0); // disk number
    u16(0); // internal attributes
    u32(0); // external attributes
    u32(e.offset);
    bytes(e.name);
  }
  u32(0x06054b50); // end of central directory
  u16(0);
  u16(0);
  u16(entries.length);
  u16(entries.length);
  u32(directorySize);
  u32(directoryOffset);
  u16(0);
  return out;
}
