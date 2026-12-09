import { assertEquals } from "jsr:@std/assert@1.0.11";
import {
  filter,
  load,
  overlay,
  payload,
  type Trigger,
} from "./trigger-test-utils.ts";

const trigger = load<Trigger>(
  "tekton/v1/triggers/triggers/env-gcp/_/git-push-branch-build-failpoint.yaml",
);

Deno.test("TiCDC maintained branches trigger the failpoint image build", () => {
  for (const branch of ["master", "release-8.5", "release-9.0-beta.1"]) {
    const body = {
      ...payload("pingcap/ticdc", "push"),
      ref: `refs/heads/${branch}`,
    };
    assertEquals(filter(trigger, body), true, branch);
    assertEquals(overlay(trigger, "timeout", body, {}), "30m");
    assertEquals(overlay(trigger, "source-ws-size", body, {}), "50Gi");
    assertEquals(overlay(trigger, "builder-resources-cpu", body, {}), "4");
    assertEquals(
      overlay(trigger, "builder-resources-memory", body, {}),
      "16Gi",
    );
  }
  assertEquals(
    trigger.spec.bindings?.find((binding) => binding.name === "profile")?.value,
    "failpoint",
  );
});

Deno.test("TiCDC failpoint builds reject forks and non-branch refs", () => {
  const body = {
    ...payload("pingcap/ticdc", "push"),
    ref: "refs/heads/master",
  };
  for (const repo of ["untrusted/ticdc", "pingcap/not-ticdc"]) {
    assertEquals(
      filter(trigger, { ...payload(repo, "push"), ref: body.ref }),
      false,
    );
  }
  for (
    const ref of ["refs/tags/v8.5.8", "refs/pull/7036/head", "refs/heads/test"]
  ) {
    assertEquals(filter(trigger, { ...body, ref }), false, ref);
  }
});
