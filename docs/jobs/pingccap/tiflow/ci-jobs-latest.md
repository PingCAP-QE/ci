CI Jobs
===

## Run before merged

| Job name                                                                                              | Description                                   | Trigger comment in PR                    | CI script                                                                       | Can be run locally by contributors | Core Instructions to run locally                                                                                                         | Runner resouce requirement                                                        |
| ----------------------------------------------------------------------------------------------------- | --------------------------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------- | ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| [pull_cdc_integration_kafka_test](/jenkins/jobs/pingcap/tiflow/latest/pull_cdc_integration_kafka_test/dsl.groovy) | Run cdc integration test with kafka sink type | `/test cdc-integration-kafka-test`       | [link](/jenkins/jobs/pingcap/tiflow/latest/pull_cdc_integration_kafka_test/Jenkinsfile) | Yes                                | [Please refer to the document](https://github.com/pingcap/tiflow/tree/master/tests/integration_tests#run-integration-tests-locally)      | [link](/jenkins/jobs/pingcap/tiflow/latest/pull_cdc_integration_kafka_test/pod-test.yaml) |
| [pull_cdc_integration_test](/jenkins/jobs/pingcap/tiflow/latest/pull_cdc_integration_test/dsl.groovy)             | Run cdc integration test with mysql sink type | `/test /test cdc-integration-mysql-test` | [link](/jenkins/jobs/pingcap/tiflow/latest/pull_cdc_integration_test/Jenkinsfile)       | Yes                                | [Please refer to the document](https://github.com/pingcap/tiflow/tree/master/tests/integration_tests#run-integration-tests-locally)      | [link](/jenkins/jobs/pingcap/tiflow/latest/pull_cdc_integration_test/pod-test.yaml)       |
| [pull_dm_compatibility_test](/jenkins/jobs/pingcap/tiflow/latest/pull_dm_compatibility_test/dsl.groovy)           | Run DM Compatibility Test                     | `/test pull-dm-compatibility-test`            | [link](/jenkins/jobs/pingcap/tiflow/latest/pull_dm_compatibility_test/Jenkinsfile)      | Yes                                | [Please refer to the document](https://github.com/pingcap/tiflow/tree/master/dm/tests#compatibility-test)                                | [link](/jenkins/jobs/pingcap/tiflow/latest/pull_dm_compatibility_test/pod.yaml)      |
| [pull_dm_integration_test](/jenkins/jobs/pingcap/tiflow/latest/pull_dm_integration_test/dsl.groovy)               | Run DM Integration Test                       | `/test pull-dm-integration-test`              | [link](/jenkins/jobs/pingcap/tiflow/latest/pull_dm_integration_test/Jenkinsfile)        | Yes                                | [Please refer to the document](https://github.com/pingcap/tiflow/tree/master/dm/tests#integration-test)                                  | [link](/jenkins/jobs/pingcap/tiflow/latest/pull_dm_integration_test/pod.yaml)        |

### DM presubmit selection

Prow selects compatibility and integration jobs before scheduling Jenkins.
On latest and releases 6.5, 7.1, 7.5, 8.1, 8.5 and 9.0-beta, any change under
`dm/` or `pkg/` (including documentation), or to the root `go.mod`, qualifies.
Only latest integration also includes `sync_diff_inspector/`. Existing branch
exclusions still apply. See the [presubmits](/prow-jobs/pingcap/tiflow/).

Unrelated changes no longer start a Jenkins build just to report success.
An explicit `/test pull-dm-compatibility-test` or `/test pull-dm-integration-test`
can still force a run. Once scheduled, Jenkins runs the suite without querying
the GitHub PR files API. Check selection offline with yq v4 and
`python3 .ci/test-tiflow-dm-paths.py`.

### Optional MySQL 8.4 compatibility trial

After the staging job has been deployed, comment
`/test pull-dm-integration-test-mysql84` on a TiFlow PR targeting `master`.
The [staging job](/jenkins/jobs/pingcap/tiflow/staging/pull_dm_integration_test_mysql84/Jenkinsfile)
uses MySQL 5.7 on port 3306 and MySQL **8.4.13.1**, pinned by image digest,
on port 3307. MariaDB remains unchanged. It runs G00–G11 and TLS_GROUP.

The independent `pull-dm-integration-test-mysql84` status is **optional**:
failures remain visible, but it is not a merge gate. The existing required
`pull-dm-integration-test` job keeps MySQL 8.0.21. Do not add the trial's
context to branch protection or supplemental required Tide contexts.
The trial does not run automatically on file changes or before merge.

Every manual trial runs all groups without reusing passed-stage markers;
one group's failure does not cancel the other groups. Binary caches have a
separate key. Database versions are printed, including `VERSION_WITH_UPDATE()`
on MySQL 8.4, and available DM logs are archived on failure.

This adds test infrastructure, not a claim of MySQL 8.4 compatibility. In
particular, existing TiFlow tests still use `RESET MASTER` and
`SHOW MASTER STATUS`, which MySQL 8.4 removed. Fix those in the TiFlow PR
under test, preserving the MySQL 5.7/MariaDB paths; this pipeline does not
rewrite tests, disable resets, or turn failures into success. The MySQL 8.4
server temporarily retains native-password authentication to keep the server
upgrade separate from a client/authentication migration.

#### Reading results and troubleshooting

1. Open the `pull-dm-integration-test-mysql84` check's **Details** link on the
   TiFlow PR, then follow the Jenkins build link. An optional check can fail
   without blocking merge; it does not imply that MySQL 8.4 compatibility passed.
2. Check the failed matrix cell (`G00`–`G11` or `TLS_GROUP`) and its console
   output. `wait mysql ready` checks an authenticated SQL query on all three
   database ports before copying generated TLS fixtures. A timeout names the
   failing port; inspect that database container's startup logs and credentials.
   The `record database versions` step prints the exact versions for a started run.
3. Download `log-<TEST_GROUP>.tar.gz` from the build's **Artifacts** section
   for the failing group. It contains available `*.log` files under `/tmp/dm_test`.
   A failure before DM creates any logs may have no archive; use the console and
   container logs instead. Builds are retained for 30 days by the job's log rotator.
4. Syntax errors for `RESET MASTER` or `SHOW MASTER STATUS` indicate old TiFlow
   test SQL, not a failed MySQL startup. Adapt the TiFlow test PR to use the 8.4
   equivalents (`RESET BINARY LOGS AND GTIDS` / `SHOW BINARY LOG STATUS`) on
   mysql2 only, preserving the older-database paths. Rerun the same `/test` command
   after pushing the fix; all groups run again.

Compared with the required 8.0 job, this trial replaces removed server options
`--ssl` and `--default-authentication-plugin` with `--tls-version`,
`--mysql-native-password=ON` and an explicit `--authentication-policy`.
It keeps the same resource budget to isolate the database-version change.
Binary-cache keys include the TiFlow base/PR SHAs and a trial-specific namespace;
changed source gets a different key, and missing cached executables trigger a rebuild.
This is separate from passed-test caching, which remains disabled.

Before considering promotion, record a real staging build and confirm that
its pending/failed status does not block merging. Promotion requires a
separate reviewed change.

For offline validation of changes to this CI configuration (Python 3 and
`mikefarah/yq` v4 are required), run:

```bash
python3 .ci/test-tiflow-mysql84-job.py
python3 .ci/test-tiflow-mysql84-review.py
```

These check the configuration contracts and exercise the pipeline's shell steps
with stub clients; they do not replace a real DM integration run.

Others are refactoring, comming soon.

## Run after merged

> Refactoring, coming soon.
