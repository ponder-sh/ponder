---
"ponder": patch
---

Fixed a bug that caused every API request, including `/health` and `/ready`, to fail with `Cannot read properties of undefined (reading 'filter')` when the app uses Hono 5.
