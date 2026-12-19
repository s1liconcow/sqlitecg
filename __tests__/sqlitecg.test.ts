import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const cli = join(__dirname, '../dist/bin/sqlitecg.js');

it('keeps a persistent SQLite graph even on a Spanner writer', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'sqlitecg-'));
  const run = (...args: string[]) => execFileSync(process.execPath, [cli, ...args], {
    cwd,
    encoding: 'utf8',
    stdio: 'pipe',
    env: {
      ...process.env,
      SQLITECG_HOME: join(cwd, '.spannercg-catalog'),
      SQLITECG_S3: '',
      SPANNERCG_SPANNER_BACKEND: 'omni',
      SPANNERCG_SPANNER_ENDPOINT: 'localhost:1',
      SPANNERCG_SPANNER_DATABASE: 'remote',
      SPANNERCG_REGISTRY_REPO_ID: 'sample',
    },
  });

  try {
    const source = join(cwd, 'sample.ts');
    writeFileSync(source, 'export function greetWorld() { return 42; }\nexport function caller() { return greetWorld(); }\n');
    run('index', '--quiet');
    expect(JSON.parse(run('status', '--json'))).toMatchObject({
      backend: 'node-sqlite', fileCount: 1, index: { state: 'complete' },
    });
    expect(run('callers', 'greetWorld')).toContain('caller');
    writeFileSync(source, 'export function newSymbol() { return 123; }\n');
    run('sync', '--quiet');
    expect(JSON.parse(run('query', 'newSymbol', '--json'))[0].node.name).toBe('newSymbol');
    expect(JSON.parse(run('query', 'greetWorld', '--json'))).toEqual([]);
    expect(() => run('index', '--no-local-state')).toThrow(/s3:\/\/bucket/);
    const [repo] = JSON.parse(run('repos', '--json'));
    const detail = JSON.parse(run('status', '--repo', repo.repoId, '--json')).repo;
    expect(detail.jobs.map((job: { state: string }) => job.state)).toEqual(['DONE', 'DONE']);
    expect(detail.jobs[0].timeline.map((event: { toState: string }) => event.toState)).toEqual(['SYNC', 'DONE']);
    expect(JSON.parse(run('query', 'newSymbol', '--repo', repo.repoId, '--json'))[0].node.name).toBe('newSymbol');
    expect(() => run('query', 'newSymbol', '--repo', 'remote')).toThrow(/No repo "remote" on instance SQLite/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 30000);

it('configures all harnesses to launch the local SQLiteCG CLI', () => {
  for (const target of ['claude', 'codex', 'cursor', 'opencode', 'hermes', 'gemini', 'antigravity', 'kiro']) {
    const config = execFileSync(process.execPath, [cli, 'install', '--print-config', target], {
      encoding: 'utf8', stdio: 'pipe',
    });
    expect(config, target).toContain('sqlitecg.js');
    expect(config, target).toContain('--mcp');
    expect(config, target).not.toContain('@google-cloud/spannercg');
  }
}, 30000);
