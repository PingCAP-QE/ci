# PD NextGen testcase reports

`run-unit-tests-with-report.sh 1|2|3` keeps the existing modern/legacy grouping,
flags and stop-on-first-failure behavior. It snapshots each attempted group's
JUnit before the next group can overwrite it, requests optional native JSON via
`PD_NATIVE_JSON_DIR`, and preserves the **make command's exit**, not tee/parser/
HTTP status. Reporting failure never turns a failed test into success or changes
a successful test's exit. TERM/INT are reported as 143/130; SIGKILL, OOM and node
loss cannot guarantee shell finalization. Pending captures/manifests stay incomplete.

## Dependencies and scope

Land the PD **master** and **release-nextgen-202609** native-retention changes
before enabling this CI wiring. Other matched release branches need the same
native contract before complete reporting can be claimed. Unmodified/unsupported
native producers cause a visible incomplete report, never console-based guessing.
The CI job uses the existing `extra_refs: PingCAP-QE/ci main` delivery convention.
No new image, package installation, Go interception or retry is needed.

Reporting is limited to the three NextGen jobs on master/release-nextgen tested
base branches. Existing job trigger selectors are unchanged, including feature
branches: unsupported branches/batches execute tests normally but skip capture/
delivery with `scope-status.json`/warnings. No standard UT job is changed.

## Artifact contract

Under `$ARTIFACTS/pd-test-report.<unique>/`:

- `manifest.json`: version1, attempted groups only. Each group has id, mode,
  original test_exit, relative log/JUnit/native_dir, expect_junit and collection_errors.
  A pending/interrupted group has test_exit=null and cannot be reported complete.
- `<group>/junit.xml`: pd-ut's current-invocation root JUnit; no stale globbing.
- `<group>/native/{client,tools}.jsonl` and matching `.status.json`: raw Go JSON
  preserving Package/Test/Action, plus version1/module/state/test_exit/bytes/error.
  Native producers cap each module at128MiB, record open/write/close/cap errors,
  and never replace the original Go exit. Capture-incomplete data is not sent.
- `go-test-problem-cases.json`, `parse-status.json`, `report-status.json`.
- `test-case-run-report.event.json` for a nonempty, completely attributable report.

`test_results.py --manifest ... --output ... --status ...` is local-only. It uses
JUnit's canonical package/selected-test identity and embedded explicit failed
leaves, plus typed native JSON. It omits propagated failed ancestors and deduplicates
per build. A package/process failure without an explicit named test is diagnostic,
not an invented testcase. Missing, malformed, truncated, inconsistent or partial
inputs produce incomplete status; **the sender refuses the whole partial payload**.
The CLI exits2 for incomplete parsing. No long-time metric or DB schema changes.

The output deliberately preserves Jenkins's existing `new_flaky` contract:
**observed explicit failure/timeout candidates**, not testcase retry-confirmed
nondeterminism. This can include code-defect failures. Build-level flaky inference,
dashboard metric definitions and existing Jenkins analyzer callers are unchanged.

## Delivery

`report.py finish --artifacts ... --test-exit N --event-only` writes the actual
structured CloudEvent without HTTP, useful for isolated verification. JOB_SPEC
(single presubmit), BUILD_ID, tested refs.base_ref and supported job identity must
agree; the canonical GCP Prow pull URL follows this job family's explicit log path.
Do not use the PR head branch or infer the first PR of a batch.

Normal delivery uses the **currently deployed Jenkins internal unsigned**
`http://cloudevents-server.cs.svc/events` protocol, with metadata in the structured
CloudEvent body. It performs one bounded curl POST (10s, no redirect/retry), treats
non-2xx/401/timeout as visible failure/unknown, and never weakens authentication or
falls back after401. HTTP2xx acknowledges the broker, **not database persistence**.
There is no receiver event-ID deduplication, so uncertain delivery is not retried.
The internal unsigned boundary is not proof against hostile in-cluster producers.
A future receiver HMAC migration needs a separately approved credential-isolated
producer/ops change; **do not mount its shared signing key into PR-code execution**.
`PD_REPORT_ENDPOINT` permits only that service URL or literal127.0.0.1 `/events`
for isolated tests. `PD_REPORT_EVENT_ONLY=1` disables sending for local verification.

## Offline verification

```sh
python3 -m unittest discover -s scripts/tikv/pd -p test_pd_reporting.py -v
# Optional saved seven-log /18-case source-derived XML regression:
PD_REPORT_EVIDENCE=/path/to/pd-flaky-20261207-13 \
  python3 -m unittest discover -s scripts/tikv/pd -p test_pd_reporting.py -v
```

Tests use fake make commands and loopback HTTP only. Source-derived XML fixtures
are explicitly labeled; they are not claimed to be downloaded/emitted JUnit.
Production ingestion, deployment, historical backfill and real CI replay are not
part of these tests.
