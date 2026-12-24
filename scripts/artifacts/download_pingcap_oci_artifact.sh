#! /usr/bin/env bash

set -eo pipefail

# Registry pulls go through the Envoy front door of cr-qcloud/cr, which
# occasionally resets a stream mid-download ("stream error: stream ID 3;
# NO_ERROR; received from peer"). A retry succeeds, but without one the whole
# pipeline fails and every downstream stage is skipped, so retry the individual
# `oras` calls instead of the surrounding download step.
OCI_FETCH_ATTEMPTS="${OCI_FETCH_ATTEMPTS:-3}"
OCI_FETCH_RETRY_DELAY_SECONDS="${OCI_FETCH_RETRY_DELAY_SECONDS:-5}"

function retry_oci_fetch() {
    # $1: description for the log, $2...: command to run
    local description="$1"
    shift
    local attempt=1
    local delay="${OCI_FETCH_RETRY_DELAY_SECONDS}"
    while true; do
        if "$@"; then
            return 0
        fi
        if ((attempt >= OCI_FETCH_ATTEMPTS)); then
            echo "Error: ${description} failed after ${attempt} attempts" >&2
            return 1
        fi
        echo "⚠️ ${description} failed (attempt ${attempt}/${OCI_FETCH_ATTEMPTS}), retrying in ${delay}s" >&2
        sleep "${delay}"
        delay=$((delay * 2))
        attempt=$((attempt + 1))
    done
}

function fetch_oci_artifact_manifest() {
    # $1: oci url, $2: layer title regex, $3: output file
    local oci_url="$1"
    local to_match_file="$2"
    local output="$3"
    oras manifest fetch "${oci_url}" |
        yq --prettyPrint -oy ".layers | filter(.annotations[\"org.opencontainers.image.title\"] | test \"${to_match_file}\") | .[0]" >"${output}"
}

function fetch_oci_artifact_blob() {
    # $1: blob url, $2: output file. Every attempt downloads into its own
    # temporary file, so a truncated body from a failed attempt is never reused.
    local blob="$1"
    local output="$2"
    local partial
    partial="$(mktemp ".${output}.partial.XXXXXX")"
    if oras blob fetch --output "${partial}" "${blob}"; then
        mv -f "${partial}" "${output}"
        return 0
    fi
    rm -f "${partial}"
    return 1
}

function fetch_file_from_oci_artifact() {
    local oci_url="$1"
    local to_match_file="$2"
    local repo
    local manifest_file
    repo="$(echo "${oci_url}" | cut -d ':' -f 1)"
    manifest_file="$(mktemp .oci-manifest.XXXXXX)"

    # get the file blob digest.
    if ! retry_oci_fetch "manifest fetch of ${oci_url}" \
        fetch_oci_artifact_manifest "${oci_url}" "${to_match_file}" "${manifest_file}"; then
        rm -f "${manifest_file}"
        return 1
    fi

    # download file
    local file
    local blob
    file="$(yq .annotations[\"org.opencontainers.image.title\"] "${manifest_file}")"
    blob="$repo@$(yq .digest "${manifest_file}")"
    rm -f "${manifest_file}"
    if [[ -z "${file}" || "${file}" == "null" || -z "${blob}" || "${blob}" == *"@null" ]]; then
        echo "Error: no artifact layer matches '${to_match_file}' in ${oci_url}" >&2
        return 1
    fi

    echo "🔗 blob fetching url: ${blob}" >&2
    if ! retry_oci_fetch "blob fetch of ${blob}" fetch_oci_artifact_blob "${blob}" "${file}"; then
        return 1
    fi
    echo "$file"
}

function compute_oci_arch_suffix() {
    local arch="$(uname -m)"
    case "$arch" in
        x86_64)
            echo "amd64"
            ;;
        aarch64 | arm64)
            echo "arm64"
            ;;
        *)
            echo "Unsupported architecture: $arch"
            exit 1
            ;;
    esac
}

# Print the artifact config (its annotations/metadata) for debugging.
#
# OCI 1.1 allows the config descriptor to embed its content in the `data` field.
# Third-party artifacts use the `application/vnd.oci.empty.v1+json` config,
# which carries `data: "e30="` (the base64 of `{}`). Prefer the embedded content
# when present: some registries (e.g. the zot mirror) cannot serve that blob and
# fetching it fails, even though the manifest itself is intact.
function fetch_artifact_config() {
    local oci_url="$1"
    local manifest
    manifest="$(oras manifest fetch "${oci_url}")" || return 1

    local config_data
    config_data="$(printf '%s' "${manifest}" | yq -r '.config.data // ""')"
    if [[ -n "${config_data}" && "${config_data}" != "null" ]]; then
        printf '%s' "${manifest}" | yq -r '.config.data | @base64d'
        echo
        return 0
    fi

    oras manifest fetch-config "${oci_url}"
}

function download() {
    local url=$1
    local to_match_file=$2
    local file_path=$3
    if [[ -f "${file_path}" ]]; then
        echo "file $(basename "${file_path}") already exists, skip download"
        return
    fi
    echo "🚀 Downloading file with name matched regex: '${to_match_file}' from ${url}"
    echo "📦 == artifact information ======="
    fetch_artifact_config "$url" || echo "⚠️ failed to fetch artifact config (ignored)"
    echo "================================🔚"
    local tarball_file
    if ! tarball_file="$(fetch_file_from_oci_artifact "${url}" "${to_match_file}")"; then
        return 1
    fi
    mv -v "${tarball_file}" "${file_path}"
    echo "✅ Downloaded, saved in ${file_path}"
}

function download_and_extract_with_path() {
    local url=$1
    local to_match_file=$2
    local file_path=$3
    local path_in_archive=$4
    if [[ -e "${path_in_archive}" ]]; then
        if [[ ! -e "${file_path}" ]]; then
            echo "file ${path_in_archive} already exists, skip download"
            return
        fi
        echo "removing incomplete extraction ${path_in_archive} and stale archive ${file_path}"
        rm -rf "${path_in_archive}"
        rm -f "${file_path}"
    elif [[ -e "${file_path}" ]]; then
        # A successful invocation removes the archive. A remaining archive was
        # interrupted before extraction completed, so it must not be reused.
        echo "removing stale archive ${file_path}"
        rm -f "${file_path}"
    fi

    if ! download "$url" "$to_match_file" "$file_path"; then
        rm -f "${file_path}"
        return 1
    fi
    echo "📂 extract ${path_in_archive} from ${file_path} ..."
    local extract_dir
    extract_dir="$(mktemp -d .oci-extract.XXXXXX)"
    if ! tar -xzvf "${file_path}" -C "${extract_dir}" "${path_in_archive}"; then
        rm -rf "${extract_dir}" "${path_in_archive}"
        rm -f "${file_path}"
        return 1
    fi
    mkdir -p "$(dirname "${path_in_archive}")"
    if ! mv "${extract_dir}/${path_in_archive}" "${path_in_archive}"; then
        rm -rf "${extract_dir}" "${path_in_archive}"
        rm -f "${file_path}"
        return 1
    fi
    rm -rf "${extract_dir}"
    rm -f "${file_path}"
    echo "✅ extracted ${path_in_archive} from ${file_path} ."
}

function prepare_tiflash_layout() {
    local extracted_dir="tiflash"
    local normalized_dir="tiflash_dir"
    local normalized_binary="${normalized_dir}/tiflash"

    if [[ -d "${extracted_dir}" && ! -L "${extracted_dir}" ]]; then
        rm -rf "${normalized_dir}"
        mv -v "${extracted_dir}" "${normalized_dir}"
    fi

    if [[ ! -f "${normalized_binary}" ]]; then
        echo "Error: expected TiFlash binary at ${normalized_binary}" >&2
        exit 1
    fi

    chmod -R +x "${normalized_dir}"
    rm -rf "${extracted_dir}"
    ln -sfn "${normalized_binary}" "${extracted_dir}"
    echo "✅ prepared TiFlash binary symlink layout: ${extracted_dir} -> ${normalized_binary}"
}

function compute_tag_platform_suffix() {
    local os="$(uname | tr '[:upper:]' '[:lower:]')"
    local arch="$(compute_oci_arch_suffix)"
    echo "${os}_${arch}"
}

function main() {
    check_tools
    parse_cli_args "$@"

    if [[ -n "$TIDB" ]]; then
        echo "🚀 start download TiDB server"
        download_and_extract_with_path "$tidb_oci_url" '^tidb-v.+.tar.gz$' tidb.tar.gz tidb-server
        chmod +x tidb-server
        echo "🎉 download TiDB server success"
    fi
    if [[ -n "$DUMPLING" ]]; then
        echo "🚀 start download Dumpling"
        download_and_extract_with_path "$dumpling_oci_url" '^dumpling-v.+.tar.gz$' dumpling.tar.gz dumpling
        chmod +x dumpling
        echo "🎉 download Dumpling success"
    fi
    if [[ -n "$TIKV" ]]; then
        echo "🚀 start download TiKV server"
        download_and_extract_with_path "$tikv_oci_url" '^tikv-v.+.tar.gz$' tikv.tar.gz tikv-server
        chmod +x tikv-server
        echo "🎉 download TiKV server success"
    fi
    if [[ -n "$TIKV_WORKER" ]]; then
        echo "🚀 start download TiKV worker"
        download_and_extract_with_path "$tikv_worker_oci_url" '^tikv-worker-v.+.tar.gz$' tikv.tar.gz tikv-worker
        chmod +x tikv-worker
        echo "🎉 download TiKV worker success"
    fi

    if [[ -n "$TIKV_CTL" ]]; then
        echo "🚀 start download tikv-ctl"
        # tikv-ctl is provided in a separate tarball like "tikv-ctl-<version>-<os>-<arch>.tar.gz"
        # extract the `tikv-ctl` binary from that tarball
        download_and_extract_with_path "$tikv_ctl_oci_url" '^tikv-ctl-.+.tar.gz$' tikv-ctl.tar.gz tikv-ctl
        chmod +x tikv-ctl
        echo "🎉 download tikv-ctl success"
    fi
    if [[ -n "$PD" ]]; then
        echo "🚀 start download PD server"
        download_and_extract_with_path "$pd_oci_url" '^pd-v.+.tar.gz$' pd.tar.gz pd-server
        chmod +x pd-server
        echo "🎉 download PD server success"
    fi
    if [[ -n "$PD_CTL" ]]; then
        echo "🚀 start download pd-ctl"
        download_and_extract_with_path "$pd_ctl_oci_url" '^pd-ctl-v.+.tar.gz$' pd.tar.gz pd-ctl
        chmod +x pd-ctl
        echo "🎉 download pd-ctl success"
    fi
    if [[ -n "$TIFLASH" ]]; then
        echo "🚀 start download TiFlash"
        download_and_extract_with_path "$tiflash_oci_url" '^tiflash-v.+.tar.gz$' tiflash.tar.gz tiflash
        prepare_tiflash_layout
        ls -alh tiflash
        echo "🎉 download TiFlash success"
    fi
    if [[ -n "$TIPROXY" ]]; then
        echo "🚀 start download TiProxy"
        download_and_extract_with_path "$tiproxy_oci_url" '^tiproxy-v.+.tar.gz$' tiproxy.tar.gz tiproxy
        chmod +x tiproxy
        echo "🎉 download TiProxy success"
    fi
    if [[ -n "$TICDC" ]]; then
        echo "🚀 start download TiCDC"
        download_and_extract_with_path "$ticdc_oci_url" '^cdc-v.+.tar.gz$' cdc.tar.gz cdc
        chmod +x cdc
        echo "🎉 download TiCDC success"
    fi
    if [[ -n "$TICDC_NEW" ]]; then
        echo "🚀 start download TiCDC(new)"
        download_and_extract_with_path "$ticdc_new_oci_url" '^cdc-v.+.tar.gz$' cdc.tar.gz cdc
        chmod +x cdc
        echo "🎉 download TiCDC(new) success"
    fi
    if [[ -n "$TICI" ]]; then
        echo "🚀 start download TiCI"
        download_and_extract_with_path "$tici_oci_url" '^tici-v.+.tar.gz$' tici.tar.gz tici-server
        chmod +x tici-server
        echo "🎉 download TiCI success"
    fi
    if [[ -n "$MINIO" ]]; then
        echo "🚀 start download MinIO server and client"
        fetch_file_from_oci_artifact "$minio_oci_url" minio
        fetch_file_from_oci_artifact "$minio_oci_url" mc
        # mktemp creates files as 0600; keep binaries readable by the jnlp container.
        chmod a+rx minio mc
        echo "🎉 download MinIO server and client success"
    fi
    if [[ -n "$ETCDCTL" ]]; then
        echo "🚀 start download etcdctl"
        download "$etcd_oci_url" '^etcd-v.+.tar.gz$' etcd.tar.gz
        tar -zxf etcd.tar.gz
        mv etcd-*/etcdctl ./
        chmod +x etcdctl
        rm -rf etcd.tar.gz etcd-*
        echo "🎉 download etcdctl success"
    fi
    if [[ -n "$YCSB" ]]; then
        echo "🚀 start download go-ycsb"
        download_and_extract_with_path "$ycsb_oci_url" '^go-ycsb-.+.tar.gz$' go-ycsb.tar.gz go-ycsb
        chmod +x go-ycsb
        echo "🎉 download go-ycsb success"
    fi
    if [[ -n "$SCHEMA_REGISTRY" ]]; then
        echo "🚀 start download schema-registry"
        download "$schema_registry_oci_url" '^schema-registry.*.tar.gz$' schema-registry.tar.gz
        tar -zxf schema-registry.tar.gz --strip-components=1
        rm schema-registry.tar.gz
        chmod +x bin/*
        echo "🎉 download schema-registry success"
    fi
    if [[ -n "$SYNC_DIFF_INSPECTOR" ]]; then
        echo "🚀 start download sync-diff-inspector"
        if [[ "${SYNC_DIFF_INSPECTOR}" =~ ^v?[0-9]+\.[0-9]+\.[0-9]+ ]]; then
            download_and_extract_with_path "$sync_diff_inspector_oci_url" '^tidb-tools-v.+.tar.gz$' sync-diff-inspector.tar.gz sync_diff_inspector
        else
            download_and_extract_with_path "$sync_diff_inspector_oci_url" '^sync-diff-inspector-v.+.tar.gz$' sync-diff-inspector.tar.gz sync_diff_inspector
        fi
        chmod +x sync_diff_inspector
        echo "🎉 download sync-diff-inspector success"
    fi
    if [[ -n "$FAKE_GCS_SERVER" ]]; then
        echo "🚀 start download fake-gcs-server"
        download_and_extract_with_path "$fake_gcs_server_oci_url" '^fake-gcs-server_.+.tar.gz$' fake-gcs-server.tar.gz fake-gcs-server
        chmod +x fake-gcs-server
        echo "🎉 download fake-gcs-server success"
    fi
    if [[ -n "$KES" ]]; then
        echo "🚀 start download kes"
        fetch_file_from_oci_artifact "$kes_oci_url" kes
        chmod a+rx kes
        echo "🎉 download kes success"
    fi
    if [[ -n "$LICENSE_EYE" ]]; then
        echo "🚀 start download license-eye"
        fetch_file_from_oci_artifact "$license_eye_oci_url" '^license-eye$'
        chmod a+rx license-eye
        echo "🎉 download license-eye success"
    fi

    if [[ -n "$BRV408" ]]; then
        echo "🚀 start download br v4.0.8"
        # determine os and arch used by the tiup mirror naming
        os="$(uname | tr '[:upper:]' '[:lower:]')"
        arch="$(compute_oci_arch_suffix)"

        tarball="br-v4.0.8-${os}-${arch}.tar.gz"
        url="https://tiup-mirrors.pingcap.com/${tarball}"
        echo "Downloading ${url}"
        tmpdir="$(mktemp -d)"
        trap 'rm -rf -- "$tmpdir"' EXIT

        curl -fSL "${url}" -o "${tmpdir}/${tarball}"
        echo "Extracting br from ${tarball} ..."
        tar -zxf "${tmpdir}/${tarball}" -C "${tmpdir}"

        # find the binary named 'br' inside the extracted tree
        found="$(find "${tmpdir}" -type f -name br | head -n 1 || true)"
        if [[ -z "${found}" ]]; then
            echo "Error: br binary not found inside ${tarball}" >&2
            exit 1
        fi
        chmod +x "${found}"
        mv -v "${found}" brv4.0.8
        echo "🎉 download br v4.0.8 success"
    fi
}

function parse_cli_args() {
    for i in "$@"; do
    case $i in
        -tidb=*|--tidb=*)
        TIDB="${i#*=}"
        shift # past argument=value
        ;;
        -dumpling=*|--dumpling=*)
        DUMPLING="${i#*=}"
        shift # past argument=value
        ;;
        -pd=*|--pd=*)
        PD="${i#*=}"
        shift # past argument=value
        ;;
        -pd-ctl=*|--pd-ctl=*)
        PD_CTL="${i#*=}"
        shift # past argument=value
        ;;
        -tikv=*|--tikv=*)
        TIKV="${i#*=}"
        shift # past argument=value
        ;;
        -tikv-worker=*|--tikv-worker=*)
        TIKV_WORKER="${i#*=}"
        shift # past argument=value
        ;;
        -tikv-ctl=*|--tikv-ctl=*)
        TIKV_CTL="${i#*=}"
        shift # past argument=value
        ;;
        -tiflash=*|--tiflash=*)
        TIFLASH="${i#*=}"
        shift # past argument=value
        ;;
        -tiproxy=*|--tiproxy=*)
        TIPROXY="${i#*=}"
        shift # past argument=value
        ;;
        -ticdc=*|--ticdc=*)
        TICDC="${i#*=}"
        shift # past argument=value
        ;;
        -ticdc-new=*|--ticdc-new=*)
        TICDC_NEW="${i#*=}"
        shift # past argument=value
        ;;
        -tici=*|--tici=*)
        TICI="${i#*=}"
        shift # past argument=value
        ;;
        -minio=*|--minio=*)
        MINIO="${i#*=}"
        shift # past argument=value
        ;;
        -etcdctl=*|--etcdctl=*)
        ETCDCTL="${i#*=}"
        shift # past argument=value
        ;;
        -ycsb=*|--ycsb=*)
        YCSB="${i#*=}"
        shift # past argument=value
        ;;
        -schema-registry=*|--schema-registry=*)
        SCHEMA_REGISTRY="${i#*=}"
        shift # past argument=value
        ;;
        -sync-diff-inspector=*|--sync-diff-inspector=*)
        SYNC_DIFF_INSPECTOR="${i#*=}"
        shift # past argument=value
        ;;
        -fake-gcs-server=*|--fake-gcs-server=*)
        FAKE_GCS_SERVER="${i#*=}"
        shift # past argument=value
        ;;
        -kes=*|--kes=*)
        KES="${i#*=}"
        shift # past argument=value
        ;;
        -license-eye=*|--license-eye=*)
        LICENSE_EYE="${i#*=}"
        shift # past argument=value
        ;;
        -brv408|--brv408)
        BRV408=YES
        shift # past argument (no value)
        ;;
        --default)
        DEFAULT=YES
        shift # past argument with no value
        ;;
        -*|--*)
        echo "Unknown option $i"
        exit 1
        ;;
        *)
        ;;
    esac
    done

    [[ -n "${TIDB}" ]]          && echo "TIDB        = ${TIDB}"
    [[ -n "${DUMPLING}" ]]      && echo "DUMPLING    = ${DUMPLING}"
    [[ -n "${TIKV}" ]]          && echo "TIKV        = ${TIKV}"
    [[ -n "${TIKV_WORKER}" ]]   && echo "TIKV_WORKER = ${TIKV_WORKER}"
    [[ -n "${TIKV_CTL}" ]]      && echo "TIKV_CTL    = ${TIKV_CTL}"
    [[ -n "${PD}" ]]            && echo "PD          = ${PD}"
    [[ -n "${PD_CTL}" ]]        && echo "PD_CTL      = ${PD_CTL}"
    [[ -n "${TIFLASH}" ]]       && echo "TIFLASH     = ${TIFLASH}"
    [[ -n "${TIPROXY}" ]]       && echo "TIPROXY     = ${TIPROXY}"
    [[ -n "${TICDC}" ]]         && echo "TICDC       = ${TICDC}"
    [[ -n "${TICDC_NEW}" ]]     && echo "TICDC_NEW   = ${TICDC_NEW}"
    [[ -n "${TICI}" ]]          && echo "TICI        = ${TICI}"
    [[ -n "${MINIO}" ]]         && echo "MINIO       = ${MINIO}"
    [[ -n "${ETCDCTL}" ]]       && echo "ETCDCTL     = ${ETCDCTL}"
    [[ -n "${YCSB}" ]]          && echo "YCSB        = ${YCSB}"
    [[ -n "${SCHEMA_REGISTRY}" ]] && echo "SCHEMA_REGISTRY = ${SCHEMA_REGISTRY}"
    [[ -n "${SYNC_DIFF_INSPECTOR}" ]] && echo "SYNC_DIFF_INSPECTOR = ${SYNC_DIFF_INSPECTOR}"
    [[ -n "${FAKE_GCS_SERVER}" ]] && echo "FAKE_GCS_SERVER = ${FAKE_GCS_SERVER}"
    [[ -n "${KES}" ]] && echo "KES = ${KES}"
    [[ -n "${LICENSE_EYE}" ]] && echo "LICENSE_EYE = ${LICENSE_EYE}"
    [[ -n "${BRV408}" ]] && echo "BRV408      = ${BRV408}"

    if [[ -n $1 ]]; then
        echo "Last line of file specified as non-opt/last argument:"
        tail -1 $1
    fi

    # get the tag suffix by current runtime os and arch, it will be "[linux|darwin]_[amd64|arm64]" format.
    local tag_suffix=$(compute_tag_platform_suffix)
    registry_host="${OCI_ARTIFACT_HOST:-us-docker.pkg.dev/pingcap-testing-account/hub}"
    registry_host_community="${OCI_ARTIFACT_HOST_COMMUNITY:-us-docker.pkg.dev/pingcap-testing-account/hub}"
    # dev registry for pre-built binaries
    registry_host_dev="${OCI_ARTIFACT_HOST_DEV:-us-docker.pkg.dev/pingcap-testing-account/dev}"
    registry_host_hotfix="${OCI_ARTIFACT_HOST_HOTFIX:-${registry_host%/*}/hotfix}"

    # Build OCI URL from registry, image path, and tag value.
    # If the tag value starts with "@", it is a pre-built binary marker:
    #   - Strip the "@" prefix to get the raw tag
    #   - Strip any trailing "_<os>_<arch>" suffix (e.g., _linux_amd64) if present
    #   - Use the dev registry instead of the hub registry
    #   - Do NOT append any suffix (the tag is already the complete OCI tag)
    function build_oci_url() {
        local registry="$1"
        local image_path="$2"
        local tag_value="$3"
        local tag_suffix="$4"
        local real_tag
        if [[ "${tag_value}" == @* ]]; then
            real_tag="${tag_value#@}"
            # Strip "_<os>_<arch>" suffix if present
            real_tag="${real_tag%_${tag_suffix}}_${tag_suffix}"
            echo "${registry_host_dev}/${image_path}:${real_tag}"
        else
            real_tag="${tag_value%_${tag_suffix}}"
            if [[ "${real_tag}" =~ ^release-[0-9]+\.[0-9]+-[0-9]{8}-v[0-9]+\.[0-9]+\.[0-9]+(-.+)?$ ]] ||
                [[ "${real_tag}" =~ ^release-[0-9]+\.[0-9]+\.[0-9]+-release\.[0-9]+-[0-9]{8}(-.+)?$ ]] ||
                [[ "${real_tag}" =~ ^v[0-9]+\.[0-9]+\.[0-9]+-[0-9]{8}-[0-9a-f]{6,}$ ]]; then
                registry="${registry_host_hotfix}"
            fi
            echo "${registry}/${image_path}:${real_tag}_${tag_suffix}"
        fi
    }

    tidb_oci_url="$(build_oci_url "${registry_host}" "pingcap/tidb/package" "${TIDB}" "${tag_suffix}")"
    dumpling_oci_url="$(build_oci_url "${registry_host}" "pingcap/tidb/package" "${DUMPLING}" "${tag_suffix}")"
    tiflash_oci_url="$(build_oci_url "${registry_host}" "pingcap/tiflash/package" "${TIFLASH}" "${tag_suffix}")"
    tikv_oci_url="$(build_oci_url "${registry_host}" "tikv/tikv/package" "${TIKV}" "${tag_suffix}")"
    tikv_worker_oci_url="$(build_oci_url "${registry_host}" "tikv/tikv/package" "${TIKV_WORKER}" "${tag_suffix}")"
    tikv_ctl_oci_url="$(build_oci_url "${registry_host}" "tikv/tikv/package" "${TIKV_CTL}" "${tag_suffix}")"
    pd_oci_url="$(build_oci_url "${registry_host}" "tikv/pd/package" "${PD}" "${tag_suffix}")"
    pd_ctl_oci_url="$(build_oci_url "${registry_host}" "tikv/pd/package" "${PD_CTL}" "${tag_suffix}")"
    ticdc_oci_url="$(build_oci_url "${registry_host}" "pingcap/tiflow/package" "${TICDC}" "${tag_suffix}")"
    ticdc_new_oci_url="$(build_oci_url "${registry_host}" "pingcap/ticdc/package" "${TICDC_NEW}" "${tag_suffix}")"
    tici_oci_url="$(build_oci_url "${registry_host}" "pingcap/tici/package" "${TICI}" "${tag_suffix}")"
    tiproxy_oci_url="$(build_oci_url "${registry_host}" "pingcap/tiproxy/package" "${TIPROXY}" "${tag_suffix}")"
    # sync-diff-inspector: semver tags come from tidb-tools, non-semver (e.g. master) from tiflow
    if [[ "${SYNC_DIFF_INSPECTOR}" =~ ^v?[0-9]+\.[0-9]+\.[0-9]+ ]]; then
        sync_diff_inspector_oci_url="$(build_oci_url "${registry_host_community}" "pingcap/tidb-tools/package" "${SYNC_DIFF_INSPECTOR}" "${tag_suffix}")"
    else
        sync_diff_inspector_oci_url="$(build_oci_url "${registry_host_community}" "pingcap/tiflow/package" "${SYNC_DIFF_INSPECTOR}" "${tag_suffix}")"
    fi

    # third party or public test tools.
    minio_oci_url="$(build_oci_url "${registry_host_community}" "pingcap/third-party/minio" "${MINIO}" "${tag_suffix}")"
    etcd_oci_url="$(build_oci_url "${registry_host_community}" "pingcap/third-party/etcd" "${ETCDCTL}" "${tag_suffix}")"
    ycsb_oci_url="$(build_oci_url "${registry_host_community}" "pingcap/go-ycsb/package" "${YCSB}" "${tag_suffix}")"
    schema_registry_oci_url="$(build_oci_url "${registry_host_community}" "pingcap/third-party/schema-registry" "${SCHEMA_REGISTRY}" "${tag_suffix}")"
    fake_gcs_server_oci_url="$(build_oci_url "${registry_host_community}" "pingcap/third-party/fake-gcs-server" "${FAKE_GCS_SERVER}" "${tag_suffix}")"
    kes_oci_url="$(build_oci_url "${registry_host_community}" "pingcap/third-party/kes" "${KES}" "${tag_suffix}")"
    license_eye_oci_url="$(build_oci_url "${registry_host_community}" "pingcap/third-party/license-eye" "${LICENSE_EYE}" "${tag_suffix}")"
}

function check_tools() {
    command -v oras >/dev/null || { echo "Error: 'oras' not found"; exit 1; }
    command -v yq >/dev/null || { echo "Error: 'yq' not found"; exit 1; }
    command -v tar >/dev/null || { echo "Error: 'tar' not found"; exit 1; }
}

main "$@"
