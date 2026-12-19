import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, expect, it, vi } from 'vitest';
import { manifestKey, snapshot } from '../src/sqlite/distribution';
import { MAX_MANIFEST_BYTES } from '../src/sqlite/manifest';
import { publicConfig, pullPublic } from '../src/sqlite/public';

const id = 'team/project';
const url = 'https://pub-fixture.r2.dev/indexes';
const identity = (body: Buffer) => ({ bytes: body.length, sha256: createHash('sha256').update(body).digest('hex') });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('reads anonymous public objects and reuses a verified cache without AWS credentials', async () => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'sqlitecg-public-'));
  try {
    const root = join(dir, 'project');
    const nested = join(root, 'src');
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(join(root, 'spannercg.json'), JSON.stringify({ repoId: id, sqlitecg: { publicUrl: url } }));
    fs.writeFileSync(join(nested, 'fixture.ts'), 'export function example() { return 42; }');
    expect(publicConfig(nested)).toEqual({ id, url });
    execFileSync(process.execPath, [join(__dirname, '../dist/bin/sqlitecg.js'), 'index', root, '--quiet'], {
      env: { ...process.env, SQLITECG_HOME: join(dir, 'writer'), SPANNERCG_NO_DAEMON: '1' },
    });
    const file = join(dir, 'db.sqlite');
    snapshot(root, file, false);
    const db = fs.readFileSync(file);
    const gz = gzipSync(db);
    const manifest = {
      id, revision: null, published: new Date().toISOString(), source: false, scip: false,
      format: 2, ...identity(db), gzip: identity(gz),
    };
    const pointer = url + '/' + manifestKey(id);
    const object = url + '/objects/' + manifest.gzip.sha256 + '.sqlite.gz';
    const request = vi.fn(async (key: string, opts: RequestInit) => {
      expect(opts).toMatchObject({ credentials: 'omit', redirect: 'error' });
      expect(new Headers(opts.headers).has('authorization')).toBe(false);
      if (key === pointer) return Response.json(manifest);
      if (key === object) return new Response(gz);
      throw new Error('Unexpected public URL');
    });
    vi.stubGlobal('fetch', request);
    vi.stubEnv('SQLITECG_HOME', join(dir, 'reader'));
    expect((await pullPublic(id, url + '/')).transferred).toHaveLength(1);
    expect((await pullPublic(id, url)).transferred).toHaveLength(0);
    expect(request.mock.calls.map(call => call[0])).toEqual([pointer, object, pointer]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}, 30_000);

it('rejects insecure URLs, error responses and oversized streamed manifests', async () => {
  const request = vi.fn().mockResolvedValueOnce(new Response(null, { status: 403 }))
    .mockResolvedValueOnce(new Response('x'.repeat(MAX_MANIFEST_BYTES + 1)));
  vi.stubGlobal('fetch', request);
  for (const prefix of ['http://example.org', 'https://user@example.org', url + '?token=test', url + '#frag']) {
    await expect(pullPublic(id, prefix)).rejects.toThrow(/public HTTPS/);
  }
  expect(request).not.toHaveBeenCalled();
  await expect(pullPublic(id, url)).rejects.toThrow(/HTTP 403/);
  await expect(pullPublic(id, url)).rejects.toThrow(/Oversized/);
});
