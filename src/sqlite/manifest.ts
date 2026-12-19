// Top-level bytes + sha256 always identify the ready-to-query SQLite file.
// Each delta's SQLite input is the preceding entry (initially the base).
// Its gzip identity describes the patch, and its raw identity the result.
export interface FileIdentity {
  bytes: number;
  sha256: string;
}

export interface Snapshot extends FileIdentity {
  id: string;
  revision: string | null;
  published: string;
  source: boolean;
  scip: boolean;
}

interface Compressed extends FileIdentity {
  gzip: FileIdentity;
}

export type Manifest = Snapshot & (
  { format: 1 } |
  { format: 2; gzip: FileIdentity } |
  { format: 3; base: Compressed; deltas: Compressed[] }
);

export const MAX_DELTAS = 8;
export const MAX_MANIFEST_BYTES = 4096;

function validIdentity(value: FileIdentity | undefined): boolean {
  return !!value && Number.isSafeInteger(value.bytes) && value.bytes > 0 &&
    typeof value.sha256 === 'string' && /^[0-9a-f]{64}$/.test(value.sha256);
}

function compressed(value: Compressed): boolean {
  return validIdentity(value) && validIdentity(value.gzip);
}

function validFormat(m: Manifest): boolean {
  switch (m.format) {
    case 1: return true;
    case 2: return compressed(m);
    case 3: {
      if (!compressed(m.base) || !Array.isArray(m.deltas) ||
          !m.deltas.length || m.deltas.length > MAX_DELTAS || !m.deltas.every(compressed)) return false;
      const last = m.deltas.at(-1)!;
      return last.sha256 === m.sha256 && last.bytes === m.bytes;
    }
    default: return false;
  }
}

export function parseManifest(raw: string, id: string): Manifest {
  const m = JSON.parse(raw);
  if (!validIdentity(m) || m.id !== id || !validFormat(m) ||
      typeof m.published !== 'string' || !Number.isFinite(Date.parse(m.published)) ||
      !(m.revision === null || (typeof m.revision === 'string' && /^[0-9a-f]{40,64}$/.test(m.revision))) ||
      typeof m.source !== 'boolean' || typeof m.scip !== 'boolean') {
    throw new Error(`Invalid SQLiteCG manifest for ${id}`);
  }
  return m;
}

function identity({ bytes, sha256 }: FileIdentity): FileIdentity {
  return { bytes, sha256 };
}

// Avoid carrying extra fields supplied by a previous manifest into the next.
function step(file: FileIdentity, gzip: FileIdentity): Compressed {
  return { ...identity(file), gzip: identity(gzip) };
}

export function deltaBudget(prev: Manifest, next: Snapshot): number {
  if (prev.format === 1 || prev.source !== next.source || prev.scip !== next.scip ||
      next.bytes < prev.bytes / 2) return 0;
  if (prev.format === 2) return prev.gzip.bytes / 2;
  if (prev.deltas.length >= MAX_DELTAS) return 0;
  // Limit extra bytes and replay work for new readers and stateless CI.
  return prev.base.gzip.bytes / 2 - prev.deltas.reduce((sum, d) => sum + d.gzip.bytes, 0);
}

export function appendDelta(prev: Manifest, next: Snapshot, gzip: FileIdentity): Manifest {
  if (prev.format === 1) throw new Error('Cannot extend a raw SQLite snapshot');
  const base = prev.format === 2 ? prev : prev.base;
  const deltas = prev.format === 2 ? [] : prev.deltas.map(d => step(d, d.gzip));
  return { ...next, format: 3, base: step(base, base.gzip), deltas: [...deltas, step(next, gzip)] };
}

export interface Part {
  kind: 'raw' | 'gzip' | 'delta';
  object: FileIdentity;
  result: FileIdentity;
}

export function parts(m: Manifest): Part[] {
  if (m.format === 1) return [{ kind: 'raw', object: m, result: m }];
  if (m.format === 2) return [{ kind: 'gzip', object: m.gzip, result: m }];
  const list: Part[] = [{ kind: 'gzip', object: m.base.gzip, result: m.base }];
  for (const d of m.deltas) list.push({ kind: 'delta', object: d.gzip, result: d });
  return list;
}
