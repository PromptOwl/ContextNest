---
"@promptowl/contextnest-engine": minor
---

A view's `data` block can now bind to tasks: `data: {select, fields?, limit?, board?}` sits beside the unchanged `{binding, as?}` form, and the two never mix. `fields` takes at most 16 distinct names from the new `VIEW_TASK_FIELDS` export; `columns`, `rank_key` and `rank` need a `board`. `list` blocks also accept the task fields in `VIEW_LIST_TASK_FIELDS`. Layouts from 3.7 and 3.8 validate unchanged. In TypeScript, a view block's `data` is now a union of the two forms, so narrow it (`"binding" in block.data`) before you read `binding`.
