---
"ponder": patch
---

Fixed a bug that caused live indexing to treat a stale `latest` block, such as one returned by a lagging or load-balanced RPC, as a reorg, reverting and reprocessing blocks that were still canonical.
