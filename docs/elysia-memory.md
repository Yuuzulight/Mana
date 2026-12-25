# Optional Elysia graph activity memory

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
with `cargo build --locked -j 2 -p elysia-cli`. Mana uses the CLI for both
storage and networking. The C API offers unsigned 64-bit storage but no network
entry points. No native Node extension or resident daemon is required.

Set these variables for the Mana backend process before starting it.

| Variable | Value |
| --- | --- |
| MANA_ELYSIA_ENABLED | Exactly 1 to enable. Unset by default. |
| MANA_ELYSIA_BINARY | Absolute trusted path to target/debug/elysia.exe or equivalent |
| MANA_ELYSIA_DIR | Absolute dedicated private directory per replica, outside SQLite backups |
| MANA_ELYSIA_DEVICE | Permanent unique unsigned 64-bit decimal device ID |
| MANA_ELYSIA_KEY | For networking only, the same randomly generated 32 bytes encoded as 64 hex digits on both peers |

Keep the key out of source control. The adapter passes it as ELYSIA_KEY to
network children only. No listener starts automatically. Network calls require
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
node --test --test-concurrency=1 node-bot/test/elysia-memory.test.js node-bot/test/memory-graph.test.js
```

Real CLI cases skip when the test binary variable is absent. The conflict
fixture orders physical writes on independent peers and verifies the later
lower value from the lower device ID wins. It does not force identical-clock ties.
