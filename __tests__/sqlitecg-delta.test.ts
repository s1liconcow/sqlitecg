import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { decodeDelta, encodeDelta, maxPatchBytes } from '../src/sqlite/delta';
import {
  appendDelta, deltaBudget, MAX_DELTAS, MAX_MANIFEST_BYTES, parseManifest, parts,
  type Manifest, type Snapshot,
} from '../src/sqlite/manifest';

const window = 256 * 1024;
const bytes = Buffer.concat(Array.from({ length: 19200 }, (_, i) =>
  createHash('sha256').update(String(i)).digest()));

describe('windowed SQLite patches', () => {
  let dir: string, base: string, target: string, patch: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlitecg-patches-'));
    base = path.join(dir, 'before');
    target = path.join(dir, 'after');
    patch = path.join(dir, 'delta');
    fs.writeFileSync(base, bytes);
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('reconstructs edits, shifted pages, truncated windows and extensions byte for byte', () => {
    for (const next of [
      bytes, bytes.subarray(0, 1), bytes.subarray(0, window), bytes.subarray(0, window + 1),
      Buffer.concat([bytes.subarray(0, window - 1), Buffer.alloc(4096), bytes.subarray(window - 1)]),
      Buffer.concat([bytes, bytes]), Buffer.alloc(bytes.length), Buffer.from(bytes).fill(7, 0, 8),
    ]) {
      fs.writeFileSync(target, next);
      const encoded = Buffer.concat([...encodeDelta(base, target)]);
      expect(encoded.length).toBeLessThanOrEqual(maxPatchBytes(next.length));
      if (next === bytes) expect(encoded.length).toBe(4 * Math.ceil(bytes.length / window));
      fs.writeFileSync(patch, encoded);
      expect(Buffer.concat([...decodeDelta(base, patch, next.length)]).equals(next)).toBe(true);
      expect(fs.readFileSync(base).equals(bytes)).toBe(true);
    }
  });

  it('rejects truncated, oversized, incorrectly sized and trailing data', () => {
    const decode = () => [...decodeDelta(base, patch, window)];
    fs.writeFileSync(patch, Buffer.alloc(3));
    expect(decode).toThrow(/Truncated/);
    fs.writeFileSync(patch, Buffer.alloc(4, 255));
    expect(decode).toThrow(/Oversized/);
    fs.writeFileSync(patch, Buffer.from([4, 0, 0, 0, 0, 0, 0, 0]));
    expect(decode).toThrow(/target size/);
    fs.writeFileSync(patch, Buffer.from([8, 0, 0, 0, 1, 0, 0, 0, 255, 255, 255, 255]));
    expect(decode).toThrow(/copy range/);
    fs.writeFileSync(patch, Buffer.from([4, 0, 0, 0, 255, 255, 255, 255]));
    expect(decode).toThrow(/literal/);
    fs.writeFileSync(patch, Buffer.alloc(5));
    expect(decode).toThrow(/Trailing/);
  });
});

describe('bounded manifest chains', () => {
  const id = 'a'.repeat(240);
  const identity = (n: number) => ({ bytes: 10000, sha256: n.toString(16).padStart(64, '0') });
  const next = (n: number): Snapshot => ({ ...identity(n), id, revision: '1'.repeat(40),
    source: false, scip: false, published: new Date(0).toISOString() });
  const base: Manifest = { ...next(1), format: 2, gzip: identity(2) };
  const delta = { ...identity(3), bytes: 50 };

  it('caps chain depth and aggregate bytes, and never chains across source or SCIP changes', () => {
    expect(deltaBudget(base, { ...next(2), source: true })).toBe(0);
    expect(deltaBudget(base, { ...next(2), scip: true })).toBe(0);
    expect(deltaBudget({ ...next(1), format: 1 }, next(2))).toBe(0);
    const heavy = appendDelta(base, next(4), { ...delta, bytes: 5000 });
    expect(deltaBudget(heavy, next(5))).toBe(0);
    let current: Manifest = base;
    for (let i = 0; i < MAX_DELTAS; i++) {
      expect(deltaBudget(current, next(i + 2))).toBeGreaterThan(delta.bytes);
      current = appendDelta(current, next(i + 2), delta);
    }
    expect(deltaBudget(current, next(42))).toBe(0);
    expect(Buffer.byteLength(JSON.stringify(current))).toBeLessThanOrEqual(MAX_MANIFEST_BYTES);
    expect(parts(parseManifest(JSON.stringify(current), id))).toHaveLength(MAX_DELTAS + 1);
    const extra = appendDelta(current, next(42), delta);
    expect(() => parseManifest(JSON.stringify(extra), id)).toThrow(/Invalid/);
  });

  it('rejects incorrect final identities, empty chains and invalid object identifiers', () => {
    const current = appendDelta(base, next(4), delta);
    for (const change of [
      { sha256: base.sha256 }, { bytes: 1 }, { deltas: [] }, { deltas: [null] }, { base: null },
      { base: { ...base, gzip: { ...delta, sha256: '../outside' } } },
      { deltas: [{ ...next(4), gzip: { ...delta, bytes: -1 } }] },
    ]) {
      expect(() => parseManifest(JSON.stringify({ ...current, ...change }), id)).toThrow(/Invalid/);
    }
  });
});
