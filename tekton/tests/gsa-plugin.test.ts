import { assert, assertEquals } from "jsr:@std/assert@1.0.11";
import {
  evaluate,
  filter,
  load,
  overlay,
  payload,
  sha,
  type Trigger,
} from "./trigger-test-utils.ts";

const task = load<{
  spec: {
    steps: {
      name: string;
      when: ({ input: string; operator: string; values: string[] } | {
        cel: string;
      })[];
      script: string;
      env: { name: string; value: string }[];
    }[];
  };
}>("tekton/v1/tasks/pingcap-git-clone.yaml");
const repo = "pingcap/tidb-ghsa-aaaa-bbbb-cccc";
const url = "https://github.com/" + repo + ".git";
const trigger = load<Trigger>(
  "tekton/v1/triggers/triggers/env-gcp/_/fake-github/fake-github-gsa.yaml",
);

Deno.test("All plugin steps accept TiDB Enterprise forks and retain the source boundary", () => {
  const steps = task.spec.steps.filter((s) => s.name.endsWith("-external"));
  assertEquals(steps.map((s) => s.name), [
    "init-external",
    "resolve-external",
    "clone-external",
  ]);
  for (
    const [source, enabled, want] of [
      [url, "true", true],
      [url, "false", false],
      ["https://github.com/pingcap/tidb", "true", true],
      ["https://github.com/pingcap/tidb.git", "true", true],
      ["git@github.com:pingcap/tidb.git", "true", true],
      ["ssh://git@github.com/pingcap/tidb.git", "true", true],
      [url.replace("pingcap/", "other/"), "true", false],
      [url.replace("tidb-", "tiflash-"), "true", false],
      [url.replace("cccc", "ccc"), "true", false],
      [url + ".evil", "true", false],
    ] as const
  ) {
    const expand = (v: string) =>
      v.replaceAll("$(params.url)", source).replaceAll(
        "$(params.fetch-external)",
        enabled,
      );
    for (const step of steps) {
      assertEquals(
        step.when.every((w) =>
          "cel" in w
            ? evaluate(expand(w.cel), {}) === true
            : w.operator === "in" && w.values.includes(expand(w.input))
        ),
        want,
        step.name + " " + source,
      );
    }
  }
});

Deno.test("GSA TiDB Enterprise keeps the PR identity separate from plugin resolution", () => {
  const body = payload(repo, "pr");
  body.tibuild = { scenario: "gsa" };
  const base = "release-8.5-20260101-v8.5.6";
  body.pull_request = { number: 42n, head: { sha }, base: { ref: base } };
  for (const arch of ["amd64", "arm64"]) {
    const header = {
      "ce-type": "net.pingcap.tibuild.devbuild.pull_request",
      "ce-paramplatform": "linux/" + arch,
      "ce-paramprofile": "enterprise",
    };
    assert(filter(trigger, body, header));
    assertEquals(overlay(trigger, "source", body, header, "ref"), base);
    assertEquals(
      overlay(trigger, "custom-params", body, header, "fetch-external"),
      "true",
    );
    assertEquals(
      overlay(trigger, "custom-params", body, {
        ...header,
        "ce-paramprofile": "community",
      }, "fetch-external"),
      "false",
    );
  }
});

Deno.test("Pinned GSA refspec preserves PR tags on initial builds and reruns", () => {
  const version = load<{ spec: { steps: { name: string; script: string }[] } }>(
    "tekton/v1/tasks/pingcap-get-set-release-version.yaml",
  );
  const script = version.spec.steps.find((s) => s.name === "set-ref")!.script;
  const output = Deno.makeTempFileSync();
  function buildRef(ref: string, refspec: string) {
    Deno.writeTextFileSync(output, "");
    const result = new Deno.Command("sh", {
      args: ["-c", script],
      env: { GIT_REF: ref, GIT_REFSPEC: refspec, BUILD_REF_RESULT: output },
    }).outputSync();
    assert(result.success, new TextDecoder().decode(result.stderr));
    return Deno.readTextFileSync(output);
  }
  try {
    for (const base of ["release-8.5", "", undefined]) {
      const body = payload(repo, "pr");
      body.tibuild = { scenario: "gsa" };
      const pr = { number: 42n, head: { sha } };
      body.pull_request = base === undefined
        ? pr
        : { ...pr, base: { ref: base } };
      const ref = overlay(trigger, "source", body, {}, "ref") as string;
      const refspec = overlay(trigger, "source", body, {}, "refspec") as string;
      assertEquals(ref, base || "pull/42");
      assertEquals(overlay(trigger, "source", body, {}, "revision"), sha);
      assertEquals(refspec, "+" + sha + ":pull/42");
      assertEquals(buildRef(ref, refspec), "pull/42");
    }
    assertEquals(buildRef("main", "refs/pull/7/head:pull/7"), "pull/7");
    assertEquals(buildRef("main", "+refs/heads/*:refs/heads/*"), "main");
    assertEquals(buildRef("main", "+" + sha + ":refs/heads/main"), "main");
    assertEquals(buildRef("main", "+:pull/42"), "main");
    assertEquals(buildRef("main", "+" + sha + ":pull/42-extra"), "main");
  } finally {
    Deno.removeSync(output);
  }
});

const resolver = task.spec.steps.find((s) => s.name === "resolve-external")!;

function resolverEnv(params: Record<string, string>) {
  return Object.fromEntries(resolver.env.map((e) => [
    e.name,
    e.value.replace(/\$\(params\.([\w-]+)\)/g, (_, key) => params[key] ?? ""),
  ]));
}

Deno.test("Plugin resolver uses the explicit ref, PR base or pinned hotfix on rerun", () => {
  const dir = Deno.makeTempDirSync();
  try {
    const script = resolver.script.replaceAll("/workspace/", dir + "/");
    const base = "release-8.5-20260101-v8.5.6";
    for (
      const [ref, override, tag, want, source = url] of [
        [base, "", "v8.5.6-20260102-abcdef0-1-g1234567", "release-8.5.6"],
        [base, "custom", "v8.5.6", "custom"],
        ["release-8.5", "", "v8.5.6", "release-8.5"],
        ["master", "", "v9.0.0", "master"],
        ["pull/42", "", "v8.5.6-20260102-abcdef0-1-g1234567", "release-8.5.6"],
        ["pull/42", "", "1234567", ""],
        ["pull/42", "custom", "1234567", "custom"],
        [
          base,
          "",
          "v8.5.6",
          "release-8.5.6",
          "https://github.com/pingcap/tidb.git",
        ],
        [
          "release-8.5",
          "",
          "v8.5.6",
          "release-8.5",
          "https://github.com/pingcap/tidb.git",
        ],
      ]
    ) {
      const params: Record<string, string> = {
        "git-ref": ref,
        "url": source,
        "external-git-ref": override,
        "external-git-url":
          "https://github.com/pingcap-inc/enterprise-plugin.git",
      };
      const result = new Deno.Command("sh", {
        cwd: dir,
        args: [
          "-c",
          'git() { if [ "$1" = describe ]; then echo "$TAG"; fi; }\n' + script,
        ],
        env: { ...resolverEnv(params), TAG: tag },
      }).outputSync();
      assertEquals(
        result.success,
        !!want,
        new TextDecoder().decode(result.stderr),
      );
      if (want) {
        assertEquals(
          Deno.readTextFileSync(dir + "/pingcap-external-revision"),
          want,
        );
      }
    }
  } finally {
    Deno.removeSync(dir, { recursive: true });
  }
});

Deno.test("Hotfix tags use the shared Git config and only fall back after a successful lookup", () => {
  const dir = Deno.makeTempDirSync();
  try {
    // Only the shared home can resolve this URL. No network or credentials needed.
    const home = dir + "/shared";
    Deno.mkdirSync(home);
    const tag = "v8.5.8-20261224-530669a";
    const setup = new Deno.Command("sh", {
      cwd: dir,
      env: { HOME: home, GIT_CONFIG_NOSYSTEM: "1" },
      args: [
        "-ec",
        `
        git init -q
        git -c user.name=test -c user.email=test@example.com commit -qm test --allow-empty
        git branch release-8.5
        git branch release-8.5.8
        git config --global url."$PWD".insteadOf plugin:repo
      `,
      ],
    }).outputSync();
    assert(setup.success, new TextDecoder().decode(setup.stderr));

    for (
      const [ref, remote, want, diagnostic] of [
        [tag, "plugin:repo", "release-8.5.8"],
        ["v8.5.9-20261224-abcdef0", "plugin:repo", "release-8.5"],
        [
          "v8.4.1-20261224-abcdef0",
          "plugin:repo",
          "",
          "No plugin branch found",
        ],
        [tag, dir + "/missing", "", "Failed to query plugin branches"],
      ]
    ) {
      const result = new Deno.Command("sh", {
        cwd: dir,
        args: ["-c", resolver.script.replaceAll("/workspace/", dir + "/")],
        env: {
          HOME: dir,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_ALLOW_PROTOCOL: "file",
          ...resolverEnv({
            "userHome": home,
            "git-ref": ref,
            "url": "https://github.com/pingcap/tidb.git",
            "external-git-url": remote,
          }),
        },
      }).outputSync();
      const error = new TextDecoder().decode(result.stderr);
      assertEquals(result.success, !!want, error);
      if (want) {
        assertEquals(
          Deno.readTextFileSync(dir + "/pingcap-external-revision"),
          want,
          error,
        );
        Deno.removeSync(dir + "/pingcap-external-revision");
      } else {
        assert(error.includes(diagnostic), error);
      }
    }
  } finally {
    Deno.removeSync(dir, { recursive: true });
  }
});
