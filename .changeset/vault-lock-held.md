---
"@promptowl/contextnest-engine": minor
---

Add `OperationContext.vaultLockHeld`. A host that already holds `withVaultLock(storage.root)` sets it, and mutating operations (create, update, publish, delete, archive, move, import, PDF import, the embedding save) then run without taking the lock again. A host that batches many writes with `deferSeal` can take the lock once and run the writes in parallel inside it, instead of paying one lock round trip per write and running them one at a time. On a network mount (Cloud Storage), a 100-node bulk update measured about 2.3 s per node with the per-write lock, run one at a time.
