# Tracker 0 engine tests: test-writer questions

The full list, with the Community rows, is in contextnest-community `test/tracker0/questions.md`.

## Engine (PromptOwl/contextnest, `view-task-binding.test.ts`)

**QE1. Test names**

- Rules from the public interfaces that have no example row are named `IF-n`. Examples' engine halves are named `EX-n engine:`.

**QE2. `VIEW_TASK_FIELDS` in the engine**

- The tests don't import the list from the engine. They inline it from the interfaces.
- If the engine exports it, Community `core.VIEW_TASK_FIELDS` (core.test.ts EX-1) should be the same list.

**QE3. The 16-field cap (IF-3b)**

- `VIEW_TASK_FIELDS` has 17 names and `fields` is capped at 16, so the test expects 16 distinct names to pass and all 17 to fail.

**QE4. "`excerpt` brings `excerpt_truncated` with it"**

- This is a projection rule, not a schema rule. It is tested in Community: core EX-3 and serving EX-3.

**QE5. Install**

- `packages/engine/package-lock.json` is stale (v0.4.1, with pnpm paths), and `npm ci --ignore-scripts` fails on it with `Cannot read properties of null (reading 'edgesOut')`.
- The red run used `pnpm@9 install --frozen-lockfile --ignore-scripts --config.node-linker=hoisted` at the repo root, into the `t0-engine-nm` volume.

## Answers applied (PRD v3.1, 2026-12-17)

- QE1 confirmed: names stay `IF-n` and `EX-n engine:`.
- QE2 applied: new test `IF-0` imports `VIEW_TASK_FIELDS` from the engine entry (`src/index.ts`) and compares it with the inlined copy. Community `core.test.ts` EX-1 now checks that `core.VIEW_TASK_FIELDS` is the engine's list.
- QE3 applied: `IF-3b` adds "16 distinct pass" for a second 16-name set; new `IF-3c` checks that `fields:["id"]` and `fields:["title","id"]` fail, because `id` is not a `TaskField`. A duplicate fails (`IF-3`).
- QE4 applied: no engine test for `excerpt_truncated`; the file header says so.
- QE5: the install command and volume are in `red.txt`'s header.

## Round 2

- None for the engine.
