# Elysia memory

## Primary store and one-time migration

Existing `MANA_ELYSIA_ENABLED=1` **or** `MANA_ELYSIA_SUMMARIES=1` selects
primary storage automatically with a configured binary, absolute root and
device. No new flag is required. Stop other writers before upgrading and
keep one owner per directory. Check the size and privacy limits below.
**Sync now includes private ACP memory**, even on upgraded summaries-only
installations. Only sync with devices authorized to receive all of it.

- Before first migration, set `MANA_ELYSIA_PRIMARY=0` to keep the separate
  bridges described below. With all flags unset Mana stays local.
- If the CLI path is missing before automatic migration, ACP stays local.
  An enabled summaries bridge still rejects unavailable operations instead
  of exposing stale JSON. Set `MANA_ELYSIA_PRIMARY=1` to require the primary
  explicitly, even without bridge flags. A failing CLI scan or invalid
  migration input stops startup.
- During migration Mana writes `.elysia-primary-v1.json` in each legacy
  source directory, binding it to the root, device and backup digest.
  Pending and completed migrations fail closed if the CLI disappears,
  configuration is disabled, or a bound source points to a different peer.
  Restore the original configuration to resume. An opt-out alone cannot
  reopen a migrated source.

On first backend startup, Mana creates `primary-v1` under MANA_ELYSIA_DIR.
It reads MANA_ACP_MEMORY_DIR (default node-bot/data/acp-memory) and
MOBILE_MEMORY_DIR (default node-bot/data). A timestamped backup directory
contains the source JSON and consistent SQLite snapshots including committed
WAL pages. Before import, Mana checks the manifest and file SHA-256 hashes,
SQLite integrity and the input shapes. It preflights the key budget and
publishes into a separate peer directory. It reopens the records by scan
and checks every imported value and a replica sentinel before atomically
replacing the pending migration-v1.json with a completed version 1 marker.

- Sessions include turns, timestamps and embedded summaries. Other documents
  include facts with invalidations, entity mentions and types, emotional
  state, graph edges with weights and validity windows, and graph history.
  Each mobile summary has its own key. The first duplicate JSON ID wins.
  If the summaries bridge was enabled and has a populated summaries-v1
  directory, its visible records are backed up and take precedence. JSON
  IDs absent there become tombstones because they may have been deleted.
  Other installations import mobile-summaries.json directly.
- The search database is backed up. Search rebuilds from live sessions,
  excluding stale FTS rows. Graph SQLite is in memory, rebuilt from the
  graph document. graph.activity() derives latest live reinforcement times.
  Startup and peer reconciliation refresh these views. Embeddings, audit logs,
  snapshots, archives and vault files remain local. Legacy file maintenance
  is disabled in primary mode to avoid archiving stale files.
- If a pending backup included the summaries bridge, every retry requires
  `MANA_ELYSIA_SUMMARIES=1` and a readable original `summaries-v1` peer,
  even if it had no visible summaries. Restore both before retrying. A
  completed migration no longer depends on the old bridge.
- A pending migration reuses its verified backup only when both source
  guards match the root, device and backup digest. If startup stopped before
  both guards were installed, the empty peer gets a fresh snapshot that
  includes intervening legacy writes. A summaries bridge still supersedes
  pre-existing JSON, while new JSON IDs added during the outage survive.
  Conflicting new IDs stop migration for manual reconciliation.
  Once the peer contains staged or published data, recovery refuses to
  mix snapshots if a guard is missing or mismatched.
  Matching committed records and immutable chunks are reused. A completed
  migration never imports stale JSON again. Session and summary deletes use
  explicit null records so absence and deletion remain distinct across sync.
  Do not delete the marker or reuse the root for different source directories.
- For offline rollback, stop Mana and preserve the whole migrated root
  and both bound source directories. Verify the backup manifest against the
  marker and the file hashes against the manifest. Restore into **fresh**
  ACP and mobile directories without stale SQLite WAL or SHM files. Restore
  session and ACP JSON plus both databases to ACP and mobile-summaries.json
  to mobile. Point both directory settings to these copies. For bridge
  rollback use a separate root containing the original bridge data only.
  Set PRIMARY to 0 via MANA_ELYSIA_PRIMARY and restore the original bridge
  flags. Rollback excludes later primary updates and deletes. Changes to
  legacy copies do not merge on re-enable.

Use the mobile store's serveOnce and sync as described below. In primary mode
these exchange **all primary memory including private facts and history**.
Only pair peers trusted with all of it. The network label is
`mana:elysia:v1:primary-v1`. Legacy bridge protocols remain separate.
Graph activity is rebuilt from graph edges. Quiesce writers during
sync. Operations can reject while a peer exchange is active. Conflicts use
Elysia clocks per document, including the entire facts collection or graph.
Concurrent changes within one document can overwrite one another. Multi-record
operations are not atomic. A failed publication requires reopening the store.

The CLI fallback launches a process per new eight-byte word and ACP blocks until
publication completes. The 1,500,000-byte per-document limit and 204,600-key
peer ceiling include overhead and historical data in the total key budget.
Even small migrations may take minutes. This mode is unsuitable for large
archives. Protect backups and peers as plaintext private data. Privacy wipes create
logical deletions. They leave historical peer words, backups and pre-migration
legacy files intact. Rolling back can expose those old records again.

## Optional bridges when primary mode is off

This section assumes `MANA_ELYSIA_PRIMARY=0` on unmigrated sources.

### Mobile summary records

Set MANA_ELYSIA_SUMMARIES=1 and configure the binary, root directory, device
and network key below. This flag works independently of MANA_ELYSIA_ENABLED,
which controls only graph activity. Each device uses a separate root. Summary
records live in its dedicated summaries-v1 subdirectory. Never mix raw writes
or the graph peer into this directory. Use one process and one store per replica.

The existing authenticated POST /mobile/summaries awaits durable publication
before returning. Duplicate normalized IDs keep the first visible record.
GET /mobile/summaries accepts direction and a case-sensitive ID prefix via
?prefix=trip/. Synced records appear on the next read. Only pair trusted peers
authorized to see every summary. Payloads include full text and metadata in
plaintext, including historical versions. This does not replicate ACP facts,
private vault files or SQLite databases.

Use the backend's mobileMemoryStore or, while Mana is stopped, call
`require("./mobile-memory-store").configuredMobileMemoryStore()` from node-bot.
With summaries enabled, await these methods.

- saveSummary(input) preserves Mana's existing normalization and duplicate behavior.
- putSummary(input) explicitly replaces a record with the same normalized ID.
- getSummary(id) returns the full record or null. listSummaries({ prefix, direction })
  filters verified records and sorts by creation time and ID.
- deleteSummary(id) publishes a tombstone. A subsequent write can recreate the ID.
- serveOnce(port, onListening) and sync(address) use the authenticated loopback
  protocol described below. For the sample script, substitute the configured
  mobile store for peer, use serveOnce(43992, ...) and sync("127.0.0.1:43992")
  for summaries, and replace the get call with listSummaries(). Reserve
  43991 for graph activity in this example.
- close() drains accepted work, including a listener until connection or timeout.

The default remains local mobile-summaries.json. No automatic migration,
dual writing or failover to potentially stale records occurs. Invalid enabled
configuration and I/O errors reject summary operations while the rest of Mana
keeps its local stores. Remove the flag and restart to return to the untouched
JSON store. This will not carry over Elysia-only updates or deletions.

### Publication and limits

Each stable ID maps to a high-bit-set 63-bit hash address. Its single value
selects a version using the first 64 bits of SHA-256 over normalized JSON.
Low-half addresses derived from version and position hold the length,
full digest and bytes. Writers stage immutable words before committing the
pointer. One scan supplies a consistent read snapshot. Readers verify length,
digest, schema and ID before returning content. Earlier failures leave orphan
words invisible. A failure during pointer publication has an uncertain outcome,
so reopen and read before retrying. Peer reconciliation commits received rows
together. Concurrent versions compete only on the pointer's Elysia clock.
Known local address collisions reject writes. Independent hash collisions
remain possible and can cause unavailable or lost records. Back up each store.

The queue accepts 32 operations. Each write takes one call per new 8-byte
word and a final pointer call. Full scans include all historical chunks.
The JSON bound is 32 KiB. Use only for low-volume summaries. Unreferenced
and deleted content persists, counts against the Elysia key limit and syncs
to peers. There is no garbage collection or secure erasure. A native atomic
blob API would remove the process-per-word cost and address-space constraints.

### Graph activity

Mana keeps SQLite as the authority for edges, weight, history, backup and recall.
With the bridge enabled, successful graph reinforcements involving at least two
distinct normalized entities also enqueue one last-activity timestamp per entity.
The value is Unix milliseconds at enqueue time. The key is the first 64 bits
(big endian) of SHA-256 over UTF-8 "mana:graph:v1:" followed by the lowercase
entity string. Hashes can collide and allow dictionary guesses. Protect the
directory and treat the data as private. There is no text, embedding, graph
topology or SQLite replication. Recall ranking does not use peer activity.

## Setup

Build the trusted Elysia revision c5d2fc966b8a1252e9690a6e629963fce7655bf1
with `cargo build --release --locked -j 2 -p elysia-cli -p elysia-ffi`.
Keep the trusted CLI and matching `elysia_ffi.dll` (Windows),
`libelysia_ffi.so` (Linux) or `libelysia_ffi.dylib` (macOS) together in a
directory writable only by trusted users. The library runs inside Node.
Mana automatically uses optional Koffi for local storage when the sibling
library loads and all required symbols bind. Missing dependencies, a missing
library or `MANA_ELYSIA_FFI=0` select CLI storage. Check `peer.backend` for
`ffi` or `cli`. TCP serve and sync always need the configured CLI.

Each native call opens and closes its own peer inside the existing queue,
releasing the directory lock before network operations. Native calls block
the Node event loop and have no child timeout. Operation errors propagate
without retry. The pinned header exposes u64 words only. UTF-8 and binary
packing remain in Mana. Scans copy rows and release the Rust buffer with
`elysia_buffer_free`. There is no byte allocation API or `elysia_free_bytes`
in this revision.

For parity set `MANA_TEST_ELYSIA` to the absolute CLI path and
`MANA_TEST_ELYSIA_FFI=1`, then run from `node-bot`

```sh
node --test --test-concurrency=1 test/elysia-ffi.test.js
node bench-elysia.js
```

The benchmark uses fresh temporary stores, CLI first, one warmup cycle
each and 12 timed cycles of put, get, prefix scan, delete and missing get.
It checks returned data and child launches. One Windows Node 22.23.4 Release
run took 1966.44 ms for CLI (60 launches) and 391.48 ms for FFI (zero),
5.02x faster for this small workload. Timing includes peer open and close,
excludes library setup and does not measure large stores or network sync.

Set these variables for the Mana backend process before starting it.

| Variable | Value |
| --- | --- |
| MANA_ELYSIA_ENABLED | 1 selects automatic primary migration or graph activity with explicit opt-out. |
| MANA_ELYSIA_SUMMARIES | 1 selects automatic primary migration or summaries only with explicit opt-out. |
| MANA_ELYSIA_PRIMARY | Unset for automatic selection, 0 for pre-migration opt-out, 1 to require primary storage. |
| MANA_ELYSIA_BINARY | Absolute trusted path to target/debug/elysia.exe or equivalent |
| MANA_ELYSIA_DIR | Absolute dedicated private directory per replica, outside SQLite backups |
| MANA_ELYSIA_DEVICE | Permanent unique unsigned 64-bit decimal device ID |
| MANA_ELYSIA_KEY | For networking only, the same randomly generated 32 bytes encoded as 64 hex digits on both peers |

Keep the base key out of source control. For both serve and sync, Mana computes
HMAC-SHA256 using the decoded base key and the UTF-8 label
`mana:elysia:v1:graph` or `mana:elysia:v1:summaries`. Only the resulting hex
digest goes to the network child as ELYSIA_KEY. A graph and summary peer
using the same base key reject each other even if ports are swapped.

Upgrade both ends together. Older Mana peers and direct CLI sessions using
the raw base key cannot authenticate. There is no fallback. Local data and
directory formats are unchanged. Upgrading does not repair previously mixed
stores. Restore affected replicas from clean backups before syncing again.

No listener starts automatically. Network calls require
the key and accept IPv4 loopback only. Frames have authentication without
encryption or replay protection. No LAN or remote deployment was tested.

## Backend API

Use the configured graph's `memoryGraph.elysia` in the backend, or open a peer
with `configuredElysia()` from node-bot/elysia-memory.js when Mana is stopped.
Disabled or invalid configuration returns null. Opening is lazy. Use one owner
per directory. In separate Node processes with distinct directories and IDs,
run the following from node-bot, choosing one network line per process.

```js
const { configuredElysia, entityKey } = require("./elysia-memory");
async function reconcile(server) {
  const peer = configuredElysia();
  if (!peer) throw new Error("Enable and configure Elysia first");
  try {
    if (server) await peer.serveOnce(43991, address => console.log(address));
    else await peer.sync("127.0.0.1:43991");
    console.log(await peer.get(entityKey("Alice")));
  } finally {
    await peer.close();
  }
}
reconcile(process.argv[2] === "serve").catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
```

Save as reconcile.cjs and run `node reconcile.cjs serve` first, then
`node reconcile.cjs sync` on the other peer after the address prints.
Each connection exchanges changes both ways. Repeat explicitly as needed.
The readiness callback is synchronous. Serving holds the directory lock and
blocks queued operations until completion, cancellation or the 30-second timeout.

Await put(key, value), get(key), delete(key) and scan(prefix). Inputs are bigint
or unsigned decimal strings. Missing gets return null. Scans return bigint pairs
for a hexadecimal prefix of the zero-padded 16-digit key, empty for all keys.
Manual writes share the graph namespace. Delete creates a tombstone. A later
reinforcement can recreate a key. SQLite pruning does not erase peer activity.
For removal delete the relevant keys and reconcile all replicas separately.

## Failure and capacity limits

Each operation starts a process and reopens Peer. Explicit calls reject on
failure. After interrupted writes check state before retrying. Each direction
commits independently. Elysia orders conflicts by physical milliseconds,
logical counter, then device ID, independent of the activity value.
The pinned implementation rewrites the sync snapshot on commit and allows
204,600 keys including tombstones. This is for modest activity volumes.

The automatic mirror is best effort. SQLite commits independently. Failed or
overflowing mirror requests (128 outstanding operations maximum) warn once
per graph and are dropped without retry or backfill. Abrupt shutdown can
lose queued activity. Await graph.close() to stop an active listener and drain
accepted writes. Explicitly await peer.put() when durable acknowledgement matters.
Disabling the flag leaves existing peer data on disk.

## Focused verification

With node-bot dependencies installed and MANA_TEST_ELYSIA set to the absolute
CLI path, run from Mana root

```
node --test --test-concurrency=1 node-bot/test/dream-mode.test.js node-bot/test/privacy-data-capability.test.js node-bot/test/acp-memory-store.test.js node-bot/test/session-search-index.test.js node-bot/test/elysia-primary.test.js node-bot/test/elysia-memory.test.js node-bot/test/memory-graph.test.js node-bot/test/mobile-memory-store.test.js
```

Real CLI cases skip when the test binary variable is absent. The conflict
fixture orders physical writes on independent peers and verifies the later
lower value from the lower device ID wins. For the extra equal-clock test,
build the test helper against the same isolated debug build before running
the command above. From Mana root in PowerShell use

```powershell
$d = Split-Path $env:MANA_TEST_ELYSIA
$lib = (Get-ChildItem "$d/deps/libelysia_core*.rlib").FullName
rustc --edition=2021 node-bot/test/elysia-clock.rs -L "dependency=$d/deps" --extern "elysia_core=$lib" -o "$d/clock.exe"
$env:MANA_TEST_ELYSIA_CLOCK = "$d/clock.exe"
```

Only use the helper on disposable test fixtures. It calls the pinned
Peer::write with the same future timestamp on both pointers to force a device-ID
tie-break. The HTTP fixture injects an auth stub. Peer authentication is real.
