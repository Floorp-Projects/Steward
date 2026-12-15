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
  const advance = async () => {
    eq(await Deno.stdin.read(new Uint8Array(1)), 1);
    Object.assign(reports[0], { assignees: [{ id: 8 }] });
    reports[1].body = "fixture-content-changed";
    eq((await sweep()).held, 2);
    console.log("held");
    eq(await Deno.stdin.read(new Uint8Array(1)), 1);
    await approve(reports[1]);
    eq((await sweep()).held, 0);
    console.log("approved");
  };
  void advance();
}
