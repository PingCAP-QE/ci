import { issueRepoWriter } from "./prow-broker.ts";

Deno.test("request only the target repo and fail closed on broker errors", async () => {
  const read = Deno.readTextFile;
  const fetch = globalThis.fetch;
  try {
    Deno.readTextFile = () => Promise.resolve("test-identity\n");
    let response = Response.json({ token: "test-result" });
    globalThis.fetch = (url, init) => {
      const request = new Request(url, init);
      if (
        request.url !==
          "https://github-token-broker-gcp.pingcap.net/v1/token" ||
        request.method !== "POST" || request.redirect !== "error" ||
        request.headers.get("Authorization") !== "Bearer test-identity" ||
        init?.body !== JSON.stringify({
            repo: "pingcap/tidb",
            permissions: { contents: "write", pull_requests: "write" },
          })
      ) throw new Error("unexpected broker request");
      return Promise.resolve(response);
    };
    if (await issueRepoWriter("pingcap/tidb") !== "test-result") {
      throw new Error("wrong result");
    }
    for (response of [new Response(null, { status: 403 }), Response.json({})]) {
      try {
        await issueRepoWriter("pingcap/tidb");
      } catch (error) {
        if (
          error instanceof Error &&
          /HTTP 403|Missing GitHub/.test(error.message)
        ) continue;
        throw error;
      }
      throw new Error("accepted invalid response");
    }
  } finally {
    Deno.readTextFile = read;
    globalThis.fetch = fetch;
  }
});
