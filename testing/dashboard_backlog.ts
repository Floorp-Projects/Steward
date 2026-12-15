import { reviewOpenings } from "../github_openings.ts";
import { importBacklogPage } from "../github_scheduling.ts";
import { reviewIntake } from "../review_intake.ts";
import type { Queue } from "../queue.ts";
import { eq, signal, state } from "./signed_case.ts";

// Keep private review outside the dashboard. Only synthetic fixture stdin
// can advance the simulated missing-webhook and subsequent approval.
export async function dashboardBacklog(q: Queue) {
  const reports = [91, 92, 93].map((number) => ({
    ...state,
    number,
    user: { type: "User", id: 55 },
    title: "fixture-title",
    body: "fixture-content",
  }));
  const approve = async (report: typeof reports[number]) => {
    const request = () => Promise.resolve(Response.json(report));
    const ref = await reviewIntake(
      q,
      ["inspect", String(report.number)],
      request,
    );
    if (!ref.ok || !("ref" in ref)) throw Error("Missing approval target");
    eq((await reviewIntake(q, ["accept", ref.ref], request)).ok, true);
  };
  const sweep = async () =>
    await importBacklogPage(q, 1, {
      signal,
      request: () => Promise.resolve(Response.json(reports)),
    });
  eq((await sweep()).added, 3);
  for (const report of reports) await approve(report);
  const automatic = { ...reports[1], number: 94 };
  reports.push(automatic);
  eq(
    q.github.observe({
      issue: 94,
      delivery: "synthetic-94",
      action: "opened",
      assigned: false,
      state: "open",
      updatedAt: automatic.updated_at,
    }),
    true,
  );
  const result = await reviewOpenings(q, {
    authority: "synthetic-classifier",
    after: 93,
    limit: 1,
    timeoutMs: 2000,
    request: () => Promise.resolve(Response.json(automatic)),
    classify: (subject) =>
      Promise.resolve({
        ...subject,
        authority: "synthetic-classifier",
        record: 94,
        verdict: "normal",
        contentDigest: "sha256:" + "9".repeat(64),
      }),
  }, signal);
  eq(result.queued, 1);
  eq(q.openingProof(94)?.source, "automatic");
  const advance = async () => {
    eq(await Deno.stdin.read(new Uint8Array(1)), 1);
    Object.assign(reports[0], { assignees: [{ id: 8 }] });
    reports[1].body = "fixture-content-changed";
    automatic.title = "fixture-title-edited";
    eq((await sweep()).held, 3);
    console.log("held");
    eq(await Deno.stdin.read(new Uint8Array(1)), 1);
    await approve(reports[1]);
    eq((await sweep()).held, 0);
    console.log("approved");
  };
  void advance();
}
