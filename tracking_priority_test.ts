import { config as rankingFixture } from "./testing/ranking.ts";
import { rankingPage } from "./priority_monitor.ts";
import { Queue } from "./queue.ts";
import { opened } from "./demo.ts";
import { TrackingFixture } from "./testing/services.ts";
import { deliverServices } from "./service_delivery.ts";
import { TrackingLedger } from "./tracking_ledger.ts";
import { previewPriority, type PriorityApproval } from "./tracking_priority.ts";
import { prioritize } from "./triage.ts";

function eq(a: unknown, b: unknown) {
  if (a !== b) throw Error("Priority delivery mismatch");
}
for (const source of ["manual", "agent", "reviewed"]) {
  const human = source === "manual";
  Deno.test(
    "Jiraの順位は審査した要約だけを記録し、取消・受領消失・再起動に対応 " +
      source,
    async () => {
      Deno.mkdirSync(".test", { recursive: true });
      const path = Deno.makeTempFileSync({ dir: ".test" }),
        store = Deno.makeTempFileSync({ dir: ".test" });
      let q = new Queue(path), ledger = new TrackingLedger(store);
      const remote = new TrackingFixture(),
        signal = new AbortController().signal;
      let approval: PriorityApproval | null = null, revoke = false;
      const deliver = () =>
        deliverServices(
          q,
          {
            tracking: {
              ...remote.options(q),
              ledger,
              spaceKey: "S",
              reviewedPriority: () => approval,
              send: async (request) => {
                const result = await remote.http(request);
                if (revoke && request.method === "GET") approval = null;
                return result;
              },
            },
          },
          signal,
          "jira",
        );
      const pending = () => q.outbox.pending("jira")[0];
      try {
        q.receive(opened(88));
        await deliver();
        eq(pending(), undefined);
        if (human) eq(q.rank(88, 1, "excluded-note", "human"), true);
        else if (source === "reviewed") {
          eq(
            (await rankingPage(q, rankingFixture, signal)(0)).state,
            "processed",
          );
          eq(pending().payload.includes("private-ranking"), true);
        } else {
          eq(
            prioritize(q, 88, q.revision(88), {
              severity: "high",
              impact: "tabs",
              frequency: "sometimes",
              workaround: "none",
              release: "next",
            }, () => ({ priority: 1, reason: "excluded-note" })),
            true,
          );
        }
        await deliver();
        eq(pending().tries, 0);
        eq(remote.comments.length, 0);
        const policy = remote.options(q);
        const draft = {
          summary: "操作後にタブを復元できない",
          reviewer: "local-approval",
        };
        const preview = previewPriority(pending(), policy, draft);
        const approved = { ...draft, approvedDigest: preview.digest };
        approval = { ...approved, summary: "changed" };
        await deliver();
        eq(pending().tries, 0);
        approval = approved;
        revoke = true;
        await deliver();
        eq(pending().tries, 0);
        eq(remote.comments.length, 0);
        revoke = false;
        approval = approved;
        const claim = ledger.begin.bind(ledger);
        ledger.begin = (...args) => {
          approval = null;
          return claim(...args);
        };
        await deliver();
        eq(pending().tries, 0);
        eq(remote.comments.length, 0);
        ledger.begin = claim;
        approval = approved;
        remote.lose = true;
        await deliver();
        eq(pending().uncertain, true);
        const comment = JSON.stringify(remote.comments);
        eq(comment.includes(draft.summary), true);
        eq(comment.includes("P1"), true);
        eq(comment.includes(human ? "手動" : "自動"), true);
        eq(comment.includes("local-approval"), false);
        eq(comment.includes("excluded-note"), false);
        eq(comment.includes("private-ranking"), false);
        eq(comment.includes("severity"), false);
        approval = null;
        ledger.close();
        q.close();
        q = new Queue(path);
        ledger = new TrackingLedger(store);
        await deliver();
        eq(pending(), undefined);
        eq(remote.comments.length, 1);
        eq(ledger.confirmed("jira", 88)?.intent.priorityDigest, preview.digest);
      } finally {
        q.close();
        ledger.close();
        Deno.removeSync(path);
        Deno.removeSync(store);
      }
    },
  );
}
