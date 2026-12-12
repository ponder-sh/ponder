---
"ponder": patch
---

Fixed a bug that caused a `factory()` `parameter` inside a struct that contains a dynamic type (such as `string`, `bytes`, or an array) to read the child address from the wrong location in the event data.
