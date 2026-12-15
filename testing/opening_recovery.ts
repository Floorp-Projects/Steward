import { snapshotDigest } from "../snapshot_digest.ts";
import { initializeReceiver, openReceiver } from "../receiver_store.ts";
import { reviewIntake } from "../review_intake.ts";
import { watchQueue } from "../queue_monitor.ts";
import { Queue } from "../queue.ts";
import { openingAuthority } from "../opening_authority.ts";
import { reviewOpenings } from "../github_openings.ts";
import { readReviewedIssue } from "../github_reader.ts";
import { eq, issue, signal, signedDelivery, state } from "./signed_case.ts";

const manual = () =>
  Promise.resolve(
    Response.json({
      ...state,
      user: { id: 55, type: "User" },
      title: "synthetic-title",
      body: "synthetic-report",
    }),
  );
const config = {
  authority: "synthetic-approval",
  origin: "https://review.example.invalid",
  limit: 10,
  timeoutMs: 1000,
  manual,
};

// Run the operator command without write or network permission on an
// isolated copy. Compare only synthetic metadata and retain no listing.
async function checkManualCommand(path: string, expected: number) {
  const dir = Deno.makeTempDirSync({ dir: ".test" });
  const copy = dir + "/steward.sqlite";
  try {
    Deno.copyFileSync(path, copy);
    const before = snapshotDigest(copy);
    const run = async (id: string) =>
      await new Deno.Command("deno", {
        cwd: dir,
        stdin: "null",
        clearEnv: true,
        env: { DENO_NO_UPDATE_CHECK: "1", STEWARD_INSTALLATION_ID: id },
        args: [
          "run",
          "--cached-only",
          "--no-prompt",
          "--deny-net",
          "--allow-read=./steward.sqlite",
          "--allow-env=STEWARD_INSTALLATION_ID",
          import.meta.resolve("../review_intake.ts"),
          "list-manual",
        ],
      }).output();
    const wrong = await run("8");
    eq(wrong.code, 1);
    eq(wrong.stdout.length, 0);
    const result = await run("7");
    eq(result.code, 0);
    const text = new TextDecoder().decode(result.stdout);
    const report = JSON.parse(text);
    eq(report.ok, true);
    eq(report.pending.length, expected);
    if (expected) {
      eq(report.pending[0].issue, issue);
      eq(report.pending[0].manualReview, true);
      eq(
        Object.keys(report.pending[0]).sort().join(),
        "action,issue,manualReview,revision,updatedAt",
      );
    }
    eq(snapshotDigest(copy), before);
  } finally {
    Deno.removeSync(copy);
    Deno.removeSync(dir);
  }
}

// The authority persists its second decision but the queue never sees the
// response. A new process must use the original immutable lookup only.
export async function openingRecovery(
  path: string,
  child: boolean,
  uncertain = false,
) {
  if (uncertain && child) initializeReceiver(path, 7);
  const q = uncertain ? openReceiver(path, 7) : new Queue(path);
  const file = path + "-receipt";
  let posts = 0, gets = 0;
  try {
    if (child) eq((await (await signedDelivery())(q)).status, 202);
    else {
      const claim = q.github.openingClaims.get(issue);
      if (claim?.phase !== "checking" || claim.step !== 2) {
        throw Error("Missing opening claim");
      }
      eq(q.claimCandidate(), null);
      await new Promise((resolve) =>
        setTimeout(resolve, Math.max(0, claim.expires - Date.now() + 5))
      );
    }
    const { contentDigest } = await readReviewedIssue(issue, signal, manual);
    const request = async (req: Request) => {
      if (req.method === "POST") {
        posts++;
        eq(child, true);
        const [reservation, step] = new URL(req.url).pathname.split("/")
          .slice(-2);
        eq(Number(step), posts);
        const record = {
          reservation,
          step: posts,
          authority: config.authority,
          state: "decided",
          decision: {
            ...await req.json(),
            record: posts,
            contentDigest,
            verdict: posts === 1
              ? "normal"
              : uncertain
              ? "unknown"
              : "security",
          },
        };
        if (posts === 2) {
          Deno.writeTextFileSync(
            file,
            JSON.stringify({ url: req.url, record }),
            { createNew: true },
          );
          Deno.exit(89);
        }
        return Response.json(record);
      }
      gets++;
      const { url, record } = JSON.parse(Deno.readTextFileSync(file));
      eq(req.method, "GET");
      eq(req.url, url);
      return Response.json(record);
    };
    if (child) {
      const stop = new AbortController();
      const watchdog = setTimeout(() => stop.abort(), 5000);
      try {
        await watchQueue(
          [
            "openings",
            path,
            "60000",
            config.origin,
            config.authority,
            String(config.timeoutMs),
            String(config.limit),
          ],
          stop.signal,
          () => stop.abort(),
          manual,
          request,
          uncertain ? 7 : undefined,
        );
        throw Error("Expected interruption after approval");
      } finally {
        clearTimeout(watchdog);
      }
    }
    const { openings } = openingAuthority({ ...config, request });
    if (uncertain) {
      eq((await reviewOpenings(q, openings, signal)).held, 1);
      const peer = openReceiver(path, 7);
      try {
        eq((await reviewOpenings(peer, openings, signal)).held, 1);
        eq(gets, 1);
        eq(posts, 0);
        eq(peer.claimCandidate(), null);
        eq(peer.outbox.pending().length, 0);
        const list = await reviewIntake(peer, ["list"], manual);
        if (
          !list.ok || !("pending" in list) || !list.pending?.[0].manualReview
        ) throw Error("Missing manual review");
        await checkManualCommand(path, 1);
        const inspected = await reviewIntake(
          peer,
          ["inspect", String(issue)],
          manual,
        );
        if (!inspected.ok || !("ref" in inspected) || !inspected.ref) {
          throw Error("Missing manual reference");
        }
        const confirmed = await reviewIntake(
          peer,
          ["accept", inspected.ref],
          manual,
        );
        if (
          !confirmed.ok || !("result" in confirmed) ||
          confirmed.result !== "queued"
        ) throw Error("Missing manual acceptance");
        eq(q.claimCandidate()?.issue, issue);
        eq(q.audits().at(-1)?.actor, "local/intake");
        await checkManualCommand(path, 0);
      } finally {
        peer.close();
      }
      return;
    }
    eq((await reviewOpenings(q, openings, signal)).isolated, 1);
    eq((await reviewOpenings(q, openings, signal)).isolated, 0);
    eq(posts, 0);
    eq(gets, 1);
    eq(q.github.privateHandoffs()[0].record, 2);
    eq(q.github.referrals.pending().length, 1);
    eq(q.dashboardJobs().length, 0);
    eq(q.outbox.pending().length, 0);
    eq(q.claimCandidate(), null);
  } finally {
    q.close();
  }
}
