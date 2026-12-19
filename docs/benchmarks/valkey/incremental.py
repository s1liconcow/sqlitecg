"""Measure one real source edit with the built SQLiteCG CLI and loopback S3.

Run with Python 3.11+, moto[server] 5.2.7 and a local clone of valkey-io/valkey.
The original clone and any existing graphs are left untouched.
"""
import base64
import hashlib
import json
import logging
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time

import boto3
import moto
from moto.server import create_backend_app
from werkzeug.serving import make_server

REVISION = '6a3f40e843f4374a7d165c2a8dd1fb75590f04d1'
REPO = 'valkey-io/valkey'
BUCKET = 'sqlitecg-benchmark'
CLI = Path(__file__).resolve().parents[3] / 'dist/bin/sqlitecg.js'
PATH = 'src/t_string.c'
OLD = 'void getCommand(client *c) {\n    getGenericCommand(c);\n}'
NEW = '''static void sqlitecgBenchGet(client *c) {
    getGenericCommand(c);
}

void getCommand(client *c) {
    sqlitecgBenchGet(c);
}'''


def benchmark(work, original):
    checkout = work / 'valkey'
    subprocess.run(['git', 'clone', '-q', '--no-hardlinks', '--no-checkout', original, checkout], check=True)
    subprocess.run(['git', 'checkout', '-q', '--detach', REVISION], cwd=checkout, check=True)
    events = []
    s3 = create_backend_app('s3')

    def record(environ, start):
        method = environ['REQUEST_METHOD']
        key = environ['PATH_INFO'].split('/')[-1]
        if '/repos/' in environ['PATH_INFO']:
            name = 'manifest'
        else:
            name = 'delta' if key.endswith('.delta.gz') else 'snapshot'
        request = int(environ.get('HTTP_X_AMZ_DECODED_CONTENT_LENGTH') or environ.get('CONTENT_LENGTH') or 0)

        def headers(status, values, *args):
            if status.startswith('2') and method in ('GET', 'PUT') and key:
                size = request if method == 'PUT' else int(dict(values)['Content-Length'])
                events.append((method, name, size))
            return start(status, values, *args)

        return s3(environ, headers)

    logging.getLogger('werkzeug').setLevel(logging.ERROR)
    server = make_server('127.0.0.1', 0, record, threaded=True)
    endpoint = f'http://127.0.0.1:{server.server_port}'
    threading.Thread(target=server.serve_forever, daemon=True).start()
    client = boto3.client('s3', endpoint_url=endpoint, region_name='us-east-1',
                          aws_access_key_id='test', aws_secret_access_key='test')
    client.create_bucket(Bucket=BUCKET)
    env = {k: v for k, v in os.environ.items() if not k.startswith(('AWS_', 'SPANNERCG_', 'SQLITECG_'))}
    env.update(AWS_REGION='us-east-1', AWS_ACCESS_KEY_ID='test', AWS_SECRET_ACCESS_KEY='test',
               AWS_ENDPOINT_URL_S3=endpoint, AWS_EC2_METADATA_DISABLED='true', AWS_MAX_ATTEMPTS='1',
               SPANNERCG_NO_DAEMON='1', SPANNERCG_NO_UPDATE_CHECK='1', NO_COLOR='1')
    node = subprocess.check_output(['node', '--version'], text=True).strip()
    version = subprocess.check_output(['node', CLI, 'version'], env=env, text=True).strip()
    output = dict(repo=REPO, revision=REVISION, file=PATH, before=OLD, after=NEW,
                  sqlitecg=version, node=node, moto=moto.__version__,
                  units='S3 object body bytes, excluding HTTP headers, framing, multipart control XML and TLS')
    cases = [('graph', []), ('source', ['--store-source'])]

    def run(home, prefix, *args):
        events.clear()
        t = time.monotonic()
        result = subprocess.run(['node', CLI, *args], cwd=checkout if home == 'writer' else work,
                                env=dict(env, SQLITECG_HOME=str(work / home), SQLITECG_S3=f's3://{BUCKET}/{prefix}'),
                                stdout=subprocess.PIPE, text=True, check=True)
        print(result.stdout.strip(), file=sys.stderr, flush=True)
        totals = {}
        for method, kind, size in events:
            key = method.lower() + '_' + kind
            totals[key] = totals.get(key, 0) + size
        return dict(objects=totals, total=sum(totals.values()), seconds=round(time.monotonic() - t, 3))

    def manifest(prefix):
        key = base64.urlsafe_b64encode(REPO.encode()).decode().rstrip('=')
        body = client.get_object(Bucket=BUCKET, Key=f'{prefix}/repos/{key}.json')['Body'].read()
        return json.loads(body), len(body)

    def verify(home, m, source):
        cache = work / home / 'cache' / (m['sha256'] + '.sqlite')
        with cache.open('rb') as data:
            assert hashlib.file_digest(data, 'sha256').hexdigest() == m['sha256']
        db = sqlite3.connect(cache.as_uri() + '?mode=ro', uri=True)
        assert db.execute('PRAGMA quick_check').fetchone()[0] == 'ok'
        assert db.execute("""SELECT b.name FROM edges e JOIN nodes a ON a.id=e.source
            JOIN nodes b ON b.id=e.target WHERE a.name='getCommand' AND e.kind='calls'""").fetchall() == [('sqlitecgBenchGet',)]
        assert db.execute("SELECT 1 FROM nodes_fts WHERE nodes_fts MATCH 'sqlitecgBenchGet'").fetchone()
        if source:
            assert NEW in db.execute('SELECT body FROM sqlitecg_source WHERE path=?', (PATH,)).fetchone()[0]
        else:
            assert not db.execute("SELECT 1 FROM sqlite_master WHERE name='sqlitecg_source'").fetchone()
        db.close()

    try:
        output['index'] = run('writer', 'graph', 'index', '--quiet', '--repo-id', REPO)
        for name, flags in cases:
            case = output[name] = {}
            case['initial_publish'] = run('writer', name, 'publish', *flags)
            case['initial_pull'] = run(name, name, 'pull', REPO)
            m, size = manifest(name)
            assert m['format'] == 2
            assert case['initial_pull']['objects'] == {'get_snapshot': m['gzip']['bytes'], 'get_manifest': size}
            assert case['initial_publish']['objects']['put_snapshot'] == m['gzip']['bytes']
        target = checkout / PATH
        data = target.read_bytes()
        assert data.count(OLD.encode()) == 1
        target.write_bytes(data.replace(OLD.encode(), NEW.encode()))
        assert subprocess.check_output(['git', 'diff', '--name-only'], cwd=checkout, text=True).strip() == PATH
        for name, flags in cases:
            case = output[name]
            # Sync the checkout once. Both publications use that same updated graph.
            cmd = ['sync', '--publish', '--quiet'] if name == 'graph' else ['publish']
            case['update'] = run('writer', name, *cmd, *flags)
            m, size = manifest(name)
            assert m['format'] == 3 and len(m['deltas']) == 1
            patch = m['deltas'][0]['gzip']['bytes']
            assert case['update']['objects'] == dict(get_manifest=case['initial_pull']['objects']['get_manifest'],
                                                     put_manifest=size, put_delta=patch)
            case['warm_pull'] = run(name, name, 'pull', REPO)
            assert case['warm_pull']['objects'] == dict(get_manifest=size, get_delta=patch)
            verify(name, m, flags)
            case['repeat_pull'] = run(name, name, 'pull', REPO)
            assert case['repeat_pull']['objects'] == dict(get_manifest=size)
            case['cold_pull'] = run(name + '-cold', name, 'pull', REPO)
            assert case['cold_pull']['objects'] == dict(get_manifest=size, get_delta=patch, get_snapshot=m['base']['gzip']['bytes'])
            verify(name + '-cold', m, flags)
            case['full_publish'] = run('writer', name, 'publish', '--full-snapshot', *flags)
            full, full_size = manifest(name)
            assert full['format'] == 2 and full['sha256'] == m['sha256']
            case['target_sha256'] = full['sha256']
            case['full_pull'] = run(name + '-full', name, 'pull', REPO)
            assert case['full_pull']['objects'] == dict(get_snapshot=full['gzip']['bytes'], get_manifest=full_size)
            verify(name + '-full', full, flags)
            case['warm_saving_percent'] = round(100 * (1 - case['warm_pull']['total'] / case['full_pull']['total']), 2)
        return output
    finally:
        server.shutdown()
        server.server_close()


if __name__ == '__main__':
    # Isolate the local emulator from any real cloud profiles.
    for name in list(os.environ):
        if name.startswith('AWS_'):
            del os.environ[name]
    with tempfile.TemporaryDirectory(prefix='valkey-delta-') as temp:
        print(json.dumps(benchmark(Path(temp), Path(sys.argv[1]).resolve()), indent=2))
