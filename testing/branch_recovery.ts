import { DatabaseSync } from "node:sqlite";
import { Queue } from "../queue.ts";
import { prepareBranches } from "../github_branch.ts";
import { githubBranchClient } from "../github_branch_client.ts";
import { eq } from "./signed_case.ts";
import {
  approve,
  branchIssue,
  op,
  seedBranch,
  sha,
  target,
} from "./branch_fixture.ts";

export const branchLost = 94;
export async function branchRecovery(
  local: string,
  remote: string,
  child: boolean,
) {
  const q = new Queue(local),
    db = new DatabaseSync(local),
    provider = new DatabaseSync(remote);
  try {
    if (child) {
      seedBranch(db);
      provider.exec("CREATE TABLE accepted(intent TEXT, tip TEXT)");
    }
    const doc = await approve(op, target);
    let posts = 0, reads = 0;
    const client = githubBranchClient("https://writer.invalid", () => ({
      botId: 8,
      digest: doc.approvedDigest,
      sha,
      baseSha: "c".repeat(40),
    }), async (req) => {
      if (req.method === "POST") {
        posts++;
        const { intent } = await req.json();
        provider.prepare("INSERT INTO accepted VALUES(?,?)").run(
          JSON.stringify(intent),
          intent.sha,
        );
        if (child) Deno.exit(branchLost);
        throw Error("Repeated branch write");
      }
      reads++;
      const row = provider.prepare("SELECT intent,tip FROM accepted").get()!;
      return Response.json({
        nonce: req.headers.get("X-Steward-Nonce"),
        state: "published",
        tip: row.tip,
        intent: JSON.parse(String(row.intent)),
      });
    });
    const run = () =>
      prepareBranches(
        q,
        client,
        8,
        branchIssue,
        () => doc,
        () => true,
        undefined,
        new AbortController().signal,
      );
    if (child) {
      await run();
      throw Error("Expected process exit");
    }
    const store = q.github.branches;
    eq(store.waiting(), 1);
    eq(store.ready(op, doc, 8, client), false);
    await run();
    await run();
    eq(posts, 0);
    eq(reads, 1);
    eq(store.waiting(), 0);
    eq(store.ready(op, doc, 8, client), true);
    eq(provider.prepare("SELECT COUNT(*) AS n FROM accepted").get()?.n, 1);
  } finally {
    provider.close();
    db.close();
    q.close();
  }
}
