#!/usr/bin/env python3

import os
from pathlib import Path
import subprocess
import unittest


ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / "scripts/artifacts/download_pingcap_oci_artifact.sh"


class ArtifactRegistryTest(unittest.TestCase):
    def resolve(self, *args, platform="linux_amd64", **overrides):
        environment = {
            key: value for key, value in os.environ.items()
            if not key.startswith("OCI_ARTIFACT_HOST")
        }
        environment.update(overrides)
        environment["TEST_ARTIFACT_PLATFORM"] = platform
        result = subprocess.run(
            [
                "bash", "-c",
                'source <(sed \'$d\' "$1")\n'
                'compute_tag_platform_suffix() { echo "$TEST_ARTIFACT_PLATFORM"; }\n'
                'shift\n'
                'parse_cli_args "$@" >/dev/null\n'
                'printf "%s\\n" "$tikv_oci_url" "$tikv_ctl_oci_url" "$pd_oci_url" "$minio_oci_url"',
                "test", str(SCRIPT), *args,
            ],
            env=environment, text=True, capture_output=True, check=True,
        )
        return result.stdout.splitlines()

    def test_hotfix_branches_and_anchor_tags_use_hotfix(self):
        for tag in [
            "release-8.5-20251208-v8.5.4",
            "release-8.5-20251208-v8.5.4-extra",
            "release-8.5.4-release.1-20251208",
            "release-8.5.4-release.1-20251208-extra",
            "v8.5.4-20251208-016b3c3",
            "v8.5.4-20251208-016b3c3_linux_amd64",
            "v8.5.4-20251208-016b3c3f9bfb906df9187063476171a211e1af44",
            "release-8.5-20251208-v8.5.4_linux_amd64",
        ]:
            with self.subTest(tag=tag):
                normalized = tag.removesuffix("_linux_amd64")
                self.assertEqual(
                    self.resolve(f"--tikv={tag}")[0],
                    "us-docker.pkg.dev/pingcap-testing-account/hotfix/tikv/tikv/package:"
                    f"{normalized}_linux_amd64",
                )

    def test_regular_refs_and_official_release_tags_keep_original_registry(self):
        for tag in [
            "master", "release-8.5", "release-8.5.4", "v8.5.4",
            "v8.5.4-release.1", "v8.5.4-release.1-20251208-016b3c3",
            "v8.5.4-rc.1", "release-nextgen-202603",
            "release-8.5-20251208-v8.5", "v8.5.4-20251208-not-a-sha",
        ]:
            with self.subTest(tag=tag):
                self.assertEqual(
                    self.resolve(f"--tikv={tag}")[0],
                    "us-docker.pkg.dev/pingcap-testing-account/hub/tikv/tikv/package:"
                    f"{tag}_linux_amd64",
                )

    def test_mixed_components_preserve_mirror_and_community_registry(self):
        urls = self.resolve(
            "--tikv=release-8.5-20251208-v8.5.4",
            "--tikv-ctl=release-8.5-20251208-v8.5.4",
            "--pd=release-8.5", "--minio=RELEASE.2020-02-27T00-23-05Z",
            OCI_ARTIFACT_HOST="cr-qcloud.pingcap.net/mirrors/hub",
            OCI_ARTIFACT_HOST_COMMUNITY="community.example/mirrors/hub",
        )
        self.assertEqual(urls, [
            "cr-qcloud.pingcap.net/mirrors/hotfix/tikv/tikv/package:release-8.5-20251208-v8.5.4_linux_amd64",
            "cr-qcloud.pingcap.net/mirrors/hotfix/tikv/tikv/package:release-8.5-20251208-v8.5.4_linux_amd64",
            "cr-qcloud.pingcap.net/mirrors/hub/tikv/pd/package:release-8.5_linux_amd64",
            "community.example/mirrors/hub/pingcap/third-party/minio:RELEASE.2020-02-27T00-23-05Z_linux_amd64",
        ])

    def test_explicit_hotfix_registry_is_respected(self):
        self.assertEqual(
            self.resolve(
                "--tikv=v8.5.4-20251208-016b3c3",
                OCI_ARTIFACT_HOST_HOTFIX="hotfix.example/custom",
            )[0],
            "hotfix.example/custom/tikv/tikv/package:v8.5.4-20251208-016b3c3_linux_amd64",
        )

    def test_prebuilt_marker_keeps_dev_priority(self):
        self.assertEqual(
            self.resolve(
                "--tikv=@release-8.5-20251208-v8.5.4_linux_amd64",
                OCI_ARTIFACT_HOST_DEV="dev.example/packages",
            )[0],
            "dev.example/packages/tikv/tikv/package:release-8.5-20251208-v8.5.4_linux_amd64",
        )

    def test_hotfix_platform_suffix_is_not_duplicated(self):
        for platform in ["linux_amd64", "linux_arm64", "darwin_arm64"]:
            with self.subTest(platform=platform):
                self.assertEqual(
                    self.resolve(
                        f"--tikv=v8.5.4-20251208-016b3c3_{platform}",
                        platform=platform,
                    )[0],
                    "us-docker.pkg.dev/pingcap-testing-account/hotfix/tikv/tikv/package:"
                    f"v8.5.4-20251208-016b3c3_{platform}",
                )


if __name__ == "__main__":
    unittest.main()
