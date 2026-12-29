---
"ponder": patch
---

Fixed a bug that could cause `context.client` contract reads to keep failing with `returned no data`, or to keep returning a failure in `multicall`, after the RPC returned an empty `0x` response instead of data. The empty response was reused by retries and stored in the rpc cache. Empty responses that are already in the rpc cache are now ignored.
