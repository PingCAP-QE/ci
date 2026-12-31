import { assert, assertEquals } from "jsr:@std/assert@1.0.11";
import { load } from "./trigger-test-utils.ts";

const upload = "pingcap-upload-offline-package";
const { script } = load<{ spec: { steps: { script: string }[] } }>(
  `tekton/v1/tasks/release/${upload}.yaml`,
).spec.steps[0];

Deno.test("each GA upload reads from its compose task's registry", () => {
  type Task = {
    name: string;
    taskRef: { name: string };
    runAfter: string[];
    params: { name: string; value: string }[];
  };
  const { tasks } = load<{ spec: { tasks: Task[] } }>(
    "tekton/v1/pipelines/pingcap-release-ga.yaml",
  ).spec;
  const uploads = tasks.filter((t) => t.taskRef.name === upload);
  assertEquals(uploads.length, 6);
  for (const task of uploads) {
    const compose = tasks.find((t) => t.name === task.runAfter[0])!;
    const registry = compose.params.find((p) => p.name === "registry")!.value;
    assertEquals(
      task.params.find((p) => p.name === "oci-repo")!.value,
      registry + "/pingcap/offline-package",
    );
  }
  assert(!script.includes("dl.dl.svc"));
});

Deno.test("offline uploads use layer digests and verify all pairs before S3", async (t) => {
  const dir = Deno.makeTempDirSync();
  const repo =
    "us-docker.pkg.dev/pingcap-testing-account/hub/pingcap/offline-package";
  const file = "tidb-dm-v1.0.0-pre-linux-arm64.tar.gz";
  const digest = "sha256:" + "a".repeat(64);
  const checksum = "sha256:" + "b".repeat(64);
  const layer = (title: string, digest: string) => ({
    annotations: { "org.opencontainers.image.title": title },
    digest,
  });
  const archive = layer(file, digest);
  const sum = layer(file + ".sha256", checksum);
  const write = (name: string, contents: string) =>
    Deno.writeTextFileSync(dir + "/" + name, contents, { mode: 0o700 });
  try {
    write("upload", script);
    write("credentials", "");
    write("config", "");
    write("bucket_name", "test");
    write(
      "aws",
      `#!/bin/sh
case "$1" in
  configure) exit 0 ;;
  s3) echo "$*" >> "$HOME/uploads" ;;
  *) exit 1 ;;
esac
`,
    );
    write(
      "oras",
      `#!/bin/sh
set -eu
case "$1 $2" in
  'manifest fetch')
    test "$3" = "$OCI_REPO:v1.0.0-pre-dm_linux_arm64"
    test "$4" = "-o"
    cp "$HOME/manifest" "$5" ;;
  'blob fetch')
    test "$3" = "--output"
    case "$5" in
      "$OCI_REPO@${digest}") printf package > "$4" ;;
      "$OCI_REPO@${checksum}") printf "$SUM_INPUT" | sha256sum | cut -d ' ' -f1 > "$4" ;;
      *) exit 1 ;;
    esac ;;
  *) exit 1 ;;
esac
`,
    );
    for (
      const [name, layers, ok] of [
        ["release", [archive, sum], true],
        ["dry-run", [sum, archive], true],
        ["empty", [], false],
        ["missing checksum", [archive], false],
        ["corrupt", [archive, sum], false],
        ["duplicate", [archive, sum, sum], false],
        ["unsafe title", [layer("../" + file, digest), sum], false],
        ["failed fetch", [
          archive,
          layer(file + ".sha256", "sha256:" + "c".repeat(64)),
        ], false],
      ] as const
    ) {
      await t.step(name, () => {
        write("manifest", JSON.stringify({ layers }));
        write("uploads", "");
        const result = new Deno.Command("sh", {
          args: ["-c", "./upload"],
          cwd: dir,
          env: {
            PATH: dir + ":" + Deno.env.get("PATH"),
            HOME: dir,
            SECRETS_DIR: dir,
            OCI_REPO: repo,
            VERSION: "v1.0.0-pre",
            EDITION: "dm",
            OS: "linux",
            ARCH: "arm64",
            SUM_INPUT: name === "corrupt" ? "other" : "package",
            DRY_RUN: String(name === "dry-run"),
          },
        }).outputSync();
        assertEquals(
          result.success,
          ok,
          new TextDecoder().decode(result.stderr),
        );
        const prefix = name === "dry-run" ? "fake-release/" : "";
        assertEquals(
          Deno.readTextFileSync(dir + "/uploads"),
          ok
            ? [file, file + ".sha256"].map((f) =>
              `s3 cp ${f} s3://test/${prefix}${
                f.replace("-pre", "")
              } --acl public-read\n`
            ).join("")
            : "",
        );
      });
    }
  } finally {
    Deno.removeSync(dir, { recursive: true });
  }
});
