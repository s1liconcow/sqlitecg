import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { expect, it } from 'vitest';

// Resolve the plugin's executable through the package bin map, like npm,
// without requiring a global install or a platform-specific shell wrapper.
type Request = (method: string, params: object) => Promise<any>;
async function withPlugin(cwd: string, home: string, use: (call: Request) => Promise<void>) {
  const json = (name: string) => JSON.parse(fs.readFileSync(path.join(__dirname, '..', name), 'utf8'));
  const server = json('plugin/.codex-plugin/.mcp.json').mcpServers.spannercg;
  const cli = path.resolve(__dirname, '..', json('package.json').bin[server.command]);
  const child = spawn(process.execPath, [cli, ...server.args], {
    cwd, timeout: 20000,
    env: { ...process.env, SQLITECG_HOME: home, SPANNERCG_NO_DAEMON: '1',
      SPANNERCG_WASM_RELAUNCHED: '1', SPANNERCG_MCP_TOOLS: '', AWS_EC2_METADATA_DISABLED: 'true' },
  });
  const closed = once(child, 'close');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  async function call(method: string, params: object) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
    for (;;) {
      const line = await lines.next();
      if (line.done) throw new Error('MCP plugin exited before replying to ' + method);
      const msg = JSON.parse(line.value);
      if (msg.id !== id) continue;
      expect(msg.error).toBeUndefined();
      return msg.result;
    }
  }
  try {
    await call('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    await use(call);
  } finally {
    child.stdin.end();
    await closed;
  }
}

async function queryOfflinePlugin(cwd: string, home: string, repo: string) {
  await withPlugin(cwd, home, async call => {
    const expected = {
      list_repos: [{}, repo],
      status: [{ repo }, 'Files indexed'],
      files: [{ repo }, 'demo.ts'],
      search: [{ repo, query: 'replacement' }, 'demo.ts'],
      explore: [{ repo, query: 'replacement' }, 'demo.ts'],
      node: [{ repo, symbol: 'replacement' }, 'demo.ts'],
      callers: [{ repo, symbol: 'replacement' }, 'newCaller'],
      callees: [{ repo, symbol: 'newCaller' }, 'replacement'],
      impact: [{ repo, symbol: 'replacement' }, 'newCaller'],
    } as const;
    const { tools } = await call('tools/list', {});
    expect(tools.map((tool: { name: string }) => tool.name).sort())
      .toEqual(Object.keys(expected).map(key => 'spannercg_' + key).sort());
    for (const [key, [args, text]] of Object.entries(expected)) {
      const result = await call('tools/call', { name: 'spannercg_' + key, arguments: args });
      expect(result.isError, key).toBeFalsy();
      expect(result.content[0].text, key).toContain(text);
    }
  });
}

// Exercise the real AWS SDK over loopback. Keep the HTTP fixture independent
// of credentials, Docker and external buckets, including in CI.
it('publishes and refreshes complete SQLite graphs with atomic offline fallback', async () => {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'sqlitecg-s3-'));
  const writer = path.join(dir, 'writer');
  const reader = path.join(dir, 'reader');
  const root = path.join(dir, 'project');
  const source = path.join(root, 'demo.ts');
  const objects = new Map<string, Buffer>();
  const log: string[] = [];
  const etag = (body: Buffer) => '"' + createHash('md5').update(body).digest('hex') + '"';
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://localhost');
    const key = url.pathname;
    log.push(req.method + ' ' + key);
    const prior = objects.get(key);
    res.setHeader('Content-Type', 'application/xml');
    if (req.method === 'PUT') {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c);
      const body = Buffer.concat(chunks);
      if (key.endsWith('.json') && (prior
        ? req.headers['if-match'] !== etag(prior)
        : req.headers['if-none-match'] !== '*')) {
        res.writeHead(412).end('<Error><Code>PreconditionFailed</Code></Error>');
        return;
      }
      objects.set(key, body);
      res.setHeader('ETag', etag(body));
      res.end();
    } else if (url.searchParams.get('list-type') === '2') {
      const keys = [...objects.keys()].filter(k => k.endsWith('.json'));
      res.end('<ListBucketResult><IsTruncated>false</IsTruncated>' + keys.map(k =>
        '<Contents><Key>' + k.slice('/test-bucket/'.length) + '</Key></Contents>').join('') + '</ListBucketResult>');
    } else if (!prior) {
      res.writeHead(404).end('<Error><Code>NoSuchKey</Code></Error>');
    } else {
      res.setHeader('Content-Length', prior.length);
      res.setHeader('ETag', etag(prior));
      res.end(prior);
    }
  });
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected loopback port');
    const cli = path.join(__dirname, '../dist/bin/sqlitecg.js');
    const run = async (home: string, ...args: string[]) =>
      (await promisify(execFile)(process.execPath, [cli, ...args], {
        cwd: dir,
        env: {
          ...process.env,
          SQLITECG_HOME: home, SQLITECG_S3: '', SQLITECG_REPO_ID: '',
          AWS_PROFILE: '', AWS_REGION: 'us-east-1', AWS_ACCESS_KEY_ID: 'fixture', AWS_SECRET_ACCESS_KEY: 'fixture',
          AWS_ENDPOINT_URL_S3: 'http://127.0.0.1:' + address.port,
          AWS_EC2_METADATA_DISABLED: 'true', AWS_MAX_ATTEMPTS: '1',
          SPANNERCG_NO_DAEMON: '1',
        },
      })).stdout;

    fs.mkdirSync(root);
    fs.writeFileSync(source, 'export function hello(){return "private body";}\nexport function callHello(){return hello();}\n');
    const uri = 's3://test-bucket/team';
    const id = 'org/demo';
    await run(writer, 'setup', uri);
    const published = await run(writer, 'index', root, '--quiet', '--repo-id', id, '--publish', '--store-source');
    expect(published).toContain('bytes gzip');
    expect(log.at(-1)).toMatch(/^PUT \/test-bucket\/team\/repos\/.*\.json$/);
    const pointer = '/test-bucket/team/repos/' + Buffer.from(id).toString('base64url') + '.json';
    const readManifest = () => JSON.parse(objects.get(pointer)!.toString());
    const firstManifest = readManifest();
    expect(firstManifest.format).toBe(2);
    const firstBlob = objects.get('/test-bucket/team/objects/' + firstManifest.gzip.sha256 + '.sqlite.gz')!;
    expect(firstBlob.length).toBe(firstManifest.gzip.bytes);
    expect(firstBlob.length).toBeLessThan(firstManifest.bytes);
    const decoded = gunzipSync(firstBlob);
    expect(decoded.length).toBe(firstManifest.bytes);
    expect(decoded.includes('private body')).toBe(true);
    expect(createHash('sha256').update(decoded).digest('hex')).toBe(firstManifest.sha256);
    expect(await run(reader, 'connect', uri, '--all')).toContain('Downloaded org/demo');
    const cached = path.join(reader, 'cache', firstManifest.sha256 + '.sqlite');
    expect(fs.readFileSync(cached).equals(decoded)).toBe(true);
    expect(await run(reader, 'pull', id)).toContain('Cached org/demo');
    const downloads = () => log.filter(line => line.startsWith('GET ') && line.includes('/objects/')).length;
    expect(downloads()).toBe(1);

    // Older readers can still be served during an upgrade. The cache key
    // stays the same across transport changes for the same SQLite bytes.
    await run(writer, 'publish', root, '--store-source', '--no-compress');
    expect(readManifest()).toMatchObject({ format: 1, sha256: firstManifest.sha256 });
    expect(await run(reader, 'pull', id)).toContain('Cached org/demo');
    expect(downloads()).toBe(1);
    const legacyReader = path.join(dir, 'legacy-reader');
    expect(await run(legacyReader, 'connect', uri, '--repo', id)).toContain('Downloaded org/demo');
    expect(await run(legacyReader, 'node', 'hello', '--repo', id)).toContain('private body');

    fs.writeFileSync(source, 'export function replacement(){ return "new body"; }\nexport function newCaller(){return replacement();}\n');
    await expect(run(writer, 'publish', root, '--store-source')).rejects.toThrow(/changed since indexing/);
    await run(writer, 'sync', root, '--quiet', '--publish');
    const next = readManifest();
    const key = '/test-bucket/team/objects/' + next.gzip.sha256 + '.sqlite.gz';
    const valid = objects.get(key)!;
    expect(gunzipSync(valid).includes('new body')).toBe(false);
    // Changing a timestamp byte preserves the decoded bytes but violates
    // the identity of the transfer. Check both hashes and the inflation cap.
    const damaged = Buffer.from(valid);
    damaged[4] = damaged[4]! ^ 1;
    objects.set(key, damaged);
    await expect(run(reader, 'pull', id)).rejects.toThrow(/SHA-256/);
    objects.set(key, valid);
    const setPointer = (overrides: object) => objects.set(pointer, Buffer.from(JSON.stringify({ ...next, ...overrides })));
    setPointer({ sha256: '0'.repeat(64) });
    await expect(run(reader, 'pull', id)).rejects.toThrow(/SHA-256/);
    setPointer({ bytes: next.bytes - 1 });
    await expect(run(reader, 'pull', id)).rejects.toThrow(/Oversized/);
    setPointer({ gzip: { ...next.gzip, bytes: -1 } });
    await expect(run(reader, 'pull', id)).rejects.toThrow(/Invalid SQLiteCG manifest/);
    setPointer({});
    expect(fs.readdirSync(path.join(reader, 'cache'))).toEqual([path.basename(cached)]);
    const first = await run(reader, 'node', 'hello', '--repo', 'demo');
    expect(first).toContain('private body');
    expect(first).toContain('callHello');

    const clone = path.join(dir, 'clone');
    fs.mkdirSync(clone);
    fs.writeFileSync(path.join(clone, 'spannercg.json'), JSON.stringify({ repoId: id }));
    await withPlugin(clone, reader, async call => {
      const find = async (query: string) => {
        const result = await call('tools/call', { name: 'spannercg_search', arguments: { query } });
        expect(result.content[0].text).toContain('demo.ts');
      };
      await find('hello');
      await run(reader, 'pull', id);
      await find('replacement');
    });

    // A stateless publisher can resume from S3 without bringing the previous
    // snapshot's source opt-in forward or storing a graph in the checkout.
    const ci = path.join(dir, 'ci');
    fs.mkdirSync(ci);
    const ciSource = path.join(ci, 'ci.ts');
    fs.writeFileSync(ciSource, 'export function beforeSync(){ return "previous secret"; }\n');
    const flags = [ci, '--repo-id', 'org/ci', '--no-local-state', '--quiet'];
    await run(writer, 'index', ...flags, '--store-source');
    fs.writeFileSync(ciSource, 'export function afterSync(){ return "new secret"; }\n');
    await run(writer, 'sync', ...flags);
    expect(fs.existsSync(path.join(ci, '.spannercg'))).toBe(false);
    const synced = gunzipSync([...objects.entries()].filter(([name]) => name.endsWith('.sqlite.gz')).at(-1)![1]);
    expect(synced.includes('previous secret')).toBe(false);
    expect(synced.includes('new secret')).toBe(false);
    expect(await run(reader, 'repos', '--remote')).toContain('org/ci');
    await run(reader, 'pull', 'org/ci');
    expect(await run(reader, 'query', 'afterSync', '--repo', 'org/ci')).toContain('ci.ts');
    await run(reader, 'drop-repo', 'org/ci', '--yes');
    await new Promise<void>(resolve => server.close(() => resolve()));
    fs.renameSync(root, root + '-offline');
    await queryOfflinePlugin(dir, reader, id);
    const portal = path.join(dir, 'offline.html');
    await run(reader, 'status', '--html', portal);
    expect(fs.readFileSync(portal, 'utf8')).toContain(id);
    expect(await run(reader, 'status')).toContain('sqlitecg status --repo org/demo');
    const repos = JSON.parse(await run(reader, 'repos', '--json'));
    expect(repos.map((r: { repoId: string }) => r.repoId)).toEqual([id]);
    const node = await run(reader, 'node', 'replacement', '--repo', id);
    expect(node).toContain('replacement');
    expect(node).not.toContain('new body');
    expect(JSON.parse(await run(reader, 'query', 'hello', '--repo', id, '--json'))).toEqual([]);
    expect(JSON.parse(await run(reader, 'status', '--repo', id, '--json')).repo.scale.files).toBe(1);
    expect(await run(reader, 'query', 'replacement', '-p', clone)).toContain('demo.ts');
    const hook = spawn(process.execPath, [cli, 'prompt-hook'], {
      cwd: dir, env: { ...process.env, SQLITECG_HOME: reader, SPANNERCG_NO_PROMPT_HOOK: '0', SPANNERCG_PROMPT_HOOK: '1' },
    });
    const exited = once(hook, 'close');
    hook.stdin.end(JSON.stringify({ cwd: clone, prompt: 'How does replacement work?' }));
    let context = '';
    for await (const line of hook.stdout) context += line;
    expect((await exited)[0]).toBe(0);
    expect(context).toContain('demo.ts');
    expect(fs.existsSync(path.join(clone, '.spannercg'))).toBe(false);
    await run(reader, 'drop-repo', id, '--yes');
    expect(JSON.parse(await run(reader, 'repos', '--json'))).toEqual([]);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 60000);
