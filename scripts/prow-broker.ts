// Jobs mount only their own projected identity. Never send it through a redirect.
export async function issue(
  repo: string,
  permissions: Record<string, "read" | "write">,
  identity = () => Deno.readTextFile("/var/run/prow-broker/token"),
  request = fetch,
  repositories?: string[],
) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error("Invalid repository");
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) {
      await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
    }
    const jwt = (await identity()).trim();
    if (!jwt) throw new Error("Missing identity");
    const response = await request(
      "https://github-token-broker-gcp.pingcap.net/v1/token",
      {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(30000),
        headers: {
          Authorization: "Bearer " + jwt,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ repo, permissions, repositories }),
      },
    ).catch(() => null);
    if (!response) continue;
    const result = await response.json().catch(() => null);
    if (
      response.status === 200 && result?.expires_at &&
      typeof result.token === "string" && /^[\w.-]+$/.test(result.token)
    ) {
      return result.token as string;
    }
    if (
      response.status === 403 &&
      result?.message === "repository-scoped App authorization is unavailable"
    ) continue;
    if (![408, 429, 500, 502, 503, 504].includes(response.status)) {
      throw new Error(
        "Broker rejected request or returned invalid credentials (HTTP " +
          response.status + ")",
      );
    }
  }
  throw new Error("Broker unavailable");
}

export const writer = { contents: "write", pull_requests: "write" } as const;
