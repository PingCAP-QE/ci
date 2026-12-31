#!/usr/bin/env bash
set -euo pipefail

# keep curl auth/header arrays always initialized for safe expansion
CURL_AUTH=()
CURL_HEADERS=()

usage() {
    cat <<'USAGE'
Replay Jenkins pipeline scripts from historical builds.

Single script replay:
  .ci/replay-jenkins-build.sh --script-file jenkins/jobs/<org>/<repo>/<branch>/<job>/Jenkinsfile --build-url https://jenkins/job/.../1234 --wait

Auto replay pipelines with changed scripts or pod templates in current PR/worktree:
  .ci/replay-jenkins-build.sh --auto-changed --base-sha <base_sha> --head-sha <head_sha> --wait

Options:
  --script-file <path>     Jenkinsfile to replay.
  --build-url <url>        Historical build URL used as replay source.
  --job-url <url>          Jenkins job URL. Used with --selector to choose historical build.
  --selector <name>        Build selector under job URL. Default: lastSuccessfulBuild.
  --auto-changed           Replay changed job-folder Jenkinsfiles
                           and Jenkinsfiles with changed sibling pod.yaml or
                           pod-<purpose>.yaml files, from git diff.
                           A change under libraries/<name>/ also replays the jobs
                           listed in .ci/replay-library-jobs.txt, with
                           @Library('<name>') pinned to the head revision: a
                           replay replaces the pipeline script only, so without
                           the pin it would still load the library from main and
                           prove nothing about the change.
  --library-version <name=ref>
                           Pin library <name> to <ref> (repeatable). Derived from
                           the diff in --auto-changed mode.
  --library-jobs-file <path>
                           Jobs replayed for a library change.
                           Default: .ci/replay-library-jobs.txt
  --dump-script <path>     Write the script that would be submitted (after pod
                           yaml inlining and library pinning) to <path>.
  --base-sha <sha>         Base branch SHA for --auto-changed (diff from the merge base).
  --head-sha <sha>         Head SHA for --auto-changed.
  --jenkins-url <url>      Jenkins root URL. Default: $JENKINS_URL or https://prow.tidb.net/jenkins.
  --route-by-prow-master  Select Jenkins URL and credentials per job from its Prow labels.master.
  --wait                   Wait for replay build to finish.
  --timeout <seconds>      Max wait seconds for queue/build completion. Default: 3600.
  --poll-interval <sec>    Poll interval in seconds. Default: 15.
  --max-replays <count>    Sample larger change sets up to this limit. Default: 20.
  --parallel <count>       Max concurrent replays in --auto-changed mode. Default: 1.
  --fast-fail              Exit with failure as soon as one replay fails, instead
                           of waiting for all of them.
  --strict-prow-jobs       Fail when a changed job has no Prow definition, instead
                           of skipping it. Jobs without a Prow definition cannot be
                           routed to a Jenkins master, so they are skipped by
                           default (with --route-by-prow-master).
  --skip-unknown-prow-jobs Explicitly skip jobs that Prow does not manage
                           (default).
  --no-inline-pod-yaml     Keep yamlFile in replay script (default: inline local pod yaml).
  --verbose                Print detailed mapping and resolution logs.
  --dry-run                Print actions only.
  -h, --help               Show this help.

Notes:
  A replay is a new build of the same job with the same JOB_SPEC, so a cache keyed
  on the build context (e.g. the shared library's matrixCache) would hit the
  original build's entries and skip every stage that already passed. Jenkins records
  a ReplayCause on replayed builds; the shared library bypasses the matrix cache for
  them, so replayed pipelines run every stage. No extra parameter is needed or
  supported: run2() at submit time only takes replacement loaded scripts.

Environment:
  JENKINS_URL              Jenkins root URL fallback.
  JENKINS_USER             Jenkins username (required for replay submit).
  JENKINS_TOKEN            Jenkins API token/password paired with JENKINS_USER.
  JENKINS_MASTER_0_URL/USER/TOKEN  Jenkins credentials for Prow master "0".
  JENKINS_MASTER_1_URL/USER/TOKEN  Jenkins credentials for Prow master "1".
USAGE
}

log() {
    printf '[%s] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >&2
}

vlog() {
    if [[ "${VERBOSE:-false}" == "true" ]]; then
        log "$*"
    fi
}

fatal() {
    printf 'ERROR: %s\n' "$*" >&2
    exit 1
}

require_bin() {
    local bin="$1"
    command -v "$bin" >/dev/null 2>&1 || fatal "missing required command: ${bin}"
}

trim_trailing_slash() {
    local s="$1"
    while [[ "$s" == */ ]]; do
        s="${s%/}"
    done
    printf '%s' "$s"
}

script_to_job_path() {
    local script_file="$1"
    local rel="${script_file#./}"
    local job_file_re='^jenkins/jobs/([^/]+)/([^/]+)/([^/]+)/([^/]+)/Jenkinsfile$'
    [[ "$rel" =~ $job_file_re ]] || fatal "unexpected Jenkinsfile path: ${script_file}"

    local org="${BASH_REMATCH[1]}"
    local repo="${BASH_REMATCH[2]}"
    local branch="${BASH_REMATCH[3]}"
    local job="${BASH_REMATCH[4]}"
    local job_path="job/${org}/job/${repo}"
    if [[ "$branch" != "latest" ]]; then
        job_path+="/job/${branch}"
    fi
    job_path+="/job/${job}"

    printf '%s' "$job_path"
}

route_jenkins_for_script() {
    local script_file="$1"
    local rel="${script_file#./}"
    local job_path job_name org repo config_dir file master masters values="" definitions=""
    job_path="$(script_to_job_path "$script_file")" || return 1
    job_name="${job_path#job/}"
    job_name="$(printf '%s' "$job_name" | sed 's#/job/#/#g')"
    org="${rel#jenkins/jobs/}"
    repo="${org#*/}"
    org="${org%%/*}"
    repo="${repo%%/*}"
    config_dir="prow-jobs/${org}/${repo}"
    # TiCSE moved its Prow config but kept the Jenkins job and its history.
    if [[ "$job_name" == "tidbcloud/cloud-storage-engine/pull_integration_realcluster_test_next_gen" &&
          -f "prow-jobs/pingcap/ticse/latest-presubmits-next-gen.yaml" ]]; then
        config_dir="prow-jobs/pingcap/ticse"
    fi
    if [[ ! -d "$config_dir" ]]; then
        if [[ "$SKIP_UNKNOWN_PROWS" == "true" ]]; then
            log "skip replay (Prow config directory not found for ${job_name}: ${config_dir})"
            return 3
        fi
        fatal "Prow config directory not found for ${job_name}: ${config_dir}"
    fi

    # A job may appear in multiple Prow files, but all definitions must agree.
    while IFS= read -r file; do
        masters="$(REPLAY_JOB_NAME="$job_name" yq -r --yaml-fix-merge-anchor-to-spec=true \
            '.. | select(.name? == strenv(REPLAY_JOB_NAME) and .agent? == "jenkins") | .labels.master // "(missing)"' "$file")" || return 1
        [[ -n "$masters" ]] || continue
        while IFS= read -r master; do
            values+="${master}"$'\n'
            definitions+="${file}: ${master}"$'\n'
        done <<< "$masters"
    done < <(find "$config_dir" -type f \( -name '*.yaml' -o -name '*.yml' \))
    values="$(printf '%s' "$values" | sort -u)"
    if [[ -z "$values" ]]; then
        if [[ "$SKIP_UNKNOWN_PROWS" == "true" ]]; then
            log "skip replay (no Jenkins Prow job definition found for ${job_name} in ${config_dir})"
            return 3
        fi
        fatal "no Jenkins Prow job definition found for ${job_name} in ${config_dir}"
    fi
    [[ "$values" != *$'\n'* ]] || fatal "conflicting Prow labels.master for ${job_name}: ${definitions%$'\n'}"
    [[ "$values" != "(missing)" ]] || fatal "missing Prow labels.master for ${job_name} in ${definitions%$'\n'}"

    case "$values" in
        0)
            JENKINS_URL="${JENKINS_MASTER_0_URL:-}"
            JENKINS_USER="${JENKINS_MASTER_0_USER:-}"
            JENKINS_TOKEN="${JENKINS_MASTER_0_TOKEN:-}"
            ;;
        1)
            JENKINS_URL="${JENKINS_MASTER_1_URL:-}"
            JENKINS_USER="${JENKINS_MASTER_1_USER:-}"
            JENKINS_TOKEN="${JENKINS_MASTER_1_TOKEN:-}"
            ;;
        *)
            fatal "unsupported Prow labels.master '${values}' for ${job_name}"
            ;;
    esac
    [[ -n "$JENKINS_URL" ]] || fatal "JENKINS_MASTER_${values}_URL is required for ${job_name}; set it for Prow master ${values}"
    if [[ "$DRY_RUN" != "true" ]]; then
        [[ -n "$JENKINS_USER" && -n "$JENKINS_TOKEN" ]] || \
            fatal "JENKINS_MASTER_${values}_USER and JENKINS_MASTER_${values}_TOKEN are required for ${job_name}"
    fi
    JENKINS_URL="$(trim_trailing_slash "$JENKINS_URL")"
    log "route ${job_name}: Prow master=${values} -> ${JENKINS_URL}"
}

resolve_pod_template_file() {
    local pod_file="$(dirname "$1")/pod.yaml"
    [[ -f "$pod_file" ]] || return 1
    printf '%s' "$pod_file"
}

# Print the repo-relative pod templates the replayed script would hand to
# Jenkins, so the policy inspects the YAML Jenkins will actually read rather
# than only the files that happen to sit beside the Jenkinsfile.
#
# `yamlFile VAR`, `yaml VAR` and `yaml pod_label.withCiLabels(VAR, ...)` are the
# shapes the job folders use, and each resolves through a `final/def VAR =
# '<path>'` declaration. Anything else — a literal `yaml """..."""`, a computed
# spec, a `podTemplate(...)`/`containerTemplate(...)` DSL spec that names no
# template file — cannot be validated, and a reference that does not resolve to a
# `jenkins/jobs/.../pod*.yaml` file is either a mistake or an attempt to get an
# unchecked template onto a credentialed build.
#
# On a reference it cannot validate the function explains why on stderr and
# returns 1; the caller turns that into a hard failure.
collect_referenced_pod_files() {
    local script_file="$1"
    local dir
    dir="$(dirname "$script_file")"

    local decl_re="^[[:space:]]*(final|def)[[:space:]]+([A-Za-z_][A-Za-z0-9_]*)[[:space:]]*=[[:space:]]*[\"']([^\"']+\.ya?ml)[\"'][[:space:]]*\$"
    # Match anywhere on the line: a PR can write `kubernetes { yamlFile POD }`
    # on a single line, and the fence has to see that too. Only full-line `//`
    # comments are skipped.
    # Both call styles are accepted: `yaml VAR` and `yaml(VAR)`, likewise for
    # `yamlFile`. Anything else that mentions a pod spec — a string literal, a
    # computed value — is refused below, so the parentheses form cannot be used to
    # slip an unchecked spec past the fence.
    local yamlfile_re="yamlFile[[:space:]]*\(?[[:space:]]*([A-Za-z_][A-Za-z0-9_]*)"
    local cilabels_re="yaml[[:space:]]*\(?[[:space:]]*pod_label\.withCiLabels\([[:space:]]*([A-Za-z_][A-Za-z0-9_]*)"
    local yamlvar_re="yaml[[:space:]]*\(?[[:space:]]*([A-Za-z_][A-Za-z0-9_]*)[[:space:]]*\)?[[:space:]]*(#.*)?\$"
    # Every mention of `yaml`/`yamlFile` that is not one of the three accepted
    # forms above is refused, whatever punctuation follows the token: Groovy
    # accepts a string literal directly after a command expression
    # (println'x' is valid), so matching "token followed by ( / space / colon"
    # left a way to write an inline spec that no pattern describes. A file name
    # such as `pod.yaml` must not match, hence the exclusion of a leading `.`.
    local token_re="(^|[^A-Za-z0-9_.])(yaml|yamlFile)"
    # The Kubernetes plugin also builds the agent pod spec from its own Groovy
    # DSL — `podTemplate(containers: [containerTemplate(...)], volumes:
    # [hostPathVolume(...)], serviceAccount: '...')` — which mentions neither
    # `yaml` nor `yamlFile`, so the token check above never sees it: no line
    # matches, the fail-closed branch never fires, this function prints nothing
    # and returns 0, and `enforce_pod_policy` then checks nothing or only the
    # clean `pod*.yaml` siblings while Jenkins schedules the DSL-built pod.
    # Refuse any mention of that DSL: a pod spec the fence cannot resolve to a
    # `jenkins/jobs/.../pod*.yaml` file must not be replayed. A leading `.` is
    # allowed here, unlike for `yaml` — `pod.yaml` never ends in these names,
    # while `this.podTemplate(...)` is the same DSL call.
    local dsl_token_re="(^|[^A-Za-z0-9_])(podTemplate|containerTemplate)"

    local -a decl_vars=()
    local -a decl_paths=()
    local line
    while IFS= read -r line; do
        if [[ "$line" =~ $decl_re ]]; then
            decl_vars+=("${BASH_REMATCH[2]}")
            decl_paths+=("${BASH_REMATCH[3]}")
        fi
    done < "$script_file"

    local i want path candidate rel trimmed
    while IFS= read -r line; do
        trimmed="${line#"${line%%[![:space:]]*}"}"
        case "${trimmed}" in
            "//"*) continue ;;
        esac
        # A line declares the agent pod spec at most once. Two references let a
        # decoy get a clean sibling validated while the spec Jenkins uses is the
        # other one, so refuse the line instead of picking the first match.
        local token_count
        token_count=$(printf '%s' "$line" | grep -oE "$token_re" | wc -l | tr -d ' ')
        if [[ "${token_count:-0}" -gt 1 ]]; then
            echo "${script_file}: agent pod spec is declared more than once on one line ('$(printf '%s' "$line" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')'); the pod-policy fence cannot validate it" >&2
            return 1
        fi

        # Fail closed on the plugin DSL as well: `podTemplate`/`containerTemplate`
        # carry the spec itself, so there is no template file to validate and no
        # `yaml` token that would trip the checks below.
        if printf '%s' "$line" | grep -qE "$dsl_token_re"; then
            echo "${script_file}: agent pod spec is built with the Kubernetes plugin DSL ('$(printf '%s' "$line" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')'); the pod-policy fence cannot validate it, so declare the spec as a 'jenkins/jobs/.../pod*.yaml' template and reference it with yamlFile" >&2
            return 1
        fi

        local var=""
        if [[ "$line" =~ $yamlfile_re ]]; then
            var="${BASH_REMATCH[1]}"
        elif [[ "$line" =~ $cilabels_re ]]; then
            var="${BASH_REMATCH[1]}"
        elif [[ "$line" =~ $yamlvar_re ]]; then
            var="${BASH_REMATCH[1]}"
        fi

        # Fail closed. A line that mentions `yaml`/`yamlFile` but matched none of
        # the accepted forms carries a spec this fence cannot resolve — an inline
        # literal, a file path, the named-argument form — so refuse the line
        # instead of skipping it.
        if [[ -z "$var" ]] && printf '%s' "$line" | grep -qE "$token_re"; then
            echo "${script_file}: agent pod spec is not a reference to a pod template file ('$(printf '%s' "$line" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')'); the pod-policy fence cannot validate it" >&2
            return 1
        fi
        [[ -n "$var" ]] || continue

        path=""
        for (( i = 0; i < ${#decl_vars[@]}; i++ )); do
            if [[ "${decl_vars[$i]}" == "$var" ]]; then
                path="${decl_paths[$i]}"
                break
            fi
        done
        if [[ -z "$path" ]]; then
            echo "${script_file}: uses '${var}' as its agent pod template but does not declare it; the pod-policy fence cannot validate it" >&2
            return 1
        fi

        if [[ "$path" == *'$'* ]]; then
            candidate="${dir}/${path##*/}"
        elif [[ "$path" == jenkins/* ]]; then
            candidate="$path"
        else
            candidate="${dir}/${path}"
        fi
        if [[ ! -f "$candidate" ]]; then
            echo "${script_file}: agent pod template '${var}' resolves to '${candidate}', which does not exist; the pod-policy fence cannot validate it" >&2
            return 1
        fi
        rel="${candidate#./}"
        if [[ "$rel" == "$PWD"/* ]]; then
            rel="${rel#"$PWD"/}"
        fi
        if [[ ! "$rel" =~ ^jenkins/jobs/[^/]+/[^/]+/[^/]+/[^/]+/[^/]+\.ya?ml$ ]]; then
            echo "${script_file}: agent pod template '${var}' resolves to '${rel}', which is outside a jenkins/jobs job folder; the pod-policy fence can only validate files there" >&2
            return 1
        fi
        printf '%s\n' "$rel"
    done < "$script_file"
}

# Replay hands a PR-authored Pod template to Jenkins with CI credentials, so the
# template must pass the same policy as a committed one before anything is
# scheduled. Every `pod*.yaml` beside the Jenkinsfile is checked, because the
# pipeline may declare more than one template and a replay could reference any
# of them; the templates the script declares are resolved and checked as well,
# so a reference outside the sibling set cannot dodge the check.
enforce_pod_policy() {
    local script_file="$1"
    REPLAY_READER=false
    local dir
    dir="$(dirname "$script_file")"

    local -a pod_files=()
    local pod_file
    while IFS= read -r pod_file; do
        [[ -n "$pod_file" ]] && pod_files+=("$pod_file")
    done < <(find "$dir" -maxdepth 1 -type f -name 'pod*.yaml' | LC_ALL=C sort)

    local refs_file
    refs_file="$(mktemp)"
    local rc=0
    collect_referenced_pod_files "$script_file" > "$refs_file" || rc=$?
    if [[ "$rc" -ne 0 ]]; then
        rm -f "$refs_file"
        fatal "refusing to replay ${script_file}: its agent pod template cannot be validated by the pod-policy fence"
    fi

    local line ref seen
    while IFS= read -r line; do
        [[ -n "$line" ]] || continue
        seen=false
        for pod_file in "${pod_files[@]+"${pod_files[@]}"}"; do
            if [[ "${pod_file#./}" == "${line#./}" ]]; then
                seen=true
                break
            fi
        done
        [[ "$seen" == "true" ]] || pod_files+=("$line")
    done < "$refs_file"
    rm -f "$refs_file"

    if (( ${#pod_files[@]} == 0 )); then
        return 0
    fi

    # The policy keys on repo-relative `jenkins/jobs/...` paths, so normalise
    # before handing the files over.
    local -a rel_paths=()
    local rel
    for pod_file in "${pod_files[@]}"; do
        rel="${pod_file#./}"
        if [[ "$rel" == "$PWD"/* ]]; then
            rel="${rel#"$PWD"/}"
        fi
        rel_paths+=("$rel")
    done

    local script_dir
    script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

    # The fence must not be the code it is supposed to guard: this script runs
    # from the pull request checkout, so a PR can weaken .ci/ together with its
    # pod templates. Take the policy scripts and the allowlist from the reviewed
    # base revision; only local runs without a base commit fall back to the
    # checkout, where the Prow self-mod guard covers those files.
    local policy_dir
    policy_dir="$(mktemp -d)"
    local base="${PULL_BASE_SHA:-}"
    local from_base=true
    if [[ -z "${base}" ]] || ! git -C "${PWD}" cat-file -e "${base}^{commit}" 2>/dev/null; then
        from_base=false
    else
        local policy_file
        for policy_file in verify-pod-privilege-policy.sh verify-k8s-pod-yaml.sh pod-privilege-policy-allowlist.txt; do
            if ! git -C "${PWD}" show "${base}:.ci/${policy_file}" > "${policy_dir}/${policy_file}" 2>/dev/null; then
                from_base=false
                break
            fi
        done
    fi
    if [[ "${from_base}" != "true" ]]; then
        # Falling back to the checkout would hand the policy to the code it
        # guards. Local runs opt in explicitly; CI always has a base revision.
        if [[ "${CI_ALLOW_UNFENCED_POD_POLICY:-}" != "1" ]]; then
            rm -rf "${policy_dir}"
            fatal "cannot read the pod policy from the base revision ${base:-<unset>}; refusing to replay (set CI_ALLOW_UNFENCED_POD_POLICY=1 for a local run)"
        fi
        vlog "base revision has no .ci policy files; using the checkout copies (explicitly allowed)"
        cp "${script_dir}/verify-pod-privilege-policy.sh" "${policy_dir}/"
        cp "${script_dir}/verify-k8s-pod-yaml.sh" "${policy_dir}/"
        cp "${script_dir}/pod-privilege-policy-allowlist.txt" "${policy_dir}/"
    fi

    vlog "checking pod policy for ${#rel_paths[@]} template(s) under ${dir}"
    # A PR-authored template is not a reviewed main template. Do not carry
    # the production reader grant into Replay.
    awk -F '\t' '$1 != "serviceAccount" || $3 != "github-reader"' \
        "${policy_dir}/pod-privilege-policy-allowlist.txt" > "${policy_dir}/replay-allowlist.txt" ||
        fatal "cannot prepare replay policy"
    local policy_rc=0 allowlist="${policy_dir}/replay-allowlist.txt"
    # Only the automatic preflight may classify an approved production reader.
    # Validate its entire template against the base policy, then exclude it.
    if [[ "${2:-}" == preflight ]]; then
        local accounts
        accounts="$(yq e 'explode(.) | .spec | .serviceAccountName, .serviceAccount' "${rel_paths[@]}")" ||
            fatal "cannot resolve service accounts for ${script_file}"
        if grep -qx github-reader <<<"$accounts"; then
            REPLAY_READER=true
            allowlist="${policy_dir}/pod-privilege-policy-allowlist.txt"
        fi
    fi
    bash "${policy_dir}/verify-pod-privilege-policy.sh" \
        --allowlist "$allowlist" "${rel_paths[@]}" || policy_rc=1
    if [[ "${policy_rc}" -eq 0 ]]; then
        sh "${policy_dir}/verify-k8s-pod-yaml.sh" "${rel_paths[@]}" || policy_rc=1
    fi
    rm -rf "${policy_dir}"
    if [[ "${policy_rc}" -ne 0 ]]; then
        fatal "pod templates under ${dir} violate the pod privilege policy or failed structural validation; refusing to replay"
    fi
}

build_inline_script_with_pod_yaml() {
    local script_file="$1"
    local pod_template_file="$2"
    local out_file="$3"

    # Collect pod template variable declarations (final/def VAR = '<job pod path>') from the
    # pipeline script, mapping each variable to its declared pod yaml. This handles pipelines that use
    # more than one pod template (e.g. tiflash pull_integration_test uses POD_TEMPLATE_FILE for the
    # build phase and POD_INTEGRATIONTEST_TEMPLATE_FILE for the integration-test phase).
    # Regexes are stored in variables for bash 3.2 compatibility with [[ =~ ]].
    local decl_re="^[[:space:]]*(final|def)[[:space:]]+([A-Za-z_][A-Za-z0-9_]*)[[:space:]]*=[[:space:]]*[\"']([^\"']+\.yaml)[\"'][[:space:]]*$"
    local pod_name_re='^(pod|pod-[^/]+)\.yaml$'
    local yaml_file_re="(^|[^A-Za-z0-9_])yamlFile[[:space:]]+([A-Za-z_][A-Za-z0-9_]*)[[:space:]]*(#.*)?$"
    local with_ci_labels_re="(.*)yaml[[:space:]]+pod_label\.withCiLabels\([[:space:]]*([A-Za-z_][A-Za-z0-9_]*)[[:space:]]*,[[:space:]]*(.*)\)([[:space:]]*#.*)?[[:space:]]*$"
    local -a pod_vars=()
    local -a pod_b64s=()
    local decl_line var path pod_file
    while IFS= read -r decl_line; do
        if [[ "$decl_line" =~ $decl_re ]]; then
            var="${BASH_REMATCH[2]}"
            path="${BASH_REMATCH[3]}"
            pod_file=""
            if [[ "${path##*/}" =~ $pod_name_re ]] &&
                [[ -f "$(dirname "$script_file")/${path##*/}" ]]; then
                # Resolve interpolated paths through the pod file beside the Jenkinsfile.
                pod_file="$(dirname "$script_file")/${path##*/}"
            fi
            if [[ -n "$pod_file" ]]; then
                pod_vars+=("$var")
                pod_b64s+=("$(base64 < "$pod_file" | tr -d '\n')")
            fi
        fi
    done < "$script_file"

    # Handle a single pod.yaml when its path variable is declared elsewhere.
    local fallback_b64=""
    if (( ${#pod_vars[@]} == 0 && ${#pod_template_file} > 0 )); then
        fallback_b64="$(base64 < "$pod_template_file" | tr -d '\n')"
    fi

    pod_var_b64() {
        local v="$1" i n="${#pod_vars[@]}"
        for (( i = 0; i < n; i++ )); do
            if [[ "${pod_vars[$i]}" == "$v" ]]; then
                printf '%s' "${pod_b64s[$i]}"
                return 0
            fi
        done
        return 1
    }

    local found=0
    : > "$out_file"
    local -a out_lines=()
    local -a preludes=()
    local -a prelude_vars=()
    local line out_line b64 prefix comment repl pvar

    prelude_declared() {
        local v="$1" i n="${#prelude_vars[@]}"
        for (( i = 0; i < n; i++ )); do
            [[ "${prelude_vars[$i]}" == "$v" ]] && return 0
        done
        return 1
    }
    append_prelude() {
        local v="$1" b="$2"
        if ! prelude_declared "$v"; then
            prelude_vars+=("$v")
            preludes+=("final ${v} = new String(java.util.Base64.decoder.decode(\"${b}\"), 'UTF-8')")
        fi
    }
    while IFS= read -r line; do
        out_line="$line"
        # Declarative form before ci-label migration (allow trailing inline comments).
        if [[ "$line" =~ $yaml_file_re ]]; then
            var="${BASH_REMATCH[2]}"
            b64="$(pod_var_b64 "$var" || true)"
            if [[ -z "$b64" && -n "$fallback_b64" && "$var" == "POD_TEMPLATE_FILE" && "$found" == "0" ]]; then
                b64="$fallback_b64"
            fi
            if [[ -n "$b64" ]]; then
                pvar="_REPLAY_POD_${var}"
                out_line="${line/yamlFile ${var}/yaml ${pvar}}"
                append_prelude "$pvar" "$b64"
                found=1
            fi
        # Declarative form after ci-label migration (allow trailing inline comments).
        elif [[ "$line" =~ $with_ci_labels_re ]]; then
            var="${BASH_REMATCH[2]}"
            b64="$(pod_var_b64 "$var" || true)"
            if [[ -z "$b64" && -n "$fallback_b64" && "$var" == "POD_TEMPLATE_FILE" && "$found" == "0" ]]; then
                b64="$fallback_b64"
            fi
            if [[ -n "$b64" ]]; then
                prefix="${BASH_REMATCH[1]}"
                comment="${BASH_REMATCH[4]}"
                pvar="_REPLAY_POD_${var}"
                out_line="${prefix}yaml ${pvar}"
                append_prelude "$pvar" "$b64"
                [[ -n "$comment" ]] && out_line+=" ${comment}"
                found=1
            fi
        fi
        out_lines+=("$out_line")
    done < "$script_file"

    if (( found == 0 )); then
        rm -f "$out_file"
        return 2
    fi

    # Insert prelude declarations before the first `pipeline {` line so the
    # decoded pod yaml becomes a plain script variable instead of an inline
    # method expression inside the declarative agent. The declarative pipeline
    # sandbox rejects method calls (e.g. Base64/`'UTF-8'`) evaluated in the
    # agent `yaml` field ("No such property: UTF"), while a top-level `final`
    # assignment runs in the normal script context.
    local -a final_lines=()
    local line2 pl inserted=0
    for line2 in "${out_lines[@]}"; do
        if [[ "$inserted" == "0" && "$line2" =~ ^pipeline[[:space:]]*\{ ]]; then
            for pl in "${preludes[@]}"; do
                final_lines+=("$pl")
            done
            inserted=1
        fi
        final_lines+=("$line2")
    done
    printf '%s\n' "${final_lines[@]}" > "$out_file"
    return 0
}

prepare_script_for_replay() {
    local script_file="$1"
    REPLAY_SCRIPT_EFFECTIVE="$script_file"
    REPLAY_SCRIPT_TEMP=""

    # Runs even with --no-inline-pod-yaml: in that mode Jenkins still reads the
    # PR-authored template through yamlFile.
    enforce_pod_policy "$script_file"

    inline_pod_yaml_for_replay "$script_file"
    pin_libraries_for_replay "$script_file"
}

inline_pod_yaml_for_replay() {
    local script_file="$1"

    if [[ "$INLINE_POD_YAML" != "true" ]]; then
        return 0
    fi

    local pod_template_file=""
    if ! pod_template_file="$(resolve_pod_template_file "$script_file")"; then
        pod_template_file=""
        vlog "pod template not inferred from filename for ${script_file}; will rely on script-declared pod yaml"
    elif [[ ! -f "$pod_template_file" ]]; then
        pod_template_file=""
        vlog "pod template not found: ${pod_template_file}; will rely on script-declared pod yaml"
    fi

    local temp_script
    temp_script="$(mktemp)"
    local rc=0
    build_inline_script_with_pod_yaml "$script_file" "$pod_template_file" "$temp_script" || rc=$?
    if [[ "$rc" == "0" ]]; then
        REPLAY_SCRIPT_EFFECTIVE="$temp_script"
        REPLAY_SCRIPT_TEMP="$temp_script"
        vlog "inline pod yaml for replay: ${script_file} + ${pod_template_file}"
        return 0
    fi

    rm -f "$temp_script"
    if [[ "$rc" == "2" ]]; then
        vlog "no POD_TEMPLATE_FILE yamlFile usage in ${script_file}; keep script as-is"
        return 0
    fi
    fatal "failed to inline pod yaml for replay script: ${script_file}"
}

# Apply the library pins to the script that will be submitted. The library a
# replay loads comes from `@Library(...)` plus the configured default version, so
# the annotation is the only place a replay can be pointed at another revision.
pin_libraries_for_replay() {
    local script_file="$1"

    (( ${#LIBRARY_PINS[@]} > 0 )) || return 0

    local pinned
    pinned="$(mktemp)"
    pin_library_versions "$REPLAY_SCRIPT_EFFECTIVE" "$pinned" ${LIBRARY_PINS[@]+"${LIBRARY_PINS[@]}"}
    [[ -n "$REPLAY_SCRIPT_TEMP" ]] && rm -f "$REPLAY_SCRIPT_TEMP"
    REPLAY_SCRIPT_EFFECTIVE="$pinned"
    REPLAY_SCRIPT_TEMP="$pinned"
    vlog "library pins applied: ${LIBRARY_PINS[*]}"
}

job_url_to_full_name() {
    local job_url="$1"
    local p
    p="${job_url#${JENKINS_URL}/}"
    p="${p#job/}"
    p="${p%/}"
    p="$(printf '%s' "$p" | sed 's#/job/#/#g')"
    printf '%s' "$p"
}

discover_changed_scripts() {
    local base_sha="$1"
    local head_sha="$2"

    [[ -n "$base_sha" && -n "$head_sha" ]] || fatal "discover_changed_scripts needs a base and a head revision"

    log "collect changed pipeline files from ${base_sha}..${head_sha}"
    # Map changed pod templates to their sibling Jenkinsfile. Replay each job
    # once even if both its Jenkinsfile and several pod templates changed.
    # Deleted paths and jobs without a Jenkinsfile cannot be replayed.
    git diff --name-only --diff-filter=ACMRTUXB "$base_sha" "$head_sha" |
        rg '^jenkins/jobs/[^/]+/[^/]+/[^/]+/[^/]+/(Jenkinsfile|pod(-[^/]+)?\.yaml)$' |
        while IFS= read -r path; do
            if [[ "$path" != */Jenkinsfile ]]; then
                path="${path%/*}/Jenkinsfile"
            fi
            [[ -f "$path" ]] && printf '%s\n' "$path"
        done | awk '!seen[$0]++' || true
}

# Base and head revisions for --auto-changed.
resolve_replay_revisions() {
    local base_sha="${BASE_SHA:-}"
    local head_sha="${HEAD_SHA:-}"

    if [[ -z "$base_sha" || -z "$head_sha" ]]; then
        if git rev-parse --verify -q origin/main >/dev/null 2>&1; then
            base_sha=origin/main
        else
            base_sha="$(git rev-parse HEAD~1)"
        fi
        head_sha="$(git rev-parse HEAD)"
    fi

    local merge_base
    merge_base="$(git merge-base "$base_sha" "$head_sha")" ||
        fatal "cannot find a merge base for ${base_sha} and ${head_sha}; fetch the shared history"
    printf '%s %s\n' "$merge_base" "$head_sha"
}

# Shared libraries changed between two revisions, as `<name>=<ref>` pins.
#
# A library change is not replayable as a pipeline change: a replay replaces the
# pipeline script only, and the shared library is loaded from its configured
# version (`main`), so the replayed build would run unchanged library code and
# prove nothing while looking green. The library is pinned instead — the global
# library allows the version override — and the replayed script's
# `@Library('<name>')` is rewritten to `@Library('<name>@<head>')`.
discover_library_pins() {
    local base_sha="$1"
    local head_sha="$2"

    git diff --name-only "$base_sha" "$head_sha" |
        sed -n 's#^libraries/\([^/][^/]*\)/.*#\1#p' |
        sort -u |
        while IFS= read -r name; do
            if is_implicit_library "$name"; then
                vlog "shared library ${name} is loaded implicitly; a replay cannot pin it"
                continue
            fi
            printf '%s=%s\n' "$name" "$head_sha"
        done
}

# Changed implicit libraries, one name per line. They cannot be pinned (no
# annotation to rewrite), so the caller reports them and skips the replay.
discover_implicit_library_changes() {
    local base_sha="$1"
    local head_sha="$2"

    git diff --name-only "$base_sha" "$head_sha" |
        sed -n 's#^libraries/\([^/][^/]*\)/.*#\1#p' |
        sort -u |
        while IFS= read -r name; do
            is_implicit_library "$name" && printf '%s\n' "$name"
        done || true
}

is_implicit_library() {
    local name="$1"
    [[ -f "$IMPLICIT_LIBRARIES_FILE" ]] || return 1
    sed -e 's/#.*//' -e 's/[[:space:]]*$//' "$IMPLICIT_LIBRARIES_FILE" | grep -qx -- "$name"
}

# Jobs replayed when a shared library changes, into LIBRARY_JOBS. Without this
# file a library change replays nothing, which is the failure mode this whole
# mode exists to remove, so a missing file is fatal rather than an empty
# selection. Filled in the current shell so that `fatal` actually stops the run.
LIBRARY_JOBS=()
collect_library_jobs() {
    LIBRARY_JOBS=()
    [[ -f "$LIBRARY_JOBS_FILE" ]] || \
        fatal "a shared library changed but ${LIBRARY_JOBS_FILE} is missing: list the jobs that must replay it"
    local script_file
    while IFS= read -r script_file; do
        [[ -n "$script_file" ]] || continue
        [[ -f "$script_file" ]] || fatal "job listed in ${LIBRARY_JOBS_FILE} not found: ${script_file}"
        LIBRARY_JOBS+=("$script_file")
    done < <(sed -e 's/#.*//' -e 's/[[:space:]]*$//' "$LIBRARY_JOBS_FILE" | awk 'NF')
    (( ${#LIBRARY_JOBS[@]} > 0 )) || fatal "no replay jobs in ${LIBRARY_JOBS_FILE}"
}

# Rewrite the library annotations of a replay script to the pinned revisions.
#
# `@Library('x')`, `@Library("x")`, `@Library(['x'])` and an already versioned
# annotation all become `@Library('x@<ref>')`. A pin that finds no annotation is
# reported: the job was chosen because it should load that library, so a script
# without it would replay something that cannot exercise the change.
pin_library_versions() {
    local script_file="$1"
    local out_file="$2"
    shift 2

    cp "$script_file" "$out_file"
    local pin name ref applied=0
    for pin in "$@"; do
        name="${pin%%=*}"
        ref="${pin#*=}"
        sed -E -i.bak \
            -e "s#@Library\(\[['\"]${name}(@[^'\"]*)?['\"]\]\)#@Library('${name}@${ref}')#" \
            -e "s#@Library\(['\"]${name}(@[^'\"]*)?['\"]\)#@Library('${name}@${ref}')#" \
            "$out_file"
        rm -f "${out_file}.bak"
        if grep -Eq "@Library\(.*['\"]${name}@${ref}['\"]" "$out_file"; then
            applied=$((applied + 1))
            vlog "pinned library ${name} to ${ref}"
        elif grep -Eq "@Library\(\[[^]]*['\"]${name}(@[^'\"]*)?['\"][^]]*\]\)" "$out_file"; then
            # Rewriting a multi-library list would mean editing inside the list;
            # refuse rather than replay a script whose pin silently did not apply.
            fatal "${script_file} declares '${name}' inside a multi-library @Library([...]) list, which the pin cannot rewrite; use a single @Library('${name}') annotation"
        else
            fatal "${script_file} does not load library '${name}': a replay of it cannot exercise that change"
        fi
    done
    (( applied > 0 )) || fatal "no library pin was applied to ${script_file}"
}

# Jenkins logs @Library resolution at startup. Poll the prefix while it
# is small, then stop fetching logs once every requested revision is seen.
verify_library_pinned() {
    local build_url="$1" log_file pin name ref loaded
    shift
    log_file="$(mktemp)" || fatal "cannot create replay log file"
    if ! api_get "${build_url}/logText/progressiveText?start=0" >"$log_file"; then
        rm -f "$log_file"
        return 1
    fi
    for pin in "$@"; do
        name="${pin%%=*}"
        ref="${pin#*=}"
        loaded="$(awk -v prefix="Loading library ${name}@" 'index($0, prefix) == 1 {
            sub(/\r$/, ""); sub(/:[^[:space:]]*$/, ""); print; exit
        }' "$log_file")"
        if [[ -z "$loaded" ]]; then
            rm -f "$log_file"
            return 1
        fi
        if [[ "$loaded" != "Loading library ${name}@${ref}" ]]; then
            rm -f "$log_file"
            fatal "the replay did not load ${name}@${ref}"
        fi
    done
    rm -f "$log_file"
    log "confirmed library pins in the replay: $*"
}

setup_auth_and_crumb() {
    CURL_AUTH=()
    CURL_HEADERS=()

    if [[ -n "$JENKINS_USER" || -n "$JENKINS_TOKEN" ]]; then
        [[ -n "$JENKINS_USER" && -n "$JENKINS_TOKEN" ]] || fatal "both JENKINS_USER and JENKINS_TOKEN must be set together"
        CURL_AUTH=(-u "${JENKINS_USER}:${JENKINS_TOKEN}")
    fi

    local crumb_json
    if (( ${#CURL_AUTH[@]} )); then
        crumb_json="$(curl -sS "${CURL_AUTH[@]}" "${JENKINS_URL}/crumbIssuer/api/json" 2>/dev/null || true)"
    else
        crumb_json="$(curl -sS "${JENKINS_URL}/crumbIssuer/api/json" 2>/dev/null || true)"
    fi
    if [[ -n "$crumb_json" ]]; then
        local field
        local value
        field="$(jq -r '.crumbRequestField // empty' <<<"$crumb_json")"
        value="$(jq -r '.crumb // empty' <<<"$crumb_json")"
        if [[ -n "$field" && -n "$value" ]]; then
            CURL_HEADERS=(-H "${field}: ${value}")
        fi
    else
        log "crumb issuer unavailable, continuing without crumb header"
    fi
}

api_get() {
    local url="$1"
    curl -fsS "${CURL_AUTH[@]}" "$url"
}

api_get_with_status() {
    local url="$1"
    local body_file="$2"
    local status_code
    status_code="$(curl -sS "${CURL_AUTH[@]}" -o "$body_file" -w '%{http_code}' "$url" || true)"
    printf '%s' "$status_code"
}

api_post_script_text() {
    local script_file="$1"

    curl -fsS "${CURL_AUTH[@]}" "${CURL_HEADERS[@]}" \
        -X POST \
        --data-urlencode "script@${script_file}" \
        "${JENKINS_URL}/scriptText"
}

ensure_auth_for_replay() {
    [[ -n "$JENKINS_USER" && -n "$JENKINS_TOKEN" ]] || \
        fatal "JENKINS_USER and JENKINS_TOKEN are required for replay submit"
}

wait_queue_to_build_url() {
    local queue_url="$1"
    local timeout_sec="$2"
    local poll_sec="$3"

    local started
    started="$(date +%s)"

    while true; do
        local now
        now="$(date +%s)"
        if (( now - started > timeout_sec )); then
            fatal "timeout waiting queue item executable URL: ${queue_url}"
        fi

        local queue_json
        queue_json="$(api_get "${queue_url}/api/json")"

        local cancelled
        cancelled="$(jq -r '.cancelled // false' <<<"$queue_json")"
        if [[ "$cancelled" == "true" ]]; then
            local why
            why="$(jq -r '.why // "queue item cancelled"' <<<"$queue_json")"
            fatal "queue item cancelled: ${why}"
        fi

        local build_url
        build_url="$(jq -r '.executable.url // empty' <<<"$queue_json")"
        if [[ -n "$build_url" ]]; then
            printf '%s' "$(trim_trailing_slash "$build_url")"
            return
        fi

        sleep "$poll_sec"
    done
}

wait_build_result() {
    local build_url="$1"
    local timeout_sec="$2"
    local poll_sec="$3"

    local pins_confirmed=false
    local started
    started="$(date +%s)"

    while true; do
        local now
        now="$(date +%s)"
        if (( now - started > timeout_sec )); then
            fatal "timeout waiting replay build result: ${build_url}"
        fi

        local build_json
        build_json="$(api_get "${build_url}/api/json?tree=building,result,fullDisplayName,number,url")"

        local building
        building="$(jq -r '.building // false' <<<"$build_json")"
        local result
        result="$(jq -r '.result // empty' <<<"$build_json")"

        if (( ${#LIBRARY_PINS[@]} )) && [[ "$pins_confirmed" == false ]]; then
            if verify_library_pinned "$build_url" "${LIBRARY_PINS[@]}"; then
                pins_confirmed=true
            elif [[ "$result" == SUCCESS ]]; then
                fatal "cannot confirm library pins for ${build_url}"
            fi
        fi

        if [[ "$building" == "true" || -z "$result" || "$result" == "null" ]]; then
            sleep "$poll_sec"
            continue
        fi

        log "build finished: $(jq -r '.fullDisplayName // .url' <<<"$build_json") => ${result}"
        if [[ "$result" != "SUCCESS" ]]; then
            return 1
        fi
        return 0
    done
}

submit_replay() {
    local build_url="$1"
    local script_file="$2"
    local timeout_sec="$3"
    local poll_sec="$4"

    local job_url="${build_url%/*}"
    local source_build_num="${build_url##*/}"
    local job_full_name
    job_full_name="$(job_url_to_full_name "$job_url")"
    local script_b64
    script_b64="$(base64 < "$script_file" | tr -d '\n')"

    local groovy_file
    groovy_file="$(mktemp)"
    cat > "$groovy_file" <<EOF
import jenkins.model.Jenkins
import org.jenkinsci.plugins.workflow.cps.replay.ReplayAction
import java.util.Base64

def jobFullName = '${job_full_name}'
def sourceBuildNo = ${source_build_num}
def j = Jenkins.get()
def job = j.getItemByFullName(jobFullName)
if (job == null) { throw new RuntimeException("job not found: " + jobFullName) }
def sourceRun = job.getBuildByNumber(sourceBuildNo)
if (sourceRun == null) { throw new RuntimeException("build not found: " + jobFullName + "#" + sourceBuildNo) }
def replayAction = sourceRun.getAction(ReplayAction)
if (replayAction == null) { throw new RuntimeException("ReplayAction not found on " + jobFullName + "#" + sourceBuildNo) }
def mainScript = new String(Base64.decoder.decode('${script_b64}'), 'UTF-8')
// The second argument replaces loaded library scripts, keyed by class name; it does
// not carry build parameters. run2() copies the source build's parameters and adds a
// ReplayCause, which is what lets the shared library bypass its matrix cache.
def queueItem = replayAction.run2(mainScript, [:])
def rootUrl = j.getRootUrl() ?: '${JENKINS_URL}/'
println("job=" + jobFullName)
println("sourceBuild=" + sourceRun.getUrl())
println("queueId=" + queueItem.getId())
println("queueUrl=" + rootUrl + "queue/item/" + queueItem.getId() + "/")
EOF

    local submit_output
    submit_output="$(api_post_script_text "$groovy_file")"
    rm -f "$groovy_file"

    local source_build_raw
    source_build_raw="$(printf '%s\n' "$submit_output" | awk -F= '/^sourceBuild=/{print $2}' | tail -n1)"
    local queue_url
    queue_url="$(printf '%s\n' "$submit_output" | awk -F= '/^queueUrl=/{print $2}' | tail -n1)"

    [[ -n "$queue_url" ]] || fatal "failed to parse queueUrl from scriptText output: ${submit_output}"

    local source_build_url="$source_build_raw"
    if [[ -n "$source_build_url" && ! "$source_build_url" =~ ^https?:// ]]; then
        source_build_url="${JENKINS_URL}/${source_build_url}"
    fi

    if [[ -n "$source_build_url" ]]; then
        vlog "🔍 scriptText source build: $(trim_trailing_slash "$source_build_url")"
    fi
    vlog "🛤️ scriptText queue URL: $(trim_trailing_slash "$queue_url")"

    local target_url
    target_url="$(wait_queue_to_build_url "$queue_url" "$timeout_sec" "$poll_sec")"
    printf '%s' "$(trim_trailing_slash "$target_url")"
}

replay_one() {
    local script_file="$1"
    local explicit_build_url="$2"
    local explicit_job_url="$3"
    REPLAY_LAST_RESULT=""

    [[ -f "$script_file" ]] || fatal "script file not found: ${script_file}"
    if [[ "$ROUTE_BY_PROW_MASTER" == "true" ]]; then
        local route_rc=0
        route_jenkins_for_script "$script_file" || route_rc=$?
        if [[ "$route_rc" == "3" ]]; then
            REPLAY_LAST_RESULT="skipped"
            return 0
        fi
        [[ "$route_rc" == "0" ]] || return 1
        if [[ "$DRY_RUN" != "true" ]]; then
            setup_auth_and_crumb
            ensure_auth_for_replay
        fi
    fi
    local job_url=""
    local build_url=""

    if [[ -n "$explicit_build_url" ]]; then
        build_url="$(trim_trailing_slash "$explicit_build_url")"
        job_url="${build_url%/*}"
        vlog "using explicit build URL: ${build_url}"
    else
        if [[ -n "$explicit_job_url" ]]; then
            job_url="$(trim_trailing_slash "$explicit_job_url")"
            vlog "using explicit job URL: ${job_url}"
        else
            local job_path
            job_path="$(script_to_job_path "$script_file")"
            job_url="${JENKINS_URL}/${job_path}"
            vlog "mapped script to job path: ${script_file} -> ${job_path}"
        fi

        build_url="${job_url}/${SELECTOR}"
        vlog "💼 selected historical build from job URL: ${job_url} + ${SELECTOR}"
    fi

    build_url="$(trim_trailing_slash "$build_url")"

    if [[ "$DRY_RUN" != "true" ]]; then
        local resolved_body_file
        resolved_body_file="$(mktemp)"
        local status_code
        status_code="$(api_get_with_status "${build_url}/api/json?tree=url,number" "$resolved_body_file")"

        if [[ "$status_code" == "404" ]]; then
            log "skip replay (no historical build): ${build_url}"
            rm -f "$resolved_body_file"
            REPLAY_LAST_RESULT="skipped"
            return 0
        fi
        [[ "$status_code" =~ ^2[0-9][0-9]$ ]] || {
            log "resolve build URL failed (HTTP ${status_code}) for ${build_url}"
            sed -n '1,30p' "$resolved_body_file" >&2 || true
            rm -f "$resolved_body_file"
            fatal "failed to resolve concrete build URL from ${build_url}"
        }

        local resolved_json
        resolved_json="$(cat "$resolved_body_file")"
        rm -f "$resolved_body_file"
        local resolved_url
        resolved_url="$(jq -r '.url // empty' <<<"$resolved_json")"
        [[ -n "$resolved_url" ]] || fatal "failed to resolve concrete build URL from ${build_url}"

        build_url="$(trim_trailing_slash "$resolved_url")"
        vlog "🧮 resolved selector to concrete build URL: ${build_url}"
    fi

    # A missing source leaves nothing to replay. Every actual submission and
    # dry run still requires the pod policy check during script preparation.
    prepare_script_for_replay "$script_file"
    local replay_script_file="$REPLAY_SCRIPT_EFFECTIVE"

    log "🔍 replay source build: ${build_url}"
    log "📃 pipeline script file: ${script_file}"
    if [[ "$replay_script_file" != "$script_file" ]]; then
        vlog "effective replay script file: ${replay_script_file}"
    fi

    if [[ -n "$DUMP_SCRIPT" ]]; then
        cp "$replay_script_file" "$DUMP_SCRIPT"
        log "📝 wrote the replay script to ${DUMP_SCRIPT}"
    fi

    if [[ "$DRY_RUN" == "true" ]]; then
        [[ -n "$REPLAY_SCRIPT_TEMP" ]] && rm -f "$REPLAY_SCRIPT_TEMP"
        REPLAY_LAST_RESULT="dry-run"
        return 0
    fi

    local replay_build_url
    replay_build_url="$(submit_replay "$build_url" "$replay_script_file" "$TIMEOUT_SEC" "$POLL_INTERVAL_SEC")"
    [[ -n "$REPLAY_SCRIPT_TEMP" ]] && rm -f "$REPLAY_SCRIPT_TEMP"
    log "👉 replay build assigned: ${replay_build_url}"

    if [[ "$WAIT_BUILD" == "true" ]]; then
        log "⌛️ waiting for build: ${replay_build_url} ..."
        if ! wait_build_result "$replay_build_url" "$TIMEOUT_SEC" "$POLL_INTERVAL_SEC"; then
            printf '☹️ replay failed: %s\n' "$replay_build_url" >&2
            REPLAY_LAST_RESULT="failed"
            return 1
        fi
        printf '🎉 replay success: %s\n' "$replay_build_url"
    fi
    REPLAY_LAST_RESULT="submitted"
}

init_defaults() {
    SCRIPT_FILE=""
    BUILD_URL=""
    JOB_URL=""
    SELECTOR="lastSuccessfulBuild"
    AUTO_CHANGED="false"
    BASE_SHA=""
    HEAD_SHA=""
    WAIT_BUILD="false"
    TIMEOUT_SEC=3600
    POLL_INTERVAL_SEC=15
    DRY_RUN="false"
    MAX_REPLAYS=20
    PARALLEL=1
    FAST_FAIL="false"
    INLINE_POD_YAML="true"
    VERBOSE="false"
    ROUTE_BY_PROW_MASTER="false"
    SKIP_UNKNOWN_PROWS="true"
    JENKINS_URL="${JENKINS_URL:-https://prow.tidb.net/jenkins}"
    JENKINS_USER="${JENKINS_USER:-}"
    JENKINS_TOKEN="${JENKINS_TOKEN:-}"
    REPLAY_LAST_RESULT=""
    SUMMARY_SUBMITTED=0
    SUMMARY_SKIPPED=0
    SUMMARY_FAILED=0
    SUMMARY_DRY_RUN=0
    LIBRARY_PINS=()
    LIBRARY_JOBS_FILE=".ci/replay-library-jobs.txt"
    IMPLICIT_LIBRARIES_FILE=".ci/replay-implicit-libraries.txt"
    DUMP_SCRIPT=""
}

parse_args() {
    while [[ $# -gt 0 ]]; do
        case "$1" in
            --script-file)
                SCRIPT_FILE="$2"
                shift 2
                ;;
            --build-url)
                BUILD_URL="$2"
                shift 2
                ;;
            --job-url)
                JOB_URL="$2"
                shift 2
                ;;
            --selector)
                SELECTOR="$2"
                shift 2
                ;;
            --auto-changed)
                AUTO_CHANGED="true"
                shift
                ;;
            --base-sha)
                BASE_SHA="$2"
                shift 2
                ;;
            --head-sha)
                HEAD_SHA="$2"
                shift 2
                ;;
            --library-version)
                LIBRARY_PINS+=("$2")
                shift 2
                ;;
            --library-jobs-file)
                LIBRARY_JOBS_FILE="$2"
                shift 2
                ;;
            --dump-script)
                DUMP_SCRIPT="$2"
                shift 2
                ;;
            --jenkins-url)
                JENKINS_URL="$2"
                shift 2
                ;;
            --route-by-prow-master)
                ROUTE_BY_PROW_MASTER="true"
                shift
                ;;
            --strict-prow-jobs)
                SKIP_UNKNOWN_PROWS="false"
                shift
                ;;
            --skip-unknown-prow-jobs)
                SKIP_UNKNOWN_PROWS="true"
                shift
                ;;
            --wait)
                WAIT_BUILD="true"
                shift
                ;;
            --timeout)
                TIMEOUT_SEC="$2"
                shift 2
                ;;
            --poll-interval)
                POLL_INTERVAL_SEC="$2"
                shift 2
                ;;
            --max-replays)
                MAX_REPLAYS="$2"
                shift 2
                ;;
            --parallel)
                PARALLEL="$2"
                shift 2
                ;;
            --fast-fail)
                FAST_FAIL="true"
                shift
                ;;
            --no-inline-pod-yaml)
                INLINE_POD_YAML="false"
                shift
                ;;
            --verbose)
                VERBOSE="true"
                shift
                ;;
            --dry-run)
                DRY_RUN="true"
                shift
                ;;
            -h|--help)
                usage
                exit 0
                ;;
            *)
                fatal "unknown argument: $1"
                ;;
        esac
    done
}

validate_inputs() {
    require_bin curl
    require_bin jq
    require_bin git
    require_bin rg
    require_bin base64
    if [[ "$INLINE_POD_YAML" == "true" ]]; then
        require_bin awk
    fi
    require_bin sed
    if [[ "$ROUTE_BY_PROW_MASTER" == "true" ]]; then
        require_bin yq
        require_bin find
        [[ -z "$BUILD_URL" && -z "$JOB_URL" ]] || fatal "--route-by-prow-master cannot be combined with --build-url or --job-url"
    fi

    JENKINS_URL="$(trim_trailing_slash "$JENKINS_URL")"

    [[ "$TIMEOUT_SEC" =~ ^[0-9]+$ ]] || fatal "--timeout must be integer seconds"
    [[ "$POLL_INTERVAL_SEC" =~ ^[0-9]+$ ]] || fatal "--poll-interval must be integer seconds"
    [[ "$MAX_REPLAYS" =~ ^[0-9]+$ ]] || fatal "--max-replays must be integer count"
    [[ "$PARALLEL" =~ ^[0-9]+$ ]] && [[ "$PARALLEL" -ge 1 ]] || fatal "--parallel must be an integer >= 1"
    if (( PARALLEL > 1 )); then
        # wait -n -p is used by the parallel runner.
        [[ "${BASH_VERSINFO[0]}" -ge 5 ]] || fatal "--parallel > 1 requires bash 5.1+ (found ${BASH_VERSION})"
        [[ "${BASH_VERSINFO[0]}" -gt 5 || "${BASH_VERSINFO[1]}" -ge 1 ]] || fatal "--parallel > 1 requires bash 5.1+ (found ${BASH_VERSION})"
    fi

    local pin
    for pin in ${LIBRARY_PINS[@]+"${LIBRARY_PINS[@]}"}; do
        [[ "$pin" == *=* ]] && [[ -n "${pin%%=*}" ]] && [[ -n "${pin#*=}" ]] || \
            fatal "--library-version expects <name=ref>, got: ${pin}"
    done
    if (( ${#LIBRARY_PINS[@]} > 0 )); then
        # Without --wait the build is never read back, so a pin that did not take
        # effect would report success. A dry run submits nothing to confirm.
        [[ "$WAIT_BUILD" == "true" || "$DRY_RUN" == "true" ]] || \
            fatal "--library-version requires --wait so the loaded library can be confirmed"
    fi

    if [[ "$AUTO_CHANGED" == "true" ]]; then
        [[ -z "$SCRIPT_FILE" ]] || fatal "--script-file cannot be used with --auto-changed"
        [[ -z "$BUILD_URL" ]] || fatal "--build-url cannot be used with --auto-changed"
        [[ -z "$JOB_URL" ]] || fatal "--job-url cannot be used with --auto-changed"
    else
        [[ -n "$SCRIPT_FILE" ]] || fatal "--script-file is required unless --auto-changed is set"
    fi
}

record_summary() {
    local result="$1"
    case "$result" in
        submitted)
            ((SUMMARY_SUBMITTED+=1))
            ;;
        skipped)
            ((SUMMARY_SKIPPED+=1))
            ;;
        failed)
            ((SUMMARY_FAILED+=1))
            ;;
        dry-run)
            ((SUMMARY_DRY_RUN+=1))
            ;;
        "")
            ;;
        *)
            vlog "unknown replay result: ${result}"
            ;;
    esac
}

# Replay a batch of changed scripts concurrently, at most PARALLEL at a time.
# Each task runs in its own subshell (isolated globals such as REPLAY_LAST_RESULT),
# logging to its own file so output is not interleaved. Fails the batch when any
# task fails; with FAST_FAIL=true the remaining tasks are aborted immediately.
run_parallel_replays() {
    local -a scripts=("$@")
    local tmpdir
    tmpdir="$(mktemp -d)"
    local -a pids=()
    local -A pid_to_idx=()
    local next=0
    local running=0
    local failed=0
    local done_pid=""
    local done_idx=""
    local exit_code=0
    local result=""
    local p=""
    local -a alive=()

    spawn_next() {
        local idx="$1"
        local script_file="${scripts[$idx]}"
        local label
        label="$(basename "$script_file")"
        (
            # Stream log lines live with a task prefix instead of buffering
            # them in a file, so the prow build log stays as detailed as the
            # serial mode. The overrides apply to everything replay_one and
            # its callees emit, thanks to bash's dynamic function scoping.
            log() {
                printf '[%s] [%s] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$label" "$*" >&2
            }
            vlog() {
                if [[ "${VERBOSE:-false}" == "true" ]]; then
                    log "$*"
                fi
            }
            if replay_one "$script_file" "" ""; then
                printf '%s' "${REPLAY_LAST_RESULT}" > "${tmpdir}/${idx}.result"
                exit 0
            fi
            printf '%s' "${REPLAY_LAST_RESULT:-failed}" > "${tmpdir}/${idx}.result"
            exit 1
        ) &
        pids+=($!)
        pid_to_idx[$!]="$idx"
        running=$((running+1))
    }

    while (( next < ${#scripts[@]} || running > 0 )); do
        while (( running < PARALLEL && next < ${#scripts[@]} )); do
            spawn_next "$next"
            next=$((next+1))
        done

        done_pid=""
        exit_code=0
        # wait -n returns the exit status of the first completed job. It must
        # run in this shell (not in a $(...) substitution) so it can see the
        # background jobs spawned above.
        wait -n -p done_pid "${pids[@]}" 2>/dev/null
        exit_code=$?
        if [[ -z "$done_pid" ]]; then
            break
        fi

        done_idx="${pid_to_idx[$done_pid]}"
        alive=()
        for p in "${pids[@]}"; do
            [[ "$p" != "$done_pid" ]] && alive+=("$p")
        done
        pids=("${alive[@]}")
        unset "pid_to_idx[$done_pid]"
        running=$((running-1))

        result="$(cat "${tmpdir}/${done_idx}.result" 2>/dev/null || echo failed)"
        record_summary "$result"
        log "--- replay finished: ${scripts[$done_idx]} -> ${result} (exit ${exit_code}) ---"

        if [[ "$exit_code" != "0" ]]; then
            failed=1
            if [[ "$FAST_FAIL" == "true" ]]; then
                log "fast fail: aborting ${running} remaining replays"
                for p in "${pids[@]}"; do
                    kill "$p" 2>/dev/null || true
                done
                wait 2>/dev/null || true
                running=0
                pids=()
                break
            fi
        fi
    done

    rm -rf "$tmpdir"
    return "$failed"
}

print_summary() {
    local summary="replay summary: submitted=${SUMMARY_SUBMITTED}, skipped=${SUMMARY_SKIPPED}, failed=${SUMMARY_FAILED}"
    if (( SUMMARY_DRY_RUN > 0 )); then
        summary+=", dry-run=${SUMMARY_DRY_RUN}"
    fi
    log "$summary"
}

# Order fixed library jobs first, then take one job per repository per
# round. Prefer latest and newer release branches within each repository.
select_replays() {
    local script ranked
    local -a eligible=()
    for script in "${changed_scripts[@]}"; do
        enforce_pod_policy "$script" preflight
        if [[ "$REPLAY_READER" == true ]]; then
            [[ " ${LIBRARY_JOBS[*]} " != *" $script "* ]] || fatal "ineligible library sample: $script"
            record_summary skipped
            log "exclude production reader: $script"
        else
            eligible+=("$script")
        fi
    done
    if (( ${#eligible[@]} <= MAX_REPLAYS )); then
        changed_scripts=("${eligible[@]}")
        return 0
    fi
    sampled=true
    (( ${#LIBRARY_JOBS[@]} <= MAX_REPLAYS )) || fatal "library samples exceed --max-replays"
    ranked="$(printf '%s\n' "${eligible[@]}" | jq -Rrs --args '
        $ARGS.positional as $fixed |
        split("\n") | map(select(length > 0)) |
        if ($fixed - .) != [] then error("ineligible library sample") else . end |
        def priority: if IN($fixed[]) then 0 else 1 end;
        def branch: split("/")[4];
        def version: [branch | scan("[0-9]+") | -(tonumber)];
        group_by(split("/")[2:4]) |
        map(sort_by(priority, branch != "latest", version, .) | to_entries) |
        add | sort_by((.value | priority), .key, .value) | .[].value
    ' "${LIBRARY_JOBS[@]}")" || fatal "cannot rank replay samples"

    changed_scripts=()
    while IFS= read -r script; do
        if (( ${#changed_scripts[@]} < MAX_REPLAYS )); then
            log "sample replay: $script"
            changed_scripts+=("$script")
        else
            log "outside replay budget: $script"
        fi
    done <<<"$ranked"
    (( ${#changed_scripts[@]} )) || fatal "no eligible replay samples"
}

run_main_flow() {
    local failed=0 sampled=false
    local base_sha=""
    local head_sha=""

    if [[ "$AUTO_CHANGED" == "true" ]]; then
        local revisions
        revisions="$(resolve_replay_revisions)" || return 1
        read -r base_sha head_sha <<<"$revisions"

        # A library change carries no pipeline script, so it is pinned and
        # replayed through the jobs listed for it. Resolved before the
        # credentials are set up: a library change without --wait is a footing
        # error, and it must not surface as a credentials problem.
        if (( ${#LIBRARY_PINS[@]} == 0 )); then
            local pin=""
            while IFS= read -r pin; do
                [[ -n "$pin" ]] || continue
                LIBRARY_PINS+=("$pin")
            done < <(discover_library_pins "$base_sha" "$head_sha")
        fi

        if (( ${#LIBRARY_PINS[@]} > 0 )) && [[ "$WAIT_BUILD" != "true" && "$DRY_RUN" != "true" ]]; then
            # The pin is only a claim until the build is read back.
            fatal "a shared library change (${LIBRARY_PINS[*]}) needs --wait so the loaded library can be confirmed"
        fi
    fi

    if [[ "$ROUTE_BY_PROW_MASTER" != "true" && "$DRY_RUN" != "true" ]]; then
        setup_auth_and_crumb
        ensure_auth_for_replay
    fi

    if [[ "$AUTO_CHANGED" == "true" ]]; then
        local changed_scripts=()
        local script=""
        while IFS= read -r script; do
            [[ -n "$script" ]] || continue
            changed_scripts+=("$script")
        done < <(discover_changed_scripts "$base_sha" "$head_sha")

        local implicit_changed=()
        local implicit_name=""
        while IFS= read -r implicit_name; do
            [[ -n "$implicit_name" ]] || continue
            implicit_changed+=("$implicit_name")
        done < <(discover_implicit_library_changes "$base_sha" "$head_sha")
        if (( ${#implicit_changed[@]} > 0 )); then
            log "shared libraries changed and loaded implicitly (${implicit_changed[*]}): a replay cannot pin them and would run the configured version, so it is skipped. pull-test-jenkins-libraries runs their unit tests"
        fi

        if (( ${#LIBRARY_PINS[@]} > 0 )); then
            log "shared library changed (${LIBRARY_PINS[*]}); adding the jobs listed in ${LIBRARY_JOBS_FILE}"
            collect_library_jobs
            local library_script=""
            for library_script in ${LIBRARY_JOBS[@]+"${LIBRARY_JOBS[@]}"}; do
                changed_scripts+=("$library_script")
            done
        fi

        local deduped_scripts=()
        local seen_scripts=" "
        for script in ${changed_scripts[@]+"${changed_scripts[@]}"}; do
            [[ "$seen_scripts" == *" ${script} "* ]] && continue
            seen_scripts+="${script} "
            deduped_scripts+=("$script")
        done
        changed_scripts=(${deduped_scripts[@]+"${deduped_scripts[@]}"})

        if (( ${#changed_scripts[@]} == 0 )); then
            log "no changed pipeline scripts detected; nothing to replay"
            print_summary
            return 0
        fi
        vlog "changed pipeline files count: ${#changed_scripts[@]}"
        for script in "${changed_scripts[@]}"; do
            vlog "changed pipeline file: ${script}"
        done
        select_replays
        if (( ${#changed_scripts[@]} == 0 )); then
            print_summary
            return 0
        fi

        if (( PARALLEL > 1 )); then
            vlog "replaying ${#changed_scripts[@]} pipelines with parallel=${PARALLEL} fast-fail=${FAST_FAIL}"
            if ! run_parallel_replays "${changed_scripts[@]}"; then
                failed=1
            fi
        else
            for script in "${changed_scripts[@]}"; do
                if replay_one "$script" "" ""; then
                    record_summary "${REPLAY_LAST_RESULT}"
                else
                    record_summary "${REPLAY_LAST_RESULT:-failed}"
                    failed=1
                fi
            done
        fi
    else
        if replay_one "$SCRIPT_FILE" "$BUILD_URL" "$JOB_URL"; then
            record_summary "${REPLAY_LAST_RESULT}"
        else
            record_summary "${REPLAY_LAST_RESULT:-failed}"
            failed=1
        fi
    fi

    print_summary
    if [[ "$sampled" == true ]] && (( SUMMARY_SUBMITTED + SUMMARY_DRY_RUN == 0 )); then
        fatal "no sampled replay ran"
    fi
    return "$failed"
}

main() {
    init_defaults
    parse_args "$@"
    validate_inputs
    run_main_flow
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
    main "$@"
fi
