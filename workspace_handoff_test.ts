import { Checkpoints } from "./checkpoints.ts";
import { opened, sample } from "./demo.ts";
import { Queue } from "./queue.ts";
import { runRoleFlow } from "./role_flow.ts";
import {
  driverFixture,
  evidence,
  fake,
  modelOutput,
} from "./testing/role_fixture.ts";
import { key, MockGVisor, Worker } from "./worker.ts";
import type { WorkspaceHandoff } from "./workspace_handoff.ts";

const lineage = crypto.randomUUID();
const base = "b".repeat(40);
const change = Uint8Array.of(0, 17, 0, 255);
const plan = {
  approval: 23,
  next: "synthetic next step",
  condition: "synthetic condition",
};
function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Workspace handoff assertion failed");
}

function setup() {
  const q = new Queue(), store = new Checkpoints();
  const host = new MockGVisor(), worker = new Worker(q, host);
  const { driver, prompts, loaded } = driverFixture();
  const installs: Parameters<WorkspaceHandoff["install"]>[0][] = [];
  const observed: string[] = [], calls: string[] = [];
  const bytes = change.slice();
  let latest: typeof installs[number] | undefined;
  const handoff: WorkspaceHandoff = {
    lineage,
    maxBytes: 100,
    store,
    capture(origin) {
      check(host.active?.id === origin.source && origin.sha === sample.sha);
      check(host.active.files.get("approved") === change.toHex());
      return Promise.resolve({ ...origin, base, bytes });
    },
    review(request) {
      check(request.lineage === lineage && request.author === 3);
      return Promise.resolve({
        ...request,
        ...plan,
        approved: true,
        eligible: request.destination !== null,
        validUntil: Date.now() + 60000,
      });
    },
    async inspect(destination) {
      check(host.active?.id === destination.generation);
      if (!host.active.files.size) return { ...destination, state: "clean" };
      check(latest && host.active.files.size === 1);
      const effective = Uint8Array.fromHex(host.active.files.get("approved")!);
      const hash = await crypto.subtle.digest("SHA-256", effective);
      return {
        ...latest,
        state: "restored",
        digest: "sha256:" + new Uint8Array(hash).toHex(),
      };
    },
    install(target, bytes) {
      check(host.active?.id === target.generation && !host.active.files.size);
      installs.push(target);
      latest = target;
      host.active.files.set("approved", bytes.toHex());
      return Promise.resolve();
    },
  };
  driver.handoff = handoff;
  driver.open = ({ issue, attempt, role }) => {
    const generation = issue + "/" + attempt;
    check(host.active?.id === generation);
    calls.push(generation + "/" + role);
    if (role === "triage") {
      observed.push([...host.active.files.values()].join());
    }
    // The previous external ACP session is gone. Only reviewed continuity is available.
    return fake(generation + "/" + role, prompts, loaded, false);
  };
  driver.inspect = (request) => {
    if (request.role === "implement") {
      host.active!.files.set("approved", change.toHex());
      host.active!.files.set("unrelated", "unrelated synthetic file");
    }
    return Promise.resolve(evidence(request));
  };
  q.receive(opened(7));
  const first = worker.start()!;
  return {
    q,
    store,
    host,
    worker,
    first,
    handoff,
    driver,
    installs,
    prompts,
    loaded,
    calls,
    observed,
    bytes,
    close() {
      store.close();
      q.close();
    },
  };
}

type Setup = ReturnType<typeof setup>;
function retry(q: Queue, sha = sample.sha) {
  q.expect(7, sha, sample.run);
  check(q.result(7, { ...sample, sha, qa: "failed" }) === "queued");
}
async function saved(s: Setup) {
  const { q, worker, first, driver } = s;
  check(await runRoleFlow(q, worker, first, driver) === "qa");
  check(q.get(7)?.checkpoint?.startsWith("checkpoint/7/1/implement/sha256:"));
  check(worker.inventory().state === "idle");
}

Deno.test("受入02 変更を保存しAのQA待ち中にBだけ稼働、セッション喪失後も新世代のAにだけ復元", async () => {
  const s = setup();
  const { q, host, worker, observed, prompts, driver, installs, bytes } = s;
  try {
    check(q.receive(opened(8)));
    await saved(s);
    const b = worker.start()!;
    check(key(b) === "8/1" && !worker.start());
    retry(q);
    check(!worker.start() && host.active?.id === "8/1");
    check(await runRoleFlow(q, worker, b, driver) === "qa");
    check(!installs.length && observed.join() === ",");
    check(
      !prompts.join().includes(plan.next) &&
        !prompts.join().includes("unrelated"),
    );
    const restarted = new Worker(q, host), next = restarted.start()!;
    check(key(next) === "7/2" && !restarted.start());
    const initialPrompts = prompts.length;
    const install = s.handoff.install;
    s.handoff.install = async (...args) => {
      await install(...args);
      throw Error("Synthetic missing receipt");
    };
    check(await runRoleFlow(q, restarted, next, driver) === "qa");
    check(
      installs.map((i) => i.source + "->" + i.generation).join() === "7/1->7/2",
    );
    check(
      observed.at(-1) === change.toHex() && bytes.toHex() === change.toHex(),
    );
    check(
      !s.loaded.length &&
        prompts.slice(initialPrompts).every((p) =>
          p.includes(plan.next) && p.includes(plan.condition) &&
          p.includes(sample.sha) &&
          !p.includes(modelOutput) && !p.includes("unrelated")
        ),
    );
    check(
      !JSON.stringify([q.history(), q.outbox.pending()]).includes(plan.next),
    );
    check(q.get(7)?.checkpoint?.startsWith("checkpoint/7/2/implement/"));
    check(q.get(8)?.checkpoint?.startsWith("checkpoint/8/1/implement/"));
    check(restarted.inventory().state === "idle");
  } finally {
    s.close();
  }
});

Deno.test("独立した保存審査の証明と対象コミットを必須とし、不整合時は審査・QAへ進めない", async () => {
  for (
    const scenario of [
      "owner",
      "commit",
      "size",
      "digest",
      "next",
      "expiry",
      "cancelled",
      "revision",
    ]
  ) {
    const s = setup();
    const { q, worker, first, driver, handoff, calls } = s;
    try {
      const capture = handoff.capture, review = handoff.review;
      handoff.capture = async (...args) => ({
        ...await capture(...args),
        ...(scenario === "owner" && { source: "8/1" }),
        ...(scenario === "commit" && { sha: "c".repeat(40) }),
        ...(scenario === "size" && { bytes: new Uint8Array(101) }),
      });
      handoff.review = async (...args) => {
        const result = await review(...args);
        if (scenario === "cancelled") q.requestMode("emergency");
        if (scenario === "revision") {
          q.requestMode("paused");
          q.requestMode("running");
        }
        return {
          ...result,
          ...(scenario === "digest" && { digest: "other" }),
          ...(scenario === "next" && { next: " " }),
          ...(scenario === "expiry" && { validUntil: Date.now() - 1 }),
        };
      };
      await runRoleFlow(q, worker, first, driver);
      check(q.get(7)?.stage !== "qa" && calls.at(-1) === "7/1/implement");
      check(!q.sessions().some((s) => String(s.ref).startsWith("checkpoint/")));
      check(!q.caseRecord(first, "proposal"));
    } finally {
      s.close();
    }
  }
});

Deno.test("保存後に利用枠切れとなっても、枠が復活して承認を再確認するまで再開しない", async () => {
  const s = setup();
  const { q, worker, first, driver, installs } = s;
  try {
    driver.quotaAvailable = (r) => r.role !== "verify";
    check(await runRoleFlow(q, worker, first, driver) === "blocked");
    check(q.get(7)?.hold === "quota" && !worker.start());
    check(q.get(7)?.checkpoint?.startsWith("checkpoint/7/1/implement/"));
    check(q.resume(7, "signal/1", "quota restored"));
    driver.quotaAvailable = () => true;
    check(await runRoleFlow(q, worker, worker.start()!, driver) === "qa");
    check(installs.length === 1 && installs[0].source === "7/1");
  } finally {
    s.close();
  }
});
