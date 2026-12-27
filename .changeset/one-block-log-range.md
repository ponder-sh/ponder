---
"ponder": patch
---

Fixed a bug that caused the backfill to hang and crash with `JavaScript heap out of memory` when `eth_getLogs` errors from the JSON-RPC provider reduced the block range to one block.
