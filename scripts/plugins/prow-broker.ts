// Only for reviewed Prow postsubmits with a repository-specific ServiceAccount.
export async function issueRepoWriter(repo: string): Promise<string> {
  const identity = (await Deno.readTextFile(
    "/var/run/secrets/kubernetes.io/serviceaccount/token",
  )).trim();
  const response = await fetch(
    "https://github-token-broker-gcp.pingcap.net/v1/token",
    {
      method: "POST",
      redirect: "error",
      headers: {
        Authorization: `Bearer ${identity}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        repo,
        permissions: { contents: "write", pull_requests: "write" },
      }),
    },
  );
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`GitHub token broker returned HTTP ${response.status}`);
  }
  const { token } = await response.json();
  if (typeof token !== "string" || !token.trim()) {
    throw new Error("Missing GitHub installation token");
  }
  return token;
}
