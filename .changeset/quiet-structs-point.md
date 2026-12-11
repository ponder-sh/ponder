---
"ponder": patch
---

Fixed a bug that caused a `factory()` `parameter` inside a struct that contains a dynamic type (such as `string`, `bytes`, or an array) to read the child address from the wrong location in the event data. Ponder now reads the correct location, or throws a clear error at build time when the location depends on the length of a preceding dynamic parameter.
