# SQLiteCG

[SQLiteCG](https://github.com/s1liconcow/sqlitecg) is a fork of
[SpannerCG](https://github.com/cloudspannerecosystem/spannercg). It indexes a
codebase into SQLite and serves queries locally through the CLI, a localhost
dashboard, or an MCP server. A team can build each graph once, publish it to
a private S3 bucket, and let engineers download it for offline use.

In the [Valkey benchmark](docs/benchmarks/valkey), a one-file change took
**1.05 MiB** to refresh an existing graph cache in 0.1.21. A full download
of the same updated graph took 15.54 MiB. Both figures include the manifest.

## Install from this checkout

Use Node 24. Node provides SQLite, full-text search and WAL support.

```sh
npm ci
npm run build
npm install --global .
sqlitecg version
```

You can also use `./dist/bin/sqlitecg.js` directly. To distribute the CLI
without a registry, run `npm pack` after the build and install the generated
tarball with `npm install --global /path/to/archive.tgz` on each machine.
Use the same build for publishers and readers.

## Pull this repository's public index

From this checkout, use the installed `sqlitecg` command to download the
graph and check its status.

```console
$ sqlitecg pull
Downloaded s1liconcow/sqlitecg (9801715 bytes gzip (base + 1 delta), 48205824 bytes SQLite)
$ sqlitecg status

SQLiteCG Status — s1liconcow/sqlitecg

Status:            healthy
Built:             33m ago   (commit e5d08b94)
Indexed with:      v25

Location:
  Storage: SQLite
  Graph database:   s1liconcow/sqlitecg

Scale:
  Files:   576
  Nodes:   11,464
  Edges:   48,027   (4.2 per node)
  Languages:
    typescript   468 files
    rust         26 files
    c            21 files
    terraform    11 files
    javascript   9 files
    scala        9 files
    dart         7 files
    yaml         5 files
    … and 13 more

Answer quality:
  Compiler-verified relationships:  0%
  SCIP coverage:                    0% (0 files)
  References resolved:              100%

Recent runs:
  pull   DONE           e5d08b94 in 0s
  index  DONE           63cf6ee1 in 3s
```

Query the downloaded graph for a symbol in this repository.

```sh
sqlitecg query deltaBudget --repo s1liconcow/sqlitecg
```

`pull` without arguments reads the repository ID and public R2 URL from
[spannercg.json](spannercg.json). From another directory, pass both explicitly.

```sh
sqlitecg pull s1liconcow/sqlitecg \
  --url https://pub-c0e3985c6e8c4bb5ba1ef8172f99e95c.r2.dev/indexes
```

To pull from the GitHub mirror, use its URL.

```sh
sqlitecg pull s1liconcow/sqlitecg --url https://raw.githubusercontent.com/s1liconcow/sqlitecg/main/.sqlitecg
```

Public pulls use anonymous HTTPS. They check sizes, SHA-256 hashes and
SQLite integrity before updating the local catalog. Subsequent pulls fetch
only missing patches. Use a trusted publisher, since the manifest supplies
the hashes. Run `npm run index:load` to load the committed copy offline.
If you also maintain a writable local index, give it a different repository ID.

### Refresh the mirror and publish to Cloudflare R2

The [refresh workflow](.github/workflows/refresh-index.yml) runs on pushes to
`main` and on manual dispatch. It archives tracked files at HEAD, excludes
`.sqlitecg/`, syncs from the previous graph and tests a query before publishing.
The Git mirror stores a gzip base and bounded deltas as ordinary Git objects.
Old bases remain in Git history. Use a shallow clone to skip that history.
To reproduce the build locally, run `npm run build && npm run index:refresh`.

Trigger an on-demand refresh from the GitHub CLI.

```sh
gh workflow run refresh-index.yml --repo s1liconcow/sqlitecg --ref main
```

CI publishes to `s3://s1liconcow-sqlitecg/indexes`. It uploads the compressed
objects, restores the graph over anonymous HTTPS, then uploads and verifies
the manifest. `spannercg.json` points readers at the verified public URL.
The publish step reads `CLOUDFLARE_ACCOUNT_ID` from Actions variables and
receives the S3 credentials from `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`.
The `R2_PUBLIC_URL` Actions variable supplies the URL on first publication.

To rotate the credentials, create an R2 Object Read & Write token scoped to
`s1liconcow-sqlitecg`, then enter its S3 credentials at the prompts.

```sh
gh secret set R2_ACCESS_KEY_ID --repo s1liconcow/sqlitecg
gh secret set R2_SECRET_ACCESS_KEY --repo s1liconcow/sqlitecg
```

To publish locally, set `CLOUDFLARE_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, and
`R2_SECRET_ACCESS_KEY` in your environment and run `npm run index:r2`.

Managed `r2.dev` URLs are rate-limited. Everything in this bucket is public,
including old objects. Use it only for this public graph.
The snapshots omit the source table but include paths, symbols and comments.

## Work in a checkout

```sh
cd /path/to/project
sqlitecg census
sqlitecg index --repo-id team/project
sqlitecg status
sqlitecg query parseToken
sqlitecg explore "How does parseToken handle a malformed token?"
sqlitecg node parseToken
sqlitecg callers parseToken
sqlitecg callees parseToken
sqlitecg impact parseToken --depth 3
sqlitecg affected src/parser.ts
sqlitecg files
sqlitecg sync
```

`index` builds or replaces `.spannercg/spannercg.db`. Use `sync` after edits for
incremental updates. The fork retains upstream language support, project
settings and exclusions in `spannercg.json`. Pass one or more compiler-produced
artifacts to `index` or `sync` for verified references, for example
`sqlitecg index --scip scip-java.scip --scip scip-python.scip`.
See the [SCIP build recipes](docs/examples/scip-build-recipes).

The local catalog tracks builds, sync attempts and downloaded graphs. Set
`--repo-id` to a stable name for publication. SQLiteCG otherwise uses
`SQLITECG_REPO_ID`, a previous registration, the project's `repoId`, the Git
origin slug, or the directory name, in that order. Give separate local
checkouts distinct IDs. An unindexed clone can use a downloaded snapshot
automatically when its Git identity matches, or when its `spannercg.json`
contains the same ID, for example `{"repoId":"team/project"}`.

## Publish to S3

Use an existing, private bucket in the configured AWS region. S3 is optional.
The AWS SDK uses its normal credential chain, including profiles and IAM roles.
`setup` records the S3 location on the machine. It does not provision resources
or save credentials. You can also pass `--s3 s3://bucket/prefix` to an individual
operation or set `SQLITECG_S3`. For a compatible service, set
`AWS_ENDPOINT_URL_S3` to its endpoint URL.

**Upgrade readers first.** SQLiteCG 0.1.21 writes incremental updates by
default and reads all three formats. For 0.1.20 readers, add
`--full-snapshot` to each publication to keep serving full gzip files.
For earlier readers use `--no-compress` to serve raw SQLite. Both options
work with `publish`, `index --publish`, `sync --publish` and stateless jobs.

```sh
export AWS_REGION=us-east-1
sqlitecg setup s3://my-private-bucket/code-indexes
sqlitecg publish --repo-id team/project
# On later changes, update and publish together
sqlitecg sync --publish
```

The first publication uploads a complete gzip snapshot. The publisher keeps
one private copy of the last SQLite file per S3 destination and repository in
`SQLITECG_HOME/published`. Later publications compare a fresh snapshot with
that verified copy. If the SQLite bytes match, the publisher can skip the
object upload. Otherwise it uploads a compressed binary patch and updates the
manifest conditionally. Keep this directory between builds to minimize traffic.

The publisher starts a new full snapshot when the previous copy is missing
or differs from the S3 version, source or SCIP coverage switches on or off,
the graph shrinks by more than half, or a patch would take the chain past
eight patches or half the compressed base size. To compact earlier or
repair a missing object, use `sqlitecg publish --full-snapshot`. Allow
temporary disk space for the old and new SQLite files and compressed output.

**Full source is opt-in on each publication.** Use `sqlitecg publish --store-source`
or `sqlitecg sync --publish --store-source` to enable source snippets and the
file viewer without a checkout. SQLiteCG verifies indexed file hashes before
including source. It omits raw YAML and properties files, which can contain
secrets. Check exclusions and review the source you share. A patch chain
can contain previous versions of files, including deleted content. If
you need a new base, publish a full snapshot and manage older objects and
local copies separately. Graph-only snapshots still contain sensitive
metadata such as paths, identifiers, signatures and documentation.
Treat all snapshots as private code.

For a fresh CI checkout, set `SQLITECG_S3` and run one of these commands.
The first builds a graph in disposable storage. Each subsequent stateless
sync downloads the full base and any patches, updates a disposable copy,
and can upload just the next patch. Budget for that download on every
stateless run. Use a persistent writer to avoid it.

```sh
export SQLITECG_S3=s3://my-private-bucket/code-indexes
sqlitecg index --no-local-state --repo-id team/project
# In a later job
sqlitecg sync --no-local-state --repo-id team/project
```

Supply fresh `--scip` inputs when updating compiler coverage. Replacing a
SCIP graph with a heuristic-only graph requires `--no-scip-guard`. Stateless
sync rejects a conflicting publication. Retry from the latest snapshot.

## Cache indexes and work offline

On an engineer's machine, configure the AWS region and a read-only identity.
Download one graph or use `--all` for a whole prefix.

```sh
export AWS_REGION=us-east-1
sqlitecg connect s3://my-private-bucket/code-indexes --repo team/project
sqlitecg repos --remote
sqlitecg pull --all
```

After download, these commands work without network access, AWS credentials
or a clone of the repository.

```sh
sqlitecg repos
sqlitecg query parseToken --repo team/project
sqlitecg explore "token validation" --repo team/project
sqlitecg status --repo team/project --json
sqlitecg status --html graph-report.html
sqlitecg status --dashboard --port 7317
```

Use `--repo` with any code query. A unique name suffix is accepted.
The dashboard at [localhost:7317](http://localhost:7317) includes catalog
status, search, symbol relationships, and file viewing when source is available.
Run `sqlitecg pull team/project` when online to refresh. Queries never poll S3.
A pull downloads only the manifest when the matching file verifies locally.
Otherwise, it starts from the newest verified local version in the chain and
fetches only the missing patches. Without a matching copy, it downloads the
complete base plus all current patches. Readers reconstruct each version in
temporary files, check its size and SHA-256, and switch the catalog only after
the final SQLite integrity check. Queries always use ordinary local SQLite.

If an S3 object is damaged or missing, the pull fails and the previous
working graph stays selected. Have the publisher run
`sqlitecg publish --full-snapshot` (include `--store-source` if needed),
then pull again.

- `SQLITECG_HOME` overrides the private directory holding `catalog.db`, cached
  snapshots and daemon state. The usual Linux default is
  `~/.local/share/sqlitecg`. Set this variable explicitly for a persistent
  cache in a container with a read-only home.
- `sqlitecg drop-repo team/project --yes` removes a local registration.
  `sqlitecg uninit` deletes the current checkout's index.
  `sqlitecg drop-repo team/project --remote --yes` removes only the S3 manifest.
  Cached copies and old S3 objects remain until separately cleaned up.
- Under the prefix, `repos/<base64url-id>.json` points to
  a raw `objects/<sqlite-sha256>.sqlite` (format 1), a compressed
  `objects/<gzip-sha256>.sqlite.gz` (format 2), or a compressed base and
  ordered `objects/<gzip-sha256>.delta.gz` patches (format 3). Keep every
  referenced object, including older bases. An age-only lifecycle rule can
  break current downloads. Allow for readers using the previous manifest
  when cleaning up orphaned objects. Digests detect corruption. Limit
  manifest writes to trusted publishers.
- Readers need `s3:GetObject` for the two paths. Discovery and `--all` also need
  `s3:ListBucket` for the manifest prefix. Publishers need read access,
  `s3:ListBucket` to distinguish missing manifests, `s3:PutObject` and
  `s3:AbortMultipartUpload`. Reserve `s3:DeleteObject` on manifests for administrators.
  Use separate buckets or prefixes for groups with different access rights.

## Harnesses and MCP

Use the [native plugin](plugin/README.md) or the CLI installer. The plugin
launches `sqlitecg serve --mcp` on PATH. The installer writes absolute paths
and supports `claude`, `codex`, `cursor`, `opencode`, `hermes`, `gemini`,
`antigravity` and `kiro`.

```sh
sqlitecg install --print-config codex
sqlitecg install --target codex,claude --location global
```

Restart the harness with access to the same local catalog. It needs no AWS
credentials. The MCP server retains the `spannercg` key and tool names for
compatibility. Use `spannercg_list_repos` and pass a `repo` ID to any of
`spannercg_explore`, `spannercg_search`, `spannercg_node`, `spannercg_callers`,
`spannercg_callees`, `spannercg_impact`, `spannercg_files` or `spannercg_status`.
You can also pass `projectPath`. MCP watches a locally indexed default checkout
for edits unless started with `--no-watch`. Downloaded graphs are read-only.

Keep one MCP connection open for repeated tool calls. The harness plugins
already do this. Clients launched in a recognized checkout can share the
background server, which normally exits five minutes after the last client
disconnects. Outside a checkout, a stdio session keeps its server alive
until the client disconnects. Run `sqlitecg daemon` to manage background
servers. Use `sqlitecg uninstall`
to remove generated harness configuration before uninstalling the CLI.

## Development

```sh
npm run build
npm run sync:plugin-version -- --check
npm test -- __tests__/sqlitecg.test.ts __tests__/sqlitecg-distribution.test.ts
npm test
```

The distribution test uses the AWS SDK against a loopback fixture, then shuts
it down and exercises offline queries and the plugin. No AWS account is needed.

SQLiteCG is licensed under the [MIT License](LICENSE). It derives from
SpannerCG and [CodeGraph](https://github.com/colbymchenry/codegraph).

<details>
<summary>Original SpannerCG guide for the separate legacy backend</summary>

The following upstream instructions describe Google's Spanner service and CLI.
This fork retains the legacy `spannercg` entry point for compatibility. It
requires the optional `@google-cloud/spanner` peer dependency, included in
development installs. Use `sqlitecg` for the SQLite and S3 workflow above.

# SpannerCG

**One shared code graph for your whole team, served from Google Cloud Spanner.** The platform team indexes each repo once and publishes its graph to a shared Spanner instance. Every engineer's AI agent then reads that same graph: no local indexing, no per-repo setup. Ask how something works and get the exact source, the call paths, and the blast radius in one call, for repos you cloned and repos you never did. Local deployment on a single machine is also supported via [Spanner Omni](#run-locally-with-spanner-omni-instead-of-cloud-spanner).

<img src="https://raw.githubusercontent.com/cloudspannerecosystem/spannercg/main/assets/dashboard-repo-details.png" alt="SpannerCG dashboard showing every repo on the shared instance, with one repo's details expanded" width="900" />

## Table of contents

- [The two roles](#the-two-roles)
- [Get started](#get-started)
  - [Install as an agent plugin (recommended for engineers)](#install-as-an-agent-plugin-recommended-for-engineers)
  - [Install the CLI (platform team and other coding agents)](#install-the-cli-platform-team-and-other-coding-agents)
  - [Connect as an individual engineer](#connect-as-an-individual-engineer)
  - [Onboard repos as the platform team](#onboard-repos-as-the-platform-team)
  - [Configure your agents](#configure-your-agents)
  - [Run locally with Spanner Omni instead of Cloud Spanner](#run-locally-with-spanner-omni-instead-of-cloud-spanner)
- [Documentation](#documentation)
- [Language support](#language-support)
- [License](#license)

## The two roles

SpannerCG serves one shared code graph to a whole team. Which commands you run depends on which side of that graph you're on:

| | Platform team: runs the graph | Individual engineer: uses the graph |
|---|---|---|
| **Goal** | Onboard repos and keep their graphs fresh on the shared instance. | Get accurate answers in your agent about any onboarded repo. |
| **One-time setup** | `spannercg setup` provisions or verifies the instance. | Install the SpannerCG plugin (or run `spannercg connect`) to connect to your team's instance. |
| **Per repo** | `census`, then `index` to publish; `sync` to keep fresh. | Nothing. Open the repo; your agent attaches automatically. |
| **Indexing** | Yes, with a SCIP artifact for compiler-verified references. | Never. Reads the published graph. |
| **What's committed** | A small `spannercg.json`: the repo ID and exclude patterns, never cloud coordinates. | Nothing. You clone what the platform team set up. |
| **Main commands** | `setup`, `census`, `index`, `sync`, `repos`, `status --dashboard`, `drop-repo` | `connect`, then `repos` to browse. Your agent does the rest. |

## Get started

Every step is one command plus what you should see. SpannerCG runs on Node.js 22.16 or later.

### Install as an agent plugin (recommended for engineers)

If your platform team already runs a shared SpannerCG instance, install SpannerCG directly as a plugin in **Antigravity**, **Claude Code**, or **Codex**:

- **Antigravity:**

  ```bash
  agy plugin install https://github.com/cloudspannerecosystem/spannercg/plugin
  ```

- **Claude Code:**

  ```bash
  claude plugin marketplace add cloudspannerecosystem/spannercg
  claude plugin install spannercg@spannercg
  ```

- **Codex:**

  ```bash
  codex plugin marketplace add cloudspannerecosystem/spannercg
  codex plugin add spannercg@spannercg
  ```

After installing, open your agent and ask it to **"Set up SpannerCG"** (or invoke `/spannercg-setup` in Antigravity or `/spannercg:spannercg-setup` in Claude Code) to verify Google Cloud credentials and connect to your team's Spanner instance. You can also run `npx -y @google-cloud/spannercg connect` once in your terminal (recommended in sandboxed environments like Codex). SpannerCG hot-reloads `~/.config/spannercg/config.json` automatically — no restart required.

For Claude Code tool permissions and team-wide automatic repo setup, see [Use SpannerCG with your AI agent](using-spannercg.md#install-as-an-agent-plugin-recommended).

**Using other coding agents, or onboarding repos as the platform team?** Use the CLI installation below instead.

### Install the CLI (platform team and other coding agents)

Platform teams onboarding repositories (`setup`, `census`, `index`, `sync`) — as well as engineers using other coding agents — should install the CLI globally:

1. Check your Node.js version:

   ```bash
   node --version
   ```

   If the version is below 22.16, install Node.js LTS:

   ```bash
   nvm install --lts && nvm use --lts
   ```

   With Homebrew, run `brew install node` (or `brew upgrade node`) instead.

2. Install the CLI:

   ```bash
   npm i -g @google-cloud/spannercg
   ```

3. Confirm that it resolves:

   ```bash
   spannercg --version
   ```

### Connect as an individual engineer

Your platform team has onboarded the repos. Your whole setup is one command.

1. Sign in to Google Cloud, then connect this machine. Get the project, instance, and registry database names from your platform team, who also grants you the `roles/spanner.databaseReader` role on the instance:

   ```bash
   gcloud auth application-default login
   spannercg connect
   ```

   The output is similar to the following. Your answers follow the `│` marks:

   ```
   ┌  Connect this machine to your team's remote codebase knowledge
   │
   ◆  Google Cloud project id
   │  acme-prod
   │
   ◆  Spanner instance id
   │  spanner-code-knowledge
   │
   ◆  Registry database name
   │  spannercg-reg
   │
   ◇  Checking Google Cloud credentials…
   ◇  Checking access to the remote codebase knowledge…
   │
   ●  Connected — 12 repositories are served from this instance.
   ●  Saved to ~/.config/spannercg/config.json. Repos that commit a "repoId" now attach automatically.
   │
   ◆  Add the spannercg server to your coding agents now?
   │  Yes
   │
   └  Done — open any onboarded repo in your agent and just ask.
   ```

2. Open an onboarded repo in your coding agent's workspace (Claude Code, Cursor, and others), and ask:

   > "How does a payment request reach the database?"

   The answer quotes the relevant source, the call paths between the symbols, and what depends on them. In a repo that isn't onboarded, the agent falls back to its built-in tools.

3. Ask about repos you haven't cloned. List what the instance serves:

   ```bash
   spannercg repos
   ```

   The output is similar to the following:

   ```
   Repos on instance spanner-code-knowledge:

     acme/payments-service · 6787b7c5 · java, python
     acme/checkout-web · 9f8e7d6c · typescript
     acme/inventory · 55aa01b2 · go
   ```

   Name any of them in your question:

   > "In `acme/inventory`, how does a stock reservation get released when an order is cancelled?"

   You get the same kind of answer, for a repo you never checked out. If your agent uses its generic tools instead, say "use spannercg" once.

**Note:** That's the whole engineer setup. For agent configuration details, questions across repos, code search in the dashboard, and troubleshooting, see the detailed guide: [Use SpannerCG with your AI agent](using-spannercg.md).

### Onboard repos as the platform team

1. Provision the shared instance once. SpannerCG runs on a Spanner Enterprise edition instance that autoscales between 1 and 3 nodes (to provision the instance, catalog database, IAM, keyless CI, and an optional scheduled sync job with Terraform instead, see [Deploy SpannerCG with Terraform](terraform/README.md)):

   ```bash
   gcloud auth application-default login
   spannercg setup
   ```

   The output is similar to the following. Your answers follow the `│` marks:

   ```
   ┌  spannercg setup
   │
   ◆  What do you want to do?
   │  Provision or manage the shared instance
   │
   ◇  Checking gcloud credentials…
   ●  Signed in as you@acme.com
   │
   ◆  GCP project
   │  acme-prod
   │
   ◆  Spanner instance
   │  Create "spanner-code-knowledge"   (Enterprise · autoscales 1–3 nodes · recommended)
   │
   ◆  Region config
   │  regional-us-central1
   │
   ◆  Create "spanner-code-knowledge" in acme-prod (regional-us-central1)?
   │  Yes
   │
   ◇  Creating "spanner-code-knowledge"…
   ●  Created "spanner-code-knowledge" ✓
   │
   ◆  Configuration complete — Saved to ~/.config/spannercg/config.json
   │
   └  Ready. Onboard a repo:  cd <repo> && spannercg census  then  spannercg index --scip <artifact>
   ```

2. Scope the corpus before you index. `census` classifies the repo's files and excludes the test fixtures that would degrade answer accuracy:

   ```bash
   cd your-project
   spannercg census
   ```

   The output is similar to the following:

   ```
   Backend: instance spanner-code-knowledge   (machine config from setup)
   Census — ~/code/payments-service
     1,482 indexable files · 1,210 code · 214 fixtures · 58 generated

     language        files            SCIP
     java              861  ████████░░░░  → scip-java
     python            621  █████░░░░░░░  → scip-python

   Recommended excludes (written to spannercg.json)
     **/__fixtures__/           −214   test fixtures — snippet/data files that poison name resolution

   To be indexed — 1,268 files across these directories (top 3)
     src                                    1,102
     scripts                                  108
     tools                                     58

   ✓ Added 1 exclude pattern to spannercg.json
   ```

3. Build the graph and publish it. Use [SCIP](https://github.com/sourcegraph/scip) indexes from your CI build; they make symbol references compiler-exact. Pass one `--scip` per compiler toolchain:

   ```bash
   spannercg index --scip ci-artifacts/scip-java.scip --scip ci-artifacts/scip-python.scip
   ```

   The output is similar to the following:

   ```
   ℹ Backend: instance spanner-code-knowledge · project acme-prod   (machine config from setup)
   ◆  Publish this repo's codebase knowledge as "acme/payments-service" (database cg-acme-payments-service)?
   │  Yes
   │
   ●  Bound — repoId written to spannercg.json (commit it; corpus settings kept, no cloud coordinates stored)
   ℹ Corpus: excludes from spannercg.json (**/__fixtures__/)
   ┌  Building codebase knowledge
   │
   ◆  Indexed 1,268 files
   │
   ●  18,450 symbols, 61,204 relationships in 24s
   │
   ◆  Remote codebase knowledge: updated 1,268 files (0 unchanged) in 41s
   │
   ◆  Symbol catalog: recorded 1,268 files (0 unchanged) in 6s
   │
   └  Done
   ```

   **Note:** `spannercg index` also works without `--scip`; symbol references then resolve by best-effort name matching until you add an artifact. To produce the artifacts, see [SCIP build recipes](docs/examples/scip-build-recipes/README.md).

4. Commit the repo ID that `index` wrote. The committed ID is how engineers get access: when they ask questions in a clone, their coding agent reads it to find the repo's knowledge on the shared instance. The file carries only the repo's name and your corpus settings, never a project, instance, or database name:

   ```bash
   git add spannercg.json && git commit -m "spannercg: onboard to shared graph"
   ```

   Repeat `census` and `index` for each repo. They all share the one instance, and engineers reach any of them by name.

5. Keep it fresh. After changes merge, sync transfers only the changed files:

   ```bash
   spannercg sync
   ```

   The output is similar to the following:

   ```
   ┌  Syncing codebase knowledge
   │
   ◆  Synced 3 changed files
   │
   ●  3 modified — 41 symbols updated in 1.2s
   │
   └  Done
   ```

6. See the instance. List what's indexed:

   ```bash
   spannercg repos
   ```

   The output is similar to the following:

   ```
   Repos on instance spanner-code-knowledge:

     acme/payments-service · 6787b7c5 · java, python
     acme/checkout-web · 9f8e7d6c · typescript
     acme/inventory · 55aa01b2 · go
   ```

   To watch it live instead, start the dashboard:

   ```bash
   spannercg status --dashboard
   ```

   The output is `SpannerCG status dashboard is live at http://127.0.0.1:7317/`. The page refreshes itself:

   <img src="https://raw.githubusercontent.com/cloudspannerecosystem/spannercg/main/assets/dashboard.png" alt="SpannerCG status dashboard" width="880" />

7. Remove a repo when its graph is no longer needed:

   ```bash
   spannercg drop-repo acme/payments-service
   ```

   The command shows what it will delete and asks you to type the repo ID to confirm. Pass `--yes` in scripts. The output is similar to the following:

   ```
   ┌  Deleting the remote codebase knowledge for "acme/payments-service"
   │
   ◇  This deletes ────────────────────────────────────────────────╮
   │                                                               │
   │  graph database   cg-acme-payments-service                    │
   │  registry rows    1,268 files · 18,450 defs · 61,204 refs     │
   │  last indexed     6787b7c5fb4b                                │
   │  local spannercg.json keeps its repoId and excludes —         │
   │  a re-index reuses them                                       │
   │                                                               │
   │  Attached readers lose access until the repo is re-indexed.   │
   │                                                               │
   ├───────────────────────────────────────────────────────────────╯
   │
   ●  registry: repo record removed
   │
   ●  graph: database cg-acme-payments-service dropped
   │
   ◆  Kept your corpus settings (1 exclude pattern) — a re-index will use them.
   │
   └  Re-index anytime:  spannercg index
   ```

**Note:** These six steps cover one repo's happy path. For syncing from CI, dropping and re-adding repos, monitoring, and troubleshooting, see the detailed guide: [Manage repos on the shared instance](repo-management.md).

### Configure your agents

`spannercg connect` offers this step at the end. To run it separately:

```bash
spannercg install
```

The installer lists the detected agents — Claude Code, Cursor, Codex CLI, opencode, Hermes Agent, Gemini CLI, Antigravity, and Kiro — and marks each one configured. Restart your agent session afterward; agents read MCP configuration at session start.

To confirm that it works, ask your agent a "how does X work?" question and check that it calls `spannercg_explore`. One call should answer it.

To remove the server from every agent it was installed into:

```bash
spannercg uninstall
```

Project graphs and your machine configuration are left untouched. To remove the CLI itself, run `npm uninstall -g @google-cloud/spannercg`.

### Run locally with Spanner Omni instead of Cloud Spanner

To run SpannerCG entirely on your own machine without a Google Cloud project, `gcloud`, or ADC credentials, use **Spanner Omni** in Docker (see the [Spanner Omni setup guide](https://docs.cloud.google.com/spanner-omni/setup) and [editions and licensing overview](https://docs.cloud.google.com/spanner-omni/editions-overview)). Spanner Omni mode is intended for local single-machine experimentation and development; for shared team or enterprise production deployments, use Google Cloud Spanner:

1. Start the local Spanner Omni container with `--network host`, `--cpus=4`, and a named Docker volume (`-v spannercg-omni:/spanner`) so your catalog and graph databases persist across container restarts:

   ```bash
   docker run -d --name spannercg-omni --network host --cpus=4 -v spannercg-omni:/spanner \
     us-docker.pkg.dev/spanner-omni/images/spanner-omni:2026.r4-lts.1 start-single-server
   ```

   **Platform & resource notes:**
   - **Linux `x86_64`:** Run the `docker run` command above directly. Spanner Omni's `start-single-server` mode binds its internal and gRPC API services strictly to loopback (`127.0.0.1:15000`), so `--network host` is required (`-p 15000:15000` bridge forwarding cannot reach loopback inside the container).
   - **macOS:** See the [Spanner Omni setup documentation](https://docs.cloud.google.com/spanner-omni/setup). If you run the container under Docker Desktop, host networking (opt-in, Docker Desktop 4.34+: **Settings -> Resources -> Network -> Enable host networking**) is required.
   - **CPU & memory sizing:** The example above uses `--cpus=4` (Spanner Omni recommends 4 GB of RAM per vCPU, or 16 GB at `--cpus=4`; use `--cpus=2` on memory-constrained workstations). For edition and licensing details, see the [Spanner Omni editions overview](https://docs.cloud.google.com/spanner-omni/editions-overview).

2. Configure this machine for local Spanner Omni (or run `spannercg setup` interactively and choose **Use local Spanner Omni**):

   ```bash
   # Default local Spanner Omni gRPC port (localhost:15000)
   spannercg setup --backend omni

   # Or specify a custom local loopback port (for example, localhost:15001)
   spannercg setup --backend omni --endpoint localhost:15001
   ```

   `setup` verifies that the target endpoint is healthy (`SERVING`), bootstraps the local `codegraph-registry` catalog database, saves `{ "backend": "omni", "endpoint": "localhost:15000", "registryDatabase": "codegraph-registry" }` (or your custom `--endpoint`) to `~/.config/spannercg/config.json`, and offers to wire MCP into your local coding agents. To switch an already-configured machine to a different local port later, pass `--reconfigure` (for example, `spannercg setup --backend omni --endpoint localhost:15001 --reconfigure`).

3. Index and manage repositories locally on your machine:

   ```bash
   cd your-project
   spannercg census
   spannercg index --store-source
   ```

   From then on, `spannercg sync`, `spannercg repos`, `spannercg status --dashboard`, `spannercg drop-repo`, and `spannercg_explore` in your coding agent all work against `omni @ localhost:15000`.
   - **Note on `drop-repo` with Spanner Omni:** Because Spanner Omni executes `DropDatabase` lazily in the background, `spannercg drop-repo` verifies that the wiped database is clean and retains an empty database shell (`graph: verified clean (<db> — empty database shell kept for re-index on Omni)`) so an immediate `spannercg index` on the same repo can re-index cleanly without racing a background drop.
   - **Note for SpannerCG contributors:** Running the `*-omni.test.ts` integration suites against a local container (`SPANNERCG_OMNI_ENDPOINT=127.0.0.1:15000`) creates and drops only run-scoped temporary databases (`cg-*`) in `afterAll`, leaving your local `codegraph-registry` and indexed repos untouched.

## Documentation

The quick start above covers the main path. The guides cover the rest:

- [Manage repos on the shared instance](repo-management.md): onboarding many repos, syncing from CI, dropping and re-adding a repo, the live dashboard, and troubleshooting. For the platform team.
- [Use SpannerCG with your AI agent](using-spannercg.md): agent configuration, questions across repos, code search in the dashboard, and troubleshooting. For every engineer.
- [SCIP build recipes](docs/examples/scip-build-recipes/README.md): how to build compiler-exact index artifacts in CI for each language.
- [Deploy SpannerCG with Terraform](terraform/README.md): Infrastructure as Code for the shared Enterprise instance, catalog database, optional pre-created repo databases, IAM, keyless CI (Workload Identity Federation), and an optional Cloud Run + Cloud Scheduler sync job. For the platform team.

## Language support

Every supported language gets the same treatment: full structural extraction and cross-file resolution into one graph, with no per-language setup.

TypeScript · JavaScript · ArkTS · Python · Go · Rust · Java · C# · VB.NET · PHP · Ruby · C · C++ · CUDA · Objective-C · Metal · Swift · Kotlin · Scala · Dart · Lua · Luau · R · Nix · Erlang · CFML · COBOL · Solidity · Terraform/OpenTofu · Svelte · Vue · Astro · Liquid · Pascal/Delphi

Compiler-verified accuracy through `--scip` is available for TypeScript/JavaScript, Python, Java, Kotlin, C#, Go, Rust, Ruby, and C/C++. Every other language indexes with best-effort reference resolution.

Multi-language repos index into one graph across all their languages. Pass a separate SCIP artifact per language, such as `spannercg index --scip scip-java.scip --scip scip-python.scip`, so each language gets compiler-verified accuracy.

## License

Licensed under the [MIT License](LICENSE).

SpannerCG is based on and derived from [CodeGraph](https://github.com/colbymchenry/codegraph) by Colby Mchenry, originally released under the MIT License. Both copyright notices are preserved in [LICENSE](LICENSE).

## Security & Terms

Eligibility for the [Google Open Source Software Vulnerability Rewards Program](https://bughunters.google.com/open-source-security) is determined by the [Google Open Source Software Vulnerability Reward Program Rules](https://bughunters.google.com/about/rules/open-source/google-open-source-software-vulnerability-reward-program-rules).

Use of Google Cloud Spanner is subject to the [Google Cloud Terms of Service](https://cloud.google.com/terms/).

</details>
