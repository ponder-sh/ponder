---
"ponder": patch
---

Fixed decoding of event tuple arguments whose components have empty names, which returned an object with a single `""` key instead of an array.
