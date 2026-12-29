# Archive — salvaged from `feat/backlog-hard-replacement` (Q10)

These ten documents are the only content on the superseded branch
`feat/backlog-hard-replacement` (140 commits ahead, 829 behind main, merge-base
`12c856eb`, branch tip `3df29a15`) that does not exist on main. Every code
change on that branch was replayed into main under different commits, so the
branch is never merged; these files are kept for their history.

**They are HISTORICAL hand-off and planning documents.** Paths, packet ids and
plans in them describe the state of the repository at the time and may be stale;
treat them as archival, not as instructions. They were copied verbatim with
`git show feat/backlog-hard-replacement:entrypoint/backlog/report/<file>`.

Nothing under `entrypoint/backlog/report/` was moved or deleted by this salvage.

| Salvaged file | Original path on the branch |
|---|---|
| `EXECUTION-STRATEGY.md` | `entrypoint/backlog/report/EXECUTION-STRATEGY.md` |
| `GATE-00-FINDINGS.md` | `entrypoint/backlog/report/GATE-00-FINDINGS.md` |
| `HANDOFF.md` | `entrypoint/backlog/report/HANDOFF.md` |
| `cli-deployment-separation-spec.md` | `entrypoint/backlog/report/cli-deployment-separation-spec.md` |
| `packets/2-embedding-semantic.md` | `entrypoint/backlog/report/packets/2-embedding-semantic.md` |
| `packets/3-registry-surface-data.md` | `entrypoint/backlog/report/packets/3-registry-surface-data.md` |
| `packets/4-store-criticals-waves.md` | `entrypoint/backlog/report/packets/4-store-criticals-waves.md` |
| `packets/SEQUENCE.md` | `entrypoint/backlog/report/packets/SEQUENCE.md` |
| `wave-3a-semantic-adoption-spec.md` | `entrypoint/backlog/report/wave-3a-semantic-adoption-spec.md` |
| `wave-3b-tx-elimination-spec.md` | `entrypoint/backlog/report/wave-3b-tx-elimination-spec.md` |

## Historical live-restore branch

[PR #29](https://github.com/PseudoSky/adhd/pull/29) preserved an earlier cutover checkout. The backlog replacement shipped through [PR #9](https://github.com/PseudoSky/adhd/pull/9), with follow-ups in [PR #13](https://github.com/PseudoSky/adhd/pull/13). The original restore snapshot is preserved at [`ce3a767e9`](https://github.com/PseudoSky/adhd/tree/ce3a767e9d1e4be579f50ab40ac5236d621b4e8f).

The current [embedding drain](../../../../entrypoint/backlog/src/write/embed-drain.ts) is byte-identical to that snapshot. The current [semantic bootstrap](../../../../entrypoint/backlog/src/write/bootstrap.ts) owns provider setup and bounds the vector-readiness check. It warns once and falls back to text search for older adapters without the probe. The snapshot also includes one-time cutover scripts under `entrypoint/backlog/tools/etl`. Use the [current ETL](../../../../entrypoint/backlog/tools/etl/cli.ts) for supported import operations.
