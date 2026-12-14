import { assessArchives, type Plan, schedule } from "./actions.ts";
import { opened } from "./demo.ts";
import { receiver } from "./github.ts";
import { MockServices } from "./outbox.ts";
import { Queue, REPO } from "./queue.ts";
import { Supervisor } from "./supervisor.ts";
import { MockGVisor } from "./worker.ts";

function eq(actual: unknown, expected: unknown) {
  if (actual !== expected) throw Error(`expected ${expected}, got ${actual}`);
}

Deno.test("受入07（合成）署名付き受付から QA・マージ確認・Close・再発まで同一案件を追跡", async () => {
  const issue = 900003, host = new MockGVisor();
  const key = await crypto.subtle.generateKey(
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
  const body = new TextEncoder().encode(
    JSON.stringify({ ...opened(issue), installation: { id: 7 } }),
  );
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, body))
    .toHex();
  const send = (q: Queue) =>
    receiver(q, key, 7)(
      new Request("http://localhost/hooks/github", {
        method: "POST",
        body,
        headers: {
          "x-github-event": "issues",
          "x-github-delivery": "synthetic-07",
          "x-hub-signature-256": "sha256=" + sig,
        },
      }),
    );
  const run = { sha: "a".repeat(40), runId: 71, attempt: 1 };
  const build = { version: "12", build: "42" };
  const plan: Plan = {
    ...run,
    ...build,
    enabled: true,
    required: ["build"],
    cases: [{ os: "windows", name: "tabs" }],
    excluded: { linux: "Windows only", macos: "Windows only" },
  };
  const digest =
    "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
  const report: Parameters<typeof assessArchives>[2] = {
    ...run,
    repo: REPO,
    mode: "enforce",
    checks: [{ sha: run.sha, name: "build", status: "passed" }],
    artifacts: [{
      ...run,
      ...build,
      ...plan.cases[0],
      id: 9,
      digest,
      status: "passed",
    }],
    regression: true,
    resolved: true,
    independent: true,
    clear: true,
  };
  const archives = new Map([[9, {
    ...run,
    repo: REPO,
    id: 9,
    digest,
    bytes: new TextEncoder().encode("abc"),
  }]]);
  Deno.mkdirSync(".test", { recursive: true });
  const local = Deno.makeTempFileSync({ dir: ".test" });
  const remote = Deno.makeTempFileSync({ dir: ".test" });
  let q = new Queue(local), mock = new MockServices(remote);
  try {
    const supervisor = new Supervisor(q, host);
    eq((await send(q)).status, 202);
    eq(supervisor.tick({ quotaAvailable: true }), "idle");
    eq(q.outbox.pending().length, 0);
    eq(q.classify(issue, "normal"), true);
    eq(supervisor.tick({ quotaAvailable: true }), "started");
    eq(host.active?.id, issue + "/1");
    eq(
      supervisor.worker.stop(q.get(issue)!, "branch", {
        stage: "qa",
        sha: run.sha,
      }),
      true,
    );
    eq(host.active, undefined);
    eq(schedule(q, issue, plan), true);
    mock.loseReply = "github";
    q.outbox.drain(mock);
    eq(q.outbox.pending()[0]?.uncertain, true);

    q.close();
    mock.close();
    q = new Queue(local);
    mock = new MockServices(remote);
    eq((await send(q)).status, 204);
    eq(q.awaitingClassification().length, 0);
    eq(schedule(q, issue, plan), false);
    q.outbox.drain(mock);
    eq(q.outbox.pending().length, 0);
    eq(q.finish(issue, run.sha), false);
    eq(await assessArchives(q, issue, report, archives), "review");
    eq(await assessArchives(q, issue, report, archives), "ignored");
    q.outbox.drain(mock);
    const review = mock.effects().find((e) =>
      e.ref === "discord/" + issue && e.event === "result"
    );
    eq(JSON.parse(String(review?.body)).job.stage, "review");
    eq(mock.effects().some((e) => e.event === "closed"), false);
    eq(q.finish(issue, "b".repeat(40)), false);

    // Only the test supplies the synthetic human merge confirmation.
    eq(q.finish(issue, run.sha), true);
    eq(q.finish(issue, run.sha), false);
    eq(q.get(issue)?.stage, "closed");
    q.outbox.drain(mock);
    eq(q.reopen(issue, "regression-1", "recurred"), true);
    eq(q.reopen(issue, "regression-1", "recurred"), false);
    eq(new Supervisor(q, host).tick({ quotaAvailable: true }), "started");
    eq(host.active?.id, issue + "/2");
    eq(q.list().length, 1);
    eq(q.get(issue)?.checkpoint, "branch");
    q.outbox.drain(mock);
    eq(q.outbox.pending().length, 0);

    const events = "opened,claimed,qa,expect,result,closed,reopened,claimed";
    eq(q.history().map((h) => h.event).join(), events);
    const effects = mock.effects();
    const posts = (target: string) =>
      effects.filter((e) => e.ref === target + "/" + issue);
    for (const target of ["jira", "confluence", "discord"]) {
      eq(posts(target).map((e) => e.event).join(), events);
    }
    eq(
      posts("github").map((e) => JSON.parse(String(e.body)).action).join(),
      "upsert-pr,close,reopen",
    );
    eq(mock.objects().length, 4);
    eq(mock.receipts().length, effects.length);
  } finally {
    q.close();
    mock.close();
    Deno.removeSync(local);
    Deno.removeSync(remote);
  }
});
