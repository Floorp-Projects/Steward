import { casePath, type SchedulingInputs } from "./formal_sources.ts";
import { type GitHubTransport, readGithubJson } from "./github_http.ts";
import { REPO } from "./queue.ts";

// Always read the file at the reviewed commit. The authority that supplies
// the expected SHA-256 is independent of this transport. Never follow a
// download URL or infer case semantics from a successful response.
export function githubCaseFiles(
  request: GitHubTransport,
): SchedulingInputs["caseFile"] {
  return async (file, signal) => {
    const ref = Object.freeze({ ...file });
    if (
      signal.aborted || ref.repo !== REPO || !casePath(ref.path) ||
      typeof ref.sha !== "string" || !/^[a-f0-9]{40}$/.test(ref.sha)
    ) return null;
    try {
      const name = ref.path.slice(4);
      const body = await readGithubJson(
        request,
        "/contents/_qa/" + encodeURIComponent(name) + "?ref=" + ref.sha,
        signal,
      );
      if (
        signal.aborted || !body || typeof body !== "object" ||
        Array.isArray(body)
      ) return null;
      const value = body as Record<string, unknown>;
      if (
        value.type !== "file" || value.name !== name ||
        value.path !== ref.path ||
        value.encoding !== "base64" || typeof value.content !== "string" ||
        "submodule_git_url" in value || "target" in value
      ) return null;
      const content = value.content.replaceAll("\n", "").replaceAll("\r", "");
      const bytes = Uint8Array.fromBase64(content);
      if (
        !bytes.length || bytes.length !== value.size ||
        bytes.toBase64() !== content
      ) return null;
      return { ...ref, bytes };
    } catch {
      return null;
    }
  };
}
