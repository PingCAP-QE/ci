#!/usr/bin/env bash
# Compatibility entry point for callers using the workspace checkout.
set -euo pipefail
exec bash "$(dirname "$0")/../../../libraries/tipipeline/resources/scripts/prepare-bazel-workspace.sh" "$@"
