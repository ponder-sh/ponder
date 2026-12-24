---
"ponder": patch
---

Fixed a bug that caused the error `Primary key column '...' cannot be updated` when `db.update().set()` or `onConflictDoUpdate()` included an unchanged primary key that was a checksummed address, a `p.bytes()` value, or a `p.timestamp()` value.
