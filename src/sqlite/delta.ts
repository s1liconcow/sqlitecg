import * as fs from 'node:fs';

// A format 3 patch describes consecutive 256 KiB windows of the target.
// Each frame starts with a uint32 LE payload length (zero = unchanged).
// Within a frame, a negative int32 LE copies that many literal bytes from
// the patch. A positive count is followed by an int32 LE displacement for
// copying from the previous snapshot. No operation can reference the output.
//
// VACUUM moves runs of SQLite pages. Look on both sides of each window in
// the input so shifted rows still match, without loading a whole database.
const WINDOW = 256 * 1024;
const MARGIN = WINDOW / 2;
const HEADER = 4;
const ANCHOR = 8;

export function maxPatchBytes(bytes: number): number {
  // Each frame is at worst one literal record plus its length prefix.
  return bytes + 2 * HEADER * Math.ceil(bytes / WINDOW);
}

function read(fd: number, offset: number, bytes: number): Buffer {
  const data = Buffer.allocUnsafe(bytes);
  for (let pos = 0; pos < bytes;) {
    const n = fs.readSync(fd, data, pos, bytes - pos, offset + pos);
    if (!n) throw new Error('Truncated SQLiteCG delta or base');
    pos += n;
  }
  return data;
}

function dictionary(fd: number, bytes: number, offset: number): Buffer {
  const start = Math.min(bytes, Math.max(0, offset - MARGIN));
  return read(fd, start, Math.min(bytes, offset + WINDOW + MARGIN) - start);
}

// Hashes only select candidate positions. Every copied byte is compared.
function bucket(data: Buffer, pos: number): number {
  const key = data.readUInt32LE(pos) ^ Math.imul(data.readUInt32LE(pos + 4), 0x9e3779b1);
  return Math.imul(key, 0x9e3779b1) >>> 16;
}

class Encoder {
  private readonly heads = new Int32Array(65536);
  private readonly links = new Int32Array((WINDOW + 2 * MARGIN) / ANCHOR);

  frame(source: Buffer, data: Buffer): Buffer {
    this.heads.fill(-1);
    for (let i = 0; i <= source.length - ANCHOR; i += ANCHOR) {
      const key = bucket(source, i);
      this.links[i / ANCHOR] = this.heads[key]!;
      this.heads[key] = i;
    }
    const out = Buffer.allocUnsafe(data.length + HEADER);
    let pos = 0, start = 0;
    function literals(end: number) {
      if (end === start) return;
      pos = out.writeInt32LE(start - end, pos);
      pos += data.copy(out, pos, start, end);
    }
    let i = 0;
    while (i <= data.length - ANCHOR) {
      let best = 0, from = 0;
      let candidate = this.heads[bucket(data, i)]!;
      // Cap work even for low-entropy data such as empty SQLite pages.
      for (let tries = 0; candidate >= 0 && tries < 8; tries++) {
        let n = 0;
        while (candidate + n < source.length && i + n < data.length &&
               source[candidate + n] === data[i + n]) n++;
        if (n > best) { best = n; from = candidate; }
        if (best >= 1024) break;
        candidate = this.links[candidate / ANCHOR]!;
      }
      if (best < ANCHOR) { i++; continue; }
      // Extend back over unsampled bytes, stopping at the previous copy.
      let first = i;
      while (first > start && from > 0 && data[first - 1] === source[from - 1]) {
        first--;
        from--;
      }
      const end = i + best;
      // A copy takes 8 bytes and may introduce another 4-byte literal header.
      if (end - first <= 12) { i++; continue; }
      literals(first);
      pos = out.writeInt32LE(end - first, pos);
      pos = out.writeInt32LE(from - first, pos);
      i = start = end;
    }
    literals(data.length);
    return out.subarray(0, pos);
  }
}

function apply(source: Buffer, patch: Buffer, size: number): Buffer {
  const out = Buffer.allocUnsafe(size);
  let pos = 0, written = 0;
  while (pos < patch.length) {
    if (pos + HEADER > patch.length) throw new Error('Truncated SQLiteCG delta record');
    const count = patch.readInt32LE(pos);
    pos += HEADER;
    if (!count || Math.abs(count) > size - written) throw new Error('Invalid SQLiteCG delta target size');
    if (count < 0) {
      if (pos - count > patch.length) throw new Error('Truncated SQLiteCG delta literal');
      written += patch.copy(out, written, pos, pos - count);
      pos -= count;
    } else {
      if (pos + HEADER > patch.length) throw new Error('Truncated SQLiteCG delta copy');
      const from = written + patch.readInt32LE(pos);
      pos += HEADER;
      if (from < 0 || from + count > source.length) throw new Error('Invalid SQLiteCG delta copy range');
      written += source.copy(out, written, from, from + count);
    }
  }
  if (written !== size) throw new Error('Invalid SQLiteCG delta target size');
  return out;
}

export function* encodeDelta(base: string, target: string): Generator<Buffer> {
  const prior = fs.openSync(base, 'r');
  try {
    const file = fs.openSync(target, 'r');
    try {
      const encoder = new Encoder();
      const bytes = fs.fstatSync(file).size;
      const oldSize = fs.fstatSync(prior).size;
      for (let offset = 0; offset < bytes; offset += WINDOW) {
        const data = read(file, offset, Math.min(bytes - offset, WINDOW));
        const source = dictionary(prior, oldSize, offset);
        const start = Math.min(offset, MARGIN);
        const header = Buffer.alloc(HEADER);
        if (source.subarray(start, start + data.length).equals(data)) {
          yield header;
          continue;
        }
        const patch = encoder.frame(source, data);
        header.writeUInt32LE(patch.length);
        yield header;
        yield patch;
      }
    } finally { fs.closeSync(file); }
  } finally { fs.closeSync(prior); }
}

// The caller verifies the gzip digest before parsing any frames, and streams
// the result through a separate length and SHA-256 check before installing it.
export function* decodeDelta(base: string, delta: string, bytes: number): Generator<Buffer> {
  const prior = fs.openSync(base, 'r');
  try {
    const file = fs.openSync(delta, 'r');
    try {
      const oldSize = fs.fstatSync(prior).size;
      let pos = 0;
      for (let offset = 0; offset < bytes; offset += WINDOW) {
        const size = Math.min(bytes - offset, WINDOW);
        const length = read(file, pos, HEADER).readUInt32LE();
        pos += HEADER;
        if (!length) {
          yield read(prior, offset, size);
          continue;
        }
        if (length > maxPatchBytes(size) - HEADER) throw new Error('Oversized SQLiteCG delta frame');
        const patch = read(file, pos, length);
        pos += length;
        yield apply(dictionary(prior, oldSize, offset), patch, size);
      }
      if (pos !== fs.fstatSync(file).size) throw new Error('Trailing data in SQLiteCG delta');
    } finally { fs.closeSync(file); }
  } finally { fs.closeSync(prior); }
}
