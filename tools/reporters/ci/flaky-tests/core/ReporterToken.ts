export async function issueToken(
  repo: string,
  identity: string,
  cseId?: string,
  request = fetch,
): Promise<string> {
  if (
    cseId !== undefined
      ? cseId !== "492109999"
      : !["pingcap/tidb", "tikv/pd"].includes(repo)
  ) {
    throw new Error("Unexpected reporter target");
  }
  const response = await request(
    "https://github-token-broker-qcloud.pingcap.net/v1/token",
    {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(15000),
      headers: {
        Authorization: `Bearer ${identity}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ repo, permissions: { issues: "write" } }),
    },
  );
  if (!response.ok) {
    throw new Error(`Reporter broker returned HTTP ${response.status}`);
  }
  const { token } = await response.json();
  if (typeof token !== "string" || !token.trim()) {
    throw new Error("Missing reporter token");
  }
  if (cseId) {
    // Keep private case data out of an unrelated repo after a rename or transfer.
    const metadata = await request(
      `https://api.github.com/repositories/${cseId}`,
      {
        redirect: "error",
        signal: AbortSignal.timeout(15000),
        headers: { Authorization: `Bearer ${token}` },
      },
    );
    if (!metadata.ok) throw new Error("Repository lookup failed");
    const { id, full_name } = await metadata.json();
    if (id !== Number(cseId) || full_name !== repo) {
      throw new Error("Reporter repository mismatch");
    }
  }
  return token;
}
