# #64 NVIDIA Kumo Engine (DiskGraph) — Go/No-Go Evaluation

- **Status:** REJECTED (for Mana personal memory) / DEFERRED (optional external skill spec)
- **Evaluated Date:** 2026-11-29
- **Summary Verdict:** **SKIP for Mana's personal memory stack.**

## Technical Assessment
- NVIDIA Kumo / DiskGraph optimizes disk-backed billion-edge relational/graph ML workloads across external CSV/Parquet enterprise tables.
- Mana's personal conversational & associative memory (`D:\Mana\node-bot\memory-vault.js`, `session-search-index.js`, `memory-graph.js`) operates on compact personal corpora (500 capped facts, 5,000 capped live edges) where SQLite FTS5 (`0.702 ms`) and in-memory HippoRAG Personalized PageRank (`17.627 ms` on 500 nodes) already satisfy `< 20 ms` latency budgets with zero daemon overhead.

## Integration Boundary
- Do **not** replace SQLite/FTS5 or `memory-graph.js` with DiskGraph.
- Preserve `D:\ManaAI\Mana-Obsidian\Mana\Facts\` 500-char contract unchanged.
- Only consider Kumo DiskGraph as an optional standalone external data-science analysis skill (`skills/`) if analyzing multi-gigabyte tabular datasets outside personal memory.
