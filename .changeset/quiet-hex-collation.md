---
"ponder": patch
---

Added a `collation` option to `p.hex()` and `p.text()`, such as `p.hex({ collation: "C" })`, which sets the Postgres collation of the column.
