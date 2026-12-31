#!/usr/bin/env bash
# Check the declarations in SCM. Kyverno tests cover actual admission.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
git grep -lE 'github-reader|ci\.pingcap\.net/sa-token-containers' -- 'jenkins/jobs/**/*.yaml' 'jenkins/jobs/**/*.yml' |
while IFS= read -r file; do
  [[ "$file" != */pod-test.yaml ]] || { echo "Test Pod must not use reader: $file" >&2; exit 1; }
  yq -o=json '.' "$file" | jq -e --arg file "$file" '
    (.metadata.annotations["ci.pingcap.net/sa-token-containers"] | split(",")) as $names |
    .spec.serviceAccountName == "github-reader" and
    (.spec | has("automountServiceAccountToken") | not) and
    (.spec.volumes // [] | all(.name != "broker-token" and (has("projected") | not))) and
    (if $file == "jenkins/jobs/pingcap/tidb/common/checkout/pod.yaml" then $names == ["checkout"]
     elif ($file | test("/(tidb|tidb-test|enterprise-extensions)/")) then $names == ["golang"]
     else true end) and
    (($file | contains("/tiflash-scripts/") | not) or $names == ["checkout"]) and
    ($names | length > 0 and length == (unique | length)) and
    ($names | all(. != "jnlp" and . != "utils")) and
    ($names - [.spec.containers[].name] == [])
  ' >/dev/null || { echo "Invalid reader declaration in $file" >&2; exit 1; }
done

private=jenkins/jobs/pingcap-inc
for dir in "$private"/tidb/release-8.5/pull_{br_integration_test,check,check2,integration_e2e_test,mysql_test,unit_test_ddlv1} \
           "$private/enterprise-extensions/latest/pr_verify" "$private"/tiflash-scripts/latest/pull_{regression,schrodinger}_test; do
  yq -e '.spec.serviceAccountName == "github-reader"' "$dir/pod.yaml" >/dev/null
done
for job in pull_br_integration_test pull_check2 pull_mysql_test; do
  dir="$private/tidb/release-8.5/$job"
  grep -Fq 'withCiLabels(TEST_POD_TEMPLATE_FILE, REFS)' "$dir/Jenkinsfile"
  yq -e '.spec.serviceAccountName == null' "$dir/pod-test.yaml" >/dev/null
done
for dir in "$private"/tiflash-scripts/latest/pull_{regression,schrodinger}_test; do
  grep -Fq "container('checkout')" "$dir/Jenkinsfile"
  yq -o=json '.' "$dir/pod.yaml" | jq -e '
    any(.spec.containers[]; .name == "checkout" and .securityContext.runAsUser == 1000 and
      .securityContext.runAsGroup == 1000 and any(.env[]; .name == "HOME" and .value == "/tmp"))' >/dev/null
done

# Public TiCSE checkouts and TiFlash submodules need no reader identity.
check_public_checkout() {
  yq -e '.spec.serviceAccountName == null and .spec.serviceAccount == null and
    .spec.automountServiceAccountToken == false and
    .metadata.annotations["ci.pingcap.net/sa-token-containers"] == null' "$1" >/dev/null
  awk -F '\t' -v pod="$1" '
    $1 == "serviceAccount" && $3 == "github-reader" && pod ~ $2 {
      print "Unexpected reader allowlist entry for " pod > "/dev/stderr"
      exit 1
    }
  ' .ci/pod-privilege-policy-allowlist.txt
}
for pod in latest/{merged_build,merged_build_next_gen,merged_unit_test,pull_unit_test,pull_unit_next_gen}/pod.yaml \
           latest/{pull_integration_test,pull_integration_next_gen,pull_integration_next_gen_columnar}/pod-build.yaml \
           release-9.0-beta/{pull_unit_test/pod.yaml,pull_integration_test/pod-build.yaml}; do
  check_public_checkout "jenkins/jobs/pingcap/tiflash/$pod"
done

# TiDB plugin builds and enterprise unit tests use the golang reader.
for job in release-6.5/ghpr_build release-7.1/ghpr_{build,unit_test} latest/merged_unit_test; do
  yq -e '.spec.serviceAccountName == "github-reader"' "jenkins/jobs/pingcap/tidb/$job/pod.yaml" >/dev/null
done

# MySQL matrix agents consume stashes and must not reuse the checkout identity.
for job in latest/{ghpr_mysql_test,pull_mysql_test_next_gen} release-{6.5,7.1,7.5,8.1}/ghpr_mysql_test release-{8.5,9.0-beta}/pull_mysql_test; do
  dir="jenkins/jobs/pingcap/tidb/$job"
  yq -e '.spec.serviceAccountName == "github-reader"' "$dir/pod.yaml" >/dev/null
  sed -n '/MySQL Tests/,$p' "$dir/Jenkinsfile" | grep -F 'withCiLabels(TEST_POD_TEMPLATE_FILE, REFS)' >/dev/null
  grep -Eq '^final TEST_POD_TEMPLATE_FILE = ".*/pod-test.yaml"$' "$dir/Jenkinsfile"
  yq -e '.spec.serviceAccountName == null' "$dir/pod-test.yaml" >/dev/null
done

ticse=jenkins/jobs/tidbcloud/cloud-storage-engine/latest/pull_integration_realcluster_test_next_gen
yq -e '(.presubmits | length) == 1 and
  .presubmits["pingcap/ticse"][0].name == "tidbcloud/cloud-storage-engine/pull_integration_realcluster_test_next_gen" and
  .presubmits["pingcap/ticse"][0].labels.master == "0"' \
  prow-jobs/tidbcloud/cloud-storage-engine/latest-presubmits-next-gen.yaml >/dev/null
check_public_checkout "$ticse/pod-main.yaml"
grep -Fq "container('checkout')" "$ticse/Jenkinsfile"

for job in pull_unit_test pull_unit_test_ddlv1; do
  yq -e '.spec.serviceAccountName == "github-reader"' "jenkins/jobs/pingcap/tidb/release-8.5/$job/pod.yaml" >/dev/null
done

# Only the source checkout may run on a reader. Builds and tests get separate workspaces.
tidb=jenkins/jobs/pingcap/tidb
checkout="$tidb/common/checkout/pod.yaml"
build="$tidb/common/build/pod.yaml"
yq -e '.spec.serviceAccountName == "github-reader" and
  .metadata.annotations["ci.pingcap.net/sa-token-containers"] == "checkout" and
  (.spec.containers | length) == 1 and .spec.containers[0].name == "checkout"' "$checkout" >/dev/null
yq -e '(.spec.containers | map(.name) | sort | join(",")) == "golang,utils"' "$build" >/dev/null
for pod in "$build" "$tidb"/latest/pull_integration_{common,ddl,mysql}_test/pod-test.yaml; do
  yq -e '.spec.serviceAccountName == null and .spec.serviceAccount == null and
    .spec.automountServiceAccountToken == false and
    .metadata.annotations["ci.pingcap.net/sa-token-containers"] == null' "$pod" >/dev/null
done
for job in pull_integration_{common,ddl,mysql}_test; do
  dir="$tidb/latest/$job"
  pipeline="$dir/Jenkinsfile"
  grep -Fxq "final CHECKOUT_POD_TEMPLATE_FILE = \"$checkout\"" "$pipeline"
  grep -Fxq "final BUILD_POD_TEMPLATE_FILE = \"$build\"" "$pipeline"
  grep -Fxq "final TEST_POD_TEMPLATE_FILE = \"$dir/pod-test.yaml\"" "$pipeline"
  grep -Eq '^    agent none$' "$pipeline"
  agents=$(sed -n 's/.*withCiLabels(\([^,]*\),.*/\1/p' "$pipeline")
  [[ "$agents" == $'CHECKOUT_POD_TEMPLATE_FILE\nBUILD_POD_TEMPLATE_FILE\nTEST_POD_TEMPLATE_FILE' ]] ||
    { echo "Invalid checkout/build/test split in $pipeline" >&2; exit 1; }
  awk '
    /withCiLabels\(/ { agent++ }
    /component\.checkout\(/ { if (agent != 1) exit 1; checkout++ }
    /prow\.checkoutRefsWithCacheLock\(/ { if (agent != 2) exit 1; build++ }
    /stash name: .*tidb-test-source/ { if (agent != 1) exit 1; source++ }
    /unstash .*tidb-test-source/ { if (agent != 2) exit 1; restore++ }
    /defaultContainer .*checkout/ { if (agent != 1) exit 1; reader++ }
    agent == 1 && /(^|[[:space:]])(sh|cache)[ (]/ { exit 1 }
    END { if (checkout != 1 || reader != 1 || source != 1 || build != 1 || restore != 1) exit 1 }
  ' "$pipeline" || { echo "Invalid reader stage in $pipeline" >&2; exit 1; }
done

# PR and merged jobs prepare tidb-test once. Every matrix uses an ordinary Pod.
for pipeline in "$tidb"/*/*/Jenkinsfile; do
  grep -Fiq 'PingCAP-QE/tidb-test.git' "$pipeline" || continue
  dir=${pipeline%/*}
  # The standalone checkout jobs are covered above.
  case "$dir" in
    "$tidb"/*/pull_integration_nodejs_test|"$tidb"/latest/pull_integration_common_test|"$tidb"/latest/pull_integration_ddl_test|"$tidb"/latest/pull_integration_mysql_test) continue ;;
  esac
  yq -e '.spec.serviceAccountName == "github-reader"' "$dir/pod.yaml" >/dev/null
  if [[ "$dir" == */pull_mysql_client_test* ]]; then
    grep -Fq "container('mysql-client-test')" "$pipeline"
    continue
  fi
  yq -e '.spec.serviceAccountName == null and .spec.serviceAccount == null and
    .metadata.annotations["ci.pingcap.net/sa-token-containers"] == null' "$dir/pod-test.yaml" >/dev/null
  template_dir=$dir
  if grep -Fq 'final BRANCH_ALIAS =' "$pipeline"; then
    template_dir="jenkins/jobs/\${GIT_FULL_REPO_NAME}/\${BRANCH_ALIAS}/\${JOB_BASE_NAME}"
  fi
  grep -Fq "final POD_TEMPLATE_FILE = \"$template_dir/pod.yaml\"" "$pipeline"
  grep -Fq "final TEST_POD_TEMPLATE_FILE = \"$template_dir/pod-test.yaml\"" "$pipeline"
  awk '
    /matrix *\{/ { matrices++ }
    /withCiLabels\(POD_TEMPLATE_FILE,/ { if (matrices) exit 1; main++ }
    /withCiLabels\(TEST_POD_TEMPLATE_FILE,/ { if (!matrices) exit 1; tests++ }
    END { if (main != 1 || !matrices || tests != matrices) exit 1 }
  ' "$pipeline" || { echo "Invalid matrix template in $pipeline" >&2; exit 1; }
done

# Keep the reader off root Node.js workers and outside the TiKV namespace.
for pipeline in "$tidb"/*/pull_integration_nodejs_test/Jenkinsfile jenkins/jobs/tikv/tikv/*/pull_integration_test/Jenkinsfile; do
  grep -Fiq 'PingCAP-QE/tidb-test.git' "$pipeline" || continue
  if [[ "$pipeline" == jenkins/jobs/tikv/* ]]; then
    grep -Fq "namespace 'jenkins-tidb'" "$pipeline"
  else
    yq -e '.spec.serviceAccountName == null and .spec.serviceAccount == null' "${pipeline%/*}/pod.yaml" >/dev/null
  fi
  grep -Fxq "final CHECKOUT_POD_TEMPLATE_FILE = \"$checkout\"" "$pipeline"
  awk '
    /stage[(]/ { reader = /Checkout tidb-test/ }
    reader && /skipDefaultCheckout[(][)]/ { skip++ }
    /withCiLabels[(]CHECKOUT_POD_TEMPLATE_FILE,/ { if (!reader) exit 1; pods++ }
    /defaultContainer .*checkout/ { if (!reader) exit 1; containers++ }
    /component[.]checkout.*PingCAP-QE\/tidb-test[.]git/ { if (!reader) exit 1; fetches++ }
    /stash name: .*tidb-test-source.*excludes: .*git/ { if (!reader) exit 1; sources++ }
    /unstash .*tidb-test-source/ { if (reader) exit 1; restores++ }
    reader && /cache[(]|checkoutRefs|unstash|[[:space:]]sh[ (]/ { exit 1 }
    END { if (skip != 1 || pods != 1 || containers != 1 || fetches != 1 || sources != 1 || restores != 1) exit 1 }
  ' "$pipeline" || { echo "Invalid private peer checkout in $pipeline" >&2; exit 1; }
done

# Match the 8.5 build and unit templates. Public checks do not need the reader.
for job in release-8.1/ghpr_{build,unit_test} release-9.0-beta/pull_{build,unit_test}; do
  yq -e '.spec.serviceAccountName == "github-reader"' "$tidb/$job/pod.yaml" >/dev/null
  grep -Fq 'prow.checkoutRefsWithCacheLock(REFS, 5, true)' "$tidb/$job/Jenkinsfile"
done
for job in release-8.1/ghpr_check release-9.0-beta/pull_{check,unit_test_ddlv1}; do
  yq -e '.spec.serviceAccountName == null' "$tidb/$job/pod.yaml" >/dev/null
  grep -Fq 'prow.checkoutRefsWithCacheLock(REFS)' "$tidb/$job/Jenkinsfile"
done

# Only the first agent checks out the private tidb-test repository.
repo=jenkins/jobs/pingcap-qe/tidb-test
for pipeline in "$repo"/*/*/Jenkinsfile; do
  template=pod.yaml
  if grep -Fq 'container("utils")' "$pipeline"; then template="pod-utils.yaml"; fi
  checkout="$repo/common/checkout/$template"
  grep -Fxq "final CHECKOUT_POD_TEMPLATE_FILE = \"$checkout\"" "$pipeline"
  yq -e '.spec.serviceAccountName == "github-reader"' "$checkout" >/dev/null
  agents=$(sed -n 's/.*withCiLabels(\([^,]*\),.*/\1/p' "$pipeline")
  expected=CHECKOUT_POD_TEMPLATE_FILE
  if [[ "$pipeline" != */ghpr_build/Jenkinsfile ]]; then
    expected+=$'\nPOD_TEMPLATE_FILE'
    yq -e '.spec.serviceAccountName == null and .spec.serviceAccount == null' "$(dirname "$pipeline")/pod.yaml" >/dev/null
  fi
  [[ "$agents" == "$expected" ]] || { echo "Invalid checkout/test split in $pipeline" >&2; exit 1; }
done

# TiProxy builds PR code in golang. Only the private dependency checkout needs a token.
connector=jenkins/jobs/pingcap/tiproxy/latest/pull_mysql_connector_test
yq -e '.spec.serviceAccountName == "github-reader" and
  .metadata.annotations["ci.pingcap.net/sa-token-containers"] == "checkout"' "$connector/pod.yaml" >/dev/null
grep -Fq "defaultContainer 'golang'" "$connector/Jenkinsfile"
grep -F -A1 "container('checkout')" "$connector/Jenkinsfile" | grep -Fq "component.checkoutV2('git@github.com:PingCAP-QE/tidb-test.git'"

# TiProxy matrix jobs build Go on the main agent and run each test on its own ordinary Pod.
tiproxy=jenkins/jobs/pingcap/tiproxy
checkout="$tiproxy/common/checkout/pod.yaml"
# Only the two exact TiProxy checkout paths may receive a reader grant.
diff -u <(awk -F '\t' -v shared="$checkout" -v single="$connector/pod.yaml" '
  $1 == "serviceAccount" && $3 == "github-reader" &&
    (shared ~ $2 || single ~ $2 || $2 ~ /tiproxy/) { print $2 }
' .ci/pod-privilege-policy-allowlist.txt | LC_ALL=C sort) - <<'EOF'
^jenkins/jobs/pingcap/tiproxy/common/checkout/pod\.yaml$
^jenkins/jobs/pingcap/tiproxy/latest/pull_mysql_connector_test/pod\.yaml$
EOF
for pipeline in "$tiproxy"/latest/*/Jenkinsfile; do
  grep -Eq 'matrix *\{' "$pipeline" || continue
  grep -Fq 'PingCAP-QE/tidb-test.git' "$pipeline" || continue
  dir=${pipeline%/*}
  grep -Fxq "final CHECKOUT_POD_TEMPLATE_FILE = \"$checkout\"" "$pipeline"
  grep -Fxq "final POD_TEMPLATE_FILE = \"$dir/pod.yaml\"" "$pipeline"
  yq -e '.spec.serviceAccountName == null and .spec.serviceAccount == null and
    .metadata.annotations["ci.pingcap.net/sa-token-containers"] == null' "$dir/pod.yaml" >/dev/null
  awk -v build="defaultContainer 'golang'" '
    !matrices && index($0, build) { goBuild++ }
    /matrix *\{/ { matrices++ }
    /withCiLabels\(CHECKOUT_POD_TEMPLATE_FILE,/ { if (matrices) exit 1; main++ }
    /withCiLabels\(POD_TEMPLATE_FILE,/ { if (!matrices) exit 1; tests++ }
    END { if (main != 1 || goBuild != 1 || tests != matrices) exit 1 }
  ' "$pipeline" || { echo "Invalid TiProxy agent split in $pipeline" >&2; exit 1; }
  grep -F -A1 "container('checkout')" "$pipeline" | grep -Fq 'component.checkoutV2('
done
yq -e '.spec.serviceAccountName == "github-reader" and
  .metadata.annotations["ci.pingcap.net/sa-token-containers"] == "checkout"' "$checkout" >/dev/null
