# Valkey incremental S3 benchmark

A reader with the previous Valkey graph downloaded **1,098,749 bytes
(1.05 MiB)** after a single C file changed. This saved **93.26%** compared
with downloading the full updated graph. Including source saved **94.46%**.

The test used SQLiteCG 0.1.21 and [Valkey at 6a3f40e843f4](https://github.com/valkey-io/valkey/tree/6a3f40e843f4374a7d165c2a8dd1fb75590f04d1).
It added one forwarding function to `src/t_string.c` and routed
`getCommand` through it. The edit grew the file by 70 bytes, added a
symbol and altered a call path. The checkout had no other changes.

## S3 object bytes

| Operation | Graph only | Graph with source |
| --- | ---: | ---: |
| Publisher reads previous manifest | 352 | 351 |
| Publisher uploads patch | 1,098,088 | 1,111,951 |
| Publisher uploads new manifest | 661 | 660 |
| **Publisher total, both directions** | **1,099,101** | **1,112,962** |
| **Reader with previous version, patch + manifest** | **1,098,749** | **1,112,611** |
| Same reader pulls again, manifest only | 661 | 660 |
| New reader, base + patch + manifest | 17,389,731 | 21,184,366 |
| Full updated snapshot + manifest, forced for comparison | 16,298,854 | 20,077,692 |

The publisher had a persistent local copy of its previous snapshot. Its
only download was the manifest. A stateless CI writer would also have to
fetch the base and any preceding patches. A new reader paid an extra
1.09 MB for the graph in this run because the current manifest named a
base and a patch. A full publication resets the chain.

## Timing on a local S3 emulator

| Operation | Graph only | Graph with source |
| --- | ---: | ---: |
| Refresh existing cache | 0.837 s | 0.858 s |
| Repeat pull | 0.501 s | 0.513 s |
| First pull of base and patch | 1.419 s | 1.396 s |
| First pull of a full updated snapshot | 0.924 s | 0.903 s |

Each cell is one CLI invocation, including startup, disk work and validation.
The graph-only `sync --publish` took 3.127 s. The source-enabled run
published the same updated graph after that sync. The measurements used
Node 24.22.3 and Moto 5.2.7 over loopback. Actual S3 timing depends on
network throughput, latency and region. Patch size depends on the edit and
the SQLite file layout.

## Method and reproduction

The [script](incremental.py) creates a temporary clone, starts an isolated
S3 emulator and counts successful S3 object GET and PUT body bytes, including
multipart data and manifests. It excludes HTTP headers, framing, multipart
control XML and TLS. The benchmark forces a full publication of the same
updated database for comparison. It checks matching SHA-256 digests for
all three download paths, runs SQLite `quick_check`, queries full-text
search and checks the new call edge. It also checks the source body when
enabled and the absence of the source table otherwise.

Run from the SQLiteCG repository root with Node 24 and Python 3.11 or later.
The Valkey clone must contain the revision linked above.

```sh
npm ci
npm run build
python3 -m venv /tmp/sqlitecg-bench-env
/tmp/sqlitecg-bench-env/bin/python -m pip install 'moto[server]==5.2.7'
/tmp/sqlitecg-bench-env/bin/python docs/benchmarks/valkey/incremental.py /path/to/valkey > /tmp/incremental.json
```

[Raw measurements and exact edit](incremental-0.1.21.json) ·
[Earlier indexing and query benchmark](Valkey-report-0.1.20.html) ·
[Full gzip transfers in 0.1.20](compressed-transfers.json)
