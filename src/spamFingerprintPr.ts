const baseUrl = "https://api.github.com/repos/";

export function githubSpamPublisher({
  token,
  repository,
  base,
  request = fetch,
}: {
  token: string;
  repository: string;
  base: string;
  request?: typeof fetch;
}) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) throw new Error("Invalid SPAM_GITHUB_REPO");
  const owner = repository.split("/")[0];
  const baseRef = base.split("/").map(encodeURIComponent).join("/");

  function github(path: string, method = "GET", body?: object) {
    return request(`${baseUrl}${repository}${path}`, {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      body: body && JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
  }

  return async (fingerprint: string) => {
    const branch = `spam-fingerprint/${fingerprint}`;
    const file = `/contents/spam-fingerprints/${fingerprint}.sha256`;
    const query = `/pulls?${new URLSearchParams({ state: "all", head: `${owner}:${branch}`, base, per_page: "1" })}`;

    async function hasPullRequest() {
      const response = await github(query);
      if (!response.ok) throw new Error(`GitHub PR lookup failed (${response.status})`);
      return (await response.json()).length > 0;
    }

    if (await hasPullRequest()) return;
    const onBase = await github(`${file}?ref=${encodeURIComponent(base)}`);
    if (onBase.ok) return;
    if (onBase.status !== 404) throw new Error(`GitHub fingerprint lookup failed (${onBase.status})`);

    const ref = await github(`/git/ref/heads/${baseRef}`);
    if (!ref.ok) throw new Error(`GitHub base branch lookup failed (${ref.status})`);
    const { object: { sha } } = await ref.json();
    const branchCreated = await github("/git/refs", "POST", { ref: `refs/heads/${branch}`, sha });
    if (!branchCreated.ok) {
      const existing = await github(`/git/ref/heads/${branch}`);
      if (!existing.ok) throw new Error(`GitHub branch creation failed (${branchCreated.status})`);
    }

    const branchFile = `${file}?ref=${encodeURIComponent(branch)}`;
    const alreadyWritten = await github(branchFile);
    if (!alreadyWritten.ok) {
      if (alreadyWritten.status !== 404) throw new Error(`GitHub branch fingerprint lookup failed (${alreadyWritten.status})`);
      const commit = await github(file, "PUT", {
        branch,
        message: "chore: add a spam fingerprint",
        content: Buffer.from(`${fingerprint}\n`).toString("base64"),
      });
      if (!commit.ok && !(await github(branchFile)).ok) {
        throw new Error(`GitHub fingerprint commit failed (${commit.status})`);
      }
    }

    const pr = await github("/pulls", "POST", {
      title: `chore: add spam fingerprint ${fingerprint.slice(0, 12)}`,
      head: branch,
      base,
      body: "OpenAI identified a message removed by a Telegram admin as spam. This change adds its normalized content hash to the bot's spam filter.",
    });
    if (!pr.ok && !(await hasPullRequest())) throw new Error(`GitHub PR creation failed (${pr.status})`);
  };
}
