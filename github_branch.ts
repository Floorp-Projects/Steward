import { bounded, type GitHubTransport } from "./github_http.ts";
import { readIssue } from "./github_reader.ts";
import { type OpeningReader, verifyOpening } from "./github_content.ts";
import { previewPublication, type Publication } from "./github_pull_request.ts";
import type { Operation } from "./outbox.ts";
import { type Queue, REPO } from "./queue.ts";

type Approval = { digest: string; botId: number; baseSha: string; sha: string };
export type BranchRetry = Readonly<{ key: string; fence: string }>;
// An authoritative, permanent rejection for this exact operation. The writer
// must prevent even a delayed original request from committing under this key.
export type BranchRejection = Readonly<
  { kind: "fenced-absent"; intent: BranchIntent; fence: string }
>;
export type BranchIntent = Readonly<
  Approval & {
    key: string;
    repo: typeof REPO;
    issue: number;
    operation: number;
    head: string;
    base: string;
    expected: string | null;
    previousReceipt: string | null;
    issueUpdatedAt: string;
  }
>;
// The trusted writer must check the reviewed commit and ancestry, base tip,
// current issue, prior draft receipt and expected ref in the same mutation.
// null expected means create only. No force, no fallback to GET then PATCH.
// Lookup must independently attest the exact committed intent and live tip.
export type BranchPolicy = {
  guarantee: "atomic-fast-forward";
  approval: (id: number) => (Approval & { retry?: BranchRetry }) | null;
  publishIfUnchanged: (
    intent: BranchIntent,
    signal: AbortSignal,
  ) => Promise<void>;
  lookup: (
    key: string,
    signal: AbortSignal,
  ) => Promise<BranchIntent | BranchRejection | null>;
};

function previous(doc: Publication, id: number) {
  if (doc.previousReceipt === null) return null;
  const r = JSON.parse(doc.previousReceipt);
  if (
    r.repo !== REPO || r.issue !== doc.issue || r.base !== doc.base ||
    r.head !== "steward/" + doc.issue ||
    !Number.isSafeInteger(r.number) || r.number < 1 ||
    !Number.isSafeInteger(r.id) || r.id < 1 || r.id >= id ||
    typeof r.sha !== "string" || !/^[a-f0-9]{40}$/.test(r.sha) ||
    typeof r.digest !== "string" || !/^[a-f0-9]{64}$/.test(r.digest)
  ) throw Error("Invalid prior receipt");
  return r.sha as string;
}
export async function prepareBranches(
  q: Queue,
  policy: BranchPolicy,
  botId: number,
  request: GitHubTransport,
  reviewed: (id: number) => Publication | null,
  ready: (op: Readonly<Operation>) => boolean,
  readOpening: OpeningReader | undefined,
  signal: AbortSignal,
  shutdown = signal,
) {
  const store = q.github.branches, mode = q.modeRevision();
  const stopped = () =>
    signal.aborted || mode !== q.modeRevision() || q.mode() === "emergency";
  if (
    stopped() || policy.guarantee !== "atomic-fast-forward" ||
    !Number.isSafeInteger(botId) || botId <= 0
  ) return;
  for (const intent of store.pending()) {
    if (stopped()) return;
    if (intent.botId !== botId) continue;
    try {
      const receipt = await bounded(
        (s) => policy.lookup(intent.key, s),
        signal,
      );
      if (stopped() || !receipt) continue;
      if ("kind" in receipt) store.reject(intent, receipt);
      else store.confirm(intent, receipt);
    } catch { /* Retain uncertainty until positive evidence. */ }
  }
  const seen = new Set<number>();
  for (const op of q.outbox.pending("github")) {
    if (stopped() || q.mode() !== "running") return;
    if (seen.has(op.issue)) continue;
    seen.add(op.issue);
    if (op.event !== "qa" || op.uncertain || op.tries >= 3) continue;
    try {
      const doc = structuredClone(reviewed(op.id)),
        a = structuredClone(policy.approval(op.id));
      if (
        !doc || !a || !ready(op) || a.botId !== botId || a.sha !== doc.sha ||
        a.digest !== doc.approvedDigest ||
        typeof a.baseSha !== "string" || !/^[a-f0-9]{40}$/.test(a.baseSha) ||
        a.baseSha === doc.sha ||
        store.reserved(op) || !store.authorized(op, botId, a.retry)
      ) continue;
      const expected = previous(doc, op.id);
      if (
        (await previewPublication(op, doc)).digest !== a.digest || stopped()
      ) continue;
      const issue = await readIssue(
        op.issue,
        signal,
        (input, init) => request(new Request(input, init)),
      );
      if (
        stopped() || issue.state !== "open" || issue.assigned ||
        issue.updatedAt !== doc.issueUpdatedAt
      ) {
        continue;
      }
      const proof = q.openingProof(op.issue);
      if (proof && !await verifyOpening(q, proof, readOpening, signal)) {
        continue;
      }
      const latest = policy.approval(op.id);
      if (
        stopped() || !ready(op) ||
        reviewed(op.id)?.approvedDigest !== a.digest ||
        latest?.digest !== a.digest || latest.sha !== a.sha ||
        latest.retry?.key !== a.retry?.key ||
        latest.retry?.fence !== a.retry?.fence ||
        latest.botId !== botId || latest.baseSha !== a.baseSha
      ) {
        continue;
      }
      const intent: BranchIntent = Object.freeze({
        key: "Floorp/branch/" + op.issue + "/" + op.id +
          (a.retry ? "/" + crypto.randomUUID() : ""),
        repo: REPO,
        issue: op.issue,
        operation: op.id,
        head: "steward/" + op.issue,
        base: doc.base,
        expected,
        previousReceipt: doc.previousReceipt,
        issueUpdatedAt: doc.issueUpdatedAt,
        digest: a.digest,
        botId,
        baseSha: a.baseSha,
        sha: a.sha,
      });
      if (store.reserve(op, intent, mode, a.retry)) {
        await bounded((s) =>
          policy.publishIfUnchanged(intent, AbortSignal.any([s, shutdown]))
        );
      }
    } catch {
      /* No PR unless a later independent lookup confirms the write. */
    }
  }
}
