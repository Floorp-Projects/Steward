import { DatabaseSync } from "node:sqlite";
import { Supervisor } from "./supervisor.ts";
import { ContractQuota } from "./contract_quota.ts";
import { control, type Principal } from "./controls.ts";
import { dashboardApi } from "./dashboard.ts";
import { opened } from "./demo.ts";
import { Queue } from "./queue.ts";
import { MockGVisor, Worker } from "./worker.ts";

const origin = "https://dashboard.invalid";
const admin: Principal = {
  id: "google/operator-one",
  grants: ["view", "pause", "resume", "emergency", "priority"],
};
type Api = ReturnType<typeof dashboardApi>;

function check(value: unknown): asserts value {
  if (!value) throw Error("Dashboard command assertion failed");
}

function request(id?: string, body?: string, revision?: number) {
  const headers = new Headers({ origin, "Content-Type": "text/plain" });
  if (id !== undefined) headers.set("X-Steward-Command", id);
  if (revision !== undefined) {
    headers.set("X-Steward-Revision", String(revision));
  }
  return new Request(origin + "/api", {
    method: body ? "POST" : "GET",
    body,
    headers,
  });
}

async function result(api: Api, id: string) {
  const response = await api(request(id));
  check(
    response.status === 200 &&
      response.headers.get("Cache-Control") === "no-store",
  );
  const data = await response.json();
  check(Array.isArray(data.jobs) && Array.isArray(data.audit));
  const record = data.commandResult;
  if (record !== null) {
    check(
      record.id === id &&
        Object.keys(record).sort().join() === "action,allowed,id,reason",
    );
  }
  return record;
}

function endpoint(queue: Queue) {
  return dashboardApi({
    origin,
    queue,
    worker: new Worker(queue, new MockGVisor()),
    identify: () => admin,
  });
}

async function shared(run: (path: string) => void | Promise<void>) {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  try {
    await run(path);
  } finally {
    Deno.removeSync(path);
  }
}

Deno.test("操作確定後の応答消失は直近5件から消えた後も再起動後の ID 照合で確認", () =>
  shared(async (path) => {
    let q = new Queue(path);
    const id = crypto.randomUUID();
    try {
      const api = dashboardApi({
        origin,
        queue: q,
        worker: new Worker(q, new MockGVisor()),
        identify: () => admin,
      });
      // Simulate loss of the mandatory response snapshot after committing.
      const readView = q.readView;
      q.readView = () => {
        throw Error("Interrupted after commit");
      };
      try {
        check((await api(request(id, "/pause", 0))).status === 503);
      } finally {
        q.readView = readView;
      }
      check(q.mode() === "paused" && q.modeRevision() === 1);
      const before = endpoint(q);
      for (let i = 0; i < 7; i++) {
        const body = i % 2 === 0 ? "/resume" : "/pause";
        check(
          (await before(request(crypto.randomUUID(), body, q.modeRevision())))
            .status === 200,
        );
      }
      check(q.audits().length === 8);
      q.close();
      q = new Queue(path);
      const after = endpoint(q);
      const saved = await result(after, id);
      check(
        saved.action === "pause" && saved.allowed && saved.reason === "applied",
      );
      check((await after(request(id, "/pause", 0))).status === 200);
      check(
        q.mode() === "running" && q.modeRevision() === 8 &&
          q.audits().length === 8,
      );
      const normal = await (await after(request())).json();
      check(
        !Object.hasOwn(normal, "commandResult") &&
          !JSON.stringify(normal).includes(id),
      );
    } finally {
      q.close();
    }
  }));

Deno.test("同じ操作は別接続からも一度だけ。ID を別の操作・対象・優先度・版へ流用できない", () =>
  shared(async (path) => {
    const a = new Queue(path), b = new Queue(path);
    try {
      a.receive(opened(1));
      a.receive(opened(2));
      const id = crypto.randomUUID();
      const rev = a.revision(1);
      const first = endpoint(a), second = endpoint(b);
      const replies = await Promise.all([
        first(request(id, "/priority #1 0", rev)),
        second(request(id.toUpperCase(), "優先度 #1 0", rev)),
      ]);
      check(replies.every((r) => r.status === 200));
      check(a.audits().length === 1 && a.get(1)?.manual === 0);
      for (
        const retry of [
          request(id, "/pause", 0),
          request(id, "/priority #2 0", b.revision(2)),
          request(id, "/priority #1 1", rev),
          request(id, "/priority #1 0", b.revision(1)),
        ]
      ) check((await second(retry)).status === 409);
      check(
        a.audits().length === 1 && a.get(2)?.manual === null &&
          a.mode() === "running",
      );
      const saved = await result(second, id);
      check(
        saved.action === "priority" && saved.allowed &&
          saved.reason === "applied",
      );
    } finally {
      a.close();
      b.close();
    }
  }));

Deno.test("操作記録は本人だけに返し、未認証・閲覧権限喪失・認証障害では一切返さない", async () => {
  const q = new Queue(), id = crypto.randomUUID();
  let who: Principal | null = admin;
  const api = dashboardApi({
    origin,
    queue: q,
    worker: new Worker(q, new MockGVisor()),
    identify: () => who,
  });
  try {
    check((await api(request(id, "/pause", 0))).status === 200);
    who = { ...admin, id: "google/operator-two" };
    check(await result(api, id) === null);
    check(!(await (await api(request(id))).text()).includes(id));
    check((await api(request(id, "/resume", 1))).status === 200);
    check((await result(api, id)).action === "resume");
    who = null;
    for (const req of [request(id), request(id, "/pause", 2)]) {
      const denied = await api(req);
      check(denied.status === 401 && denied.body === null);
    }
    who = { ...admin, grants: ["pause"] };
    const denied = await api(request(id));
    check(denied.status === 403 && denied.body === null);
    const offline = dashboardApi({
      origin,
      queue: q,
      worker: new Worker(q, new MockGVisor()),
      identify: () => Promise.reject(Error("identity unavailable")),
    });
    const failed = await offline(request(id));
    check(failed.status === 503 && failed.body === null);
    who = { ...admin, grants: ["view"] };
    check((await result(api, id)).action === "pause");
    check((await api(request(id, "/pause", 0))).status === 403);
    check(q.mode() === "running");
  } finally {
    q.close();
  }
});

Deno.test("権限不足と版の競合は別の結果で保存し、後から権限や状態が変わっても適用し直さない", async () => {
  const q = new Queue();
  let who = admin;
  const api = dashboardApi({
    origin,
    queue: q,
    worker: new Worker(q, new MockGVisor()),
    identify: () => who,
  });
  try {
    for (const grants of [["view"], ["pause"]] as const) {
      const id = crypto.randomUUID();
      who = { ...admin, grants };
      check((await api(request(id, "/pause", 0))).status === 403);
      who = admin;
      check((await api(request(id, "/pause", 0))).status === 403);
      const denied = await result(api, id);
      check(!denied.allowed && denied.reason === "forbidden");
    }
    const stale = crypto.randomUUID();
    check((await api(request(stale, "/pause", 1))).status === 409);
    q.setMode("running");
    check(q.modeRevision() === 1);
    check((await api(request(stale, "/pause", 1))).status === 409);
    const rejected = await result(api, stale);
    check(!rejected.allowed && rejected.reason === "conflict");
    check(q.audits().length === 3 && q.mode() === "running");
  } finally {
    q.close();
  }
});

Deno.test("緊急停止は版不要。再開後の別世代を以前の緊急停止 ID で中断しない", async () => {
  const q = new Queue(), worker = new Worker(q, new MockGVisor());
  const api = dashboardApi({ origin, queue: q, worker, identify: () => admin });
  try {
    q.receive(opened(1));
    q.receive(opened(2));
    check(worker.start()?.issue === 1);
    const id = crypto.randomUUID();
    check((await api(request(id, "/emergency"))).status === 200);
    check(q.get(1)?.hold === "interrupted");
    check(
      (await api(request(crypto.randomUUID(), "/resume", q.modeRevision())))
        .status === 200,
    );
    check(worker.start()?.issue === 2);
    check((await api(request(id, "/emergency", 0))).status === 200);
    check(q.get(2)?.stage === "working" && !q.stopPlan(q.get(2)!));
    check(q.mode() === "running" && q.audits().length === 2);
    check((await result(api, id)).action === "emergency");
  } finally {
    q.close();
  }
});

for (
  const race of ["別案件", "同じ案件の再試行", "稼働なし", "停止計画の保存直前"]
) {
  Deno.test(`初回の緊急停止が遅れても別接続で再開した世代を中断しない ${race}`, () =>
    shared(async (path) => {
      const q = new Queue(path), other = new Queue(path);
      const host = new MockGVisor(), worker = new Worker(q, host);
      const next = new Worker(other, host);
      const api = dashboardApi({
        origin,
        queue: q,
        worker,
        identify: () => admin,
      });
      try {
        q.receive(opened(1));
        q.receive(opened(2));
        const idle = race === "稼働なし", retry = race === "同じ案件の再試行";
        if (!idle) check(worker.start()?.issue === 1);
        const restart = () => {
          check(other.mode() === "emergency");
          if (!idle) {
            check(next.recover("1/1"));
            check(other.get(1)?.hold === "interrupted");
          }
          check(other.requestMode("running"));
          if (retry) check(other.resume(1, "change", "manual review"));
          check(next.start()?.issue === (idle || retry ? 1 : 2));
        };
        if (race === "停止計画の保存直前") {
          const prepare = q.prepareStop.bind(q);
          q.prepareStop = (...args) => {
            restart();
            return prepare(...args);
          };
        } else {
          const command = q.auditedCommand.bind(q);
          q.auditedCommand = (...args) => {
            const applied = command(...args);
            restart();
            return applied;
          };
        }
        const id = idle ? undefined : crypto.randomUUID();
        check((await api(request(id, "/emergency"))).status === 200);
        check(q.mode() === "running" && q.audits().length === 1);
        check(next.owns(idle ? "1/1" : retry ? "1/2" : "2/1"));
        const active = q.get(idle || retry ? 1 : 2)!;
        check(active.stage === "working" && !q.stopPlan(active));
        if (id) check((await result(api, id)).reason === "applied");
      } finally {
        q.close();
        other.close();
      }
    }));
}

Deno.test("緊急停止の保存直前に別接続で確定した同世代のチェックポイントを残す", () =>
  shared(async (path) => {
    const q = new Queue(path), other = new Queue(path);
    const worker = new Worker(q, new MockGVisor());
    const api = dashboardApi({
      origin,
      queue: q,
      worker,
      identify: () => admin,
    });
    try {
      q.receive(opened(1));
      const job = worker.start()!;
      const prepare = q.prepareStop.bind(q);
      q.prepareStop = (...args) => {
        other.prepareStop(job, "latest", {
          stage: "reporter",
          reason: "version",
        });
        return prepare(...args);
      };
      check((await api(request(undefined, "/emergency"))).status === 200);
      check(
        q.get(1)?.hold === "interrupted" && q.get(1)?.checkpoint === "latest",
      );
      check(worker.interrupt() && !worker.interrupt("1/1"));
    } finally {
      q.close();
      other.close();
    }
  }));

Deno.test("監査失敗時は ID も状態も取り消し、不正な ID は受け付けず、ID なしの既存 API を保つ", async () => {
  const q = new Queue(), id = crypto.randomUUID(), api = endpoint(q);
  try {
    const audit = q.audit.bind(q);
    q.audit = () => {
      throw Error("Unavailable");
    };
    check((await api(request(id, "/pause", 0))).status === 503);
    check(await result(api, id) === null);
    q.audit = audit;
    check(q.mode() === "running" && q.modeRevision() === 0);
    for (
      const invalid of [
        "",
        "invalid",
        id.slice(0, -1),
        "11111111-1111-3111-8111-111111111111",
        "11111111-1111-4111-0111-111111111111",
      ]
    ) {
      check((await api(request(invalid))).status === 400);
      check((await api(request(invalid, "/emergency"))).status === 400);
    }
    check(q.audits().length === 0);
    check((await api(request(id, "/pause", 0))).status === 200);
    check((await api(request(undefined, "/resume", 1))).status === 200);
    check(q.mode() === "running" && q.audits().length === 2);
  } finally {
    q.close();
  }
});

Deno.test("月次指標の分類は権限・対象・前回の判定・操作 ID を照合し、結果消失後も上書きしない", async () => {
  const q = new Queue();
  let who: Principal = admin;
  const api = dashboardApi({
    origin,
    queue: q,
    worker: new Worker(q, new MockGVisor()),
    identify: () => who,
  });
  try {
    q.receive(opened(1));
    check(
      q.resolve(1, q.revision(1), {
        kind: "duplicate",
        identical: true,
        tracker: 72,
      }, "ja"),
    );
    check(q.reopen(1, "reopen", "reason"));
    const event = q.revision(1), id = crypto.randomUUID();
    const command = "/outcome #1 " + event + " recurrence";
    const last = async () =>
      (await (await api(request())).json()).history.at(-1);
    check(!(await last()).classification);
    check((await api(request(crypto.randomUUID(), command, 0))).status === 403);
    who = { ...admin, grants: ["view", "decision"] };
    check((await last()).classification.previous === 0);
    check((await api(request(undefined, command, 0))).status === 428);
    check((await api(request(id, command))).status === 428);
    check(
      (await api(
        request(crypto.randomUUID(), "/outcome #1 " + event + " clear", 0),
      )).status === 409,
    );
    check(
      (await api(request(crypto.randomUUID(), command.replace("#1", "#2"), 0)))
        .status === 409,
    );
    check((await api(request(id, command, 0))).status === 200);
    const first = (await last()).classification;
    check(
      first.kind === "reopen" && first.previous > 0 &&
        first.outcome === "recurrence",
    );
    check((await result(api, id)).allowed);
    check((await api(request(id, command, 0))).status === 200);
    check((await last()).classification.previous === first.previous);
    const correction = command.replace("recurrence", "other");
    check((await api(request(id, correction, first.previous))).status === 409);
    check(
      (await api(request(crypto.randomUUID(), correction, 0))).status === 409,
    );
    check((await last()).classification.outcome === "recurrence");
    who = { ...who, id: "other-operator" };
    check(await result(api, id) === null);
    q.github.observe({
      issue: 1,
      action: "edited",
      delivery: "recheck",
      state: "open",
      assigned: false,
      updatedAt: "2026-01-01T00:00:00Z",
    });
    check(
      (await api(request(crypto.randomUUID(), correction, first.previous)))
        .status === 409,
    );
    check(!(await last()));
  } finally {
    q.close();
  }
});
Deno.test("失敗保留は独立した変更証拠、直近の案件と運転の版、権限、理由が揃った時だけ解除", async () =>
  await shared(async (path) => {
    const q = new Queue(path, 1);
    try {
      q.receive(opened(1));
      q.release(q.claim()!, "fixture", {
        stage: "failed",
        reason: "private_failure",
      });
      const revision = q.revision(1);
      const entry = {
        authority: "fixture",
        record: 15,
        issue: 1,
        revision,
        attempt: 1,
        hold: "limit" as const,
        kind: "environment" as const,
        summary: "検証環境を更新",
        before: "sha256:" + "a".repeat(64),
        after: "sha256:" + "b".repeat(64),
        expires: Date.now() + 60000,
      };
      let current: import("./failure_review.ts").ChangeEvidence | null = entry;
      let user: Principal = { id: "reviewer", grants: ["view", "decision"] };
      const api = dashboardApi({
        origin,
        queue: q,
        worker: new Worker(q, new MockGVisor()),
        identify: () => user,
        failureReview: { authority: "fixture", read: () => current },
      });
      const pending = async () => {
        const json = await (await api(request())).json();
        check(
          !JSON.stringify(json).includes("private_failure") &&
            !JSON.stringify(json).includes("sha256:"),
        );
        return json.jobs[0].change;
      };
      for (
        const invalid of [
          null,
          { ...entry, authority: "other" },
          { ...entry, after: entry.before },
          { ...entry, expires: 0 },
          { ...entry, attempt: 2 },
          { ...entry, revision: 0 },
          { ...entry, issue: 2 },
          { ...entry, hold: "unchanged" as const },
        ]
      ) {
        current = invalid;
        check(!await pending());
      }
      current = entry;
      const cmd = async () =>
        "/retry #1 " + (await pending()).source + " 環境変更を確認";
      const first = await cmd();
      user = { id: "reviewer", grants: ["view"] };
      check(!await pending());
      check(
        (await api(request(crypto.randomUUID(), first, revision))).status ===
          403,
      );
      user = { id: "reviewer", grants: ["view", "decision"] };
      check((await api(request(undefined, first, revision))).status === 428);
      current = { ...entry, after: "sha256:" + "c".repeat(64) };
      check(
        (await api(request(crypto.randomUUID(), first, revision))).status ===
          409,
      );
      const stale = await cmd();
      q.requestMode("emergency");
      q.requestMode("running");
      check(
        (await api(request(crypto.randomUUID(), stale, revision))).status ===
          409,
      );
      check(q.get(1)?.hold === "limit");
      const last = await cmd(), id = crypto.randomUUID();
      const previous = current;
      current = { ...entry, expires: 0 };
      check(
        (await api(request(crypto.randomUUID(), last, revision))).status ===
          409,
      );
      current = previous;
      const reply = await api(request(id, last, revision));
      check(
        reply.status === 200 &&
          !JSON.stringify(await reply.json()).includes("環境変更を確認"),
      );
      check(q.get(1)?.stage === "queued" && q.get(1)?.failures === 0);
      check((await api(request(id, last, revision))).status === 200);
      check(
        (await api(request(crypto.randomUUID(), last, revision))).status ===
          409,
      );
      check(q.history().filter((row) => row.event === "resumed").length === 1);
      check(!JSON.stringify(q.outbox.pending()).includes("環境変更を確認"));
      const peer = new Queue(path, 1);
      try {
        const saved = peer.failureReviews.record(1, revision);
        peer.release(peer.claim()!, "fixture", {
          stage: "failed",
          reason: "another",
        });
        check(peer.get(1)?.hold === "limit");
        current = { ...entry, revision: peer.revision(1), attempt: 2 };
        check(!await pending());
        current = { ...current, record: 16 };
        check(!!await pending());
        check(
          saved?.actor === "reviewer" && saved.reason === "環境変更を確認" &&
            saved.record === 15,
        );
      } finally {
        peer.close();
      }
    } finally {
      q.close();
    }
  }));
Deno.test("管理画面は指定した契約の最終観測のみを返し、再起動後の利用許可に転用しない", async () =>
  await shared(async (path) => {
    const scope = {
      contract: "fixture-private-contract",
      unit: "fixture-private-unit",
    };
    const q = new Queue(path);
    let peer = new Queue(path);
    const build = (contractScope = scope) =>
      dashboardApi({
        origin,
        contractScope,
        queue: peer,
        worker: "supervised",
        identify: () => admin,
      });
    const read = async (api = build()) => {
      const response = await api(request());
      check(response.status === 200);
      const data = await response.json();
      const raw = JSON.stringify(data);
      check(
        !raw.includes(scope.contract) && !raw.includes(scope.unit) &&
          !raw.includes('"remaining"') && !raw.includes('"nonce"'),
      );
      check(
        !data.quotaRead ||
          Object.keys(data.quotaRead).sort().join() === "started,state",
      );
      return data.quota;
    };
    let asOf = Date.now() - 30000,
      remaining = 8765432,
      active = true,
      paidFallback = false;
    const gate = () =>
      new ContractQuota({
        ...scope,
        maxAgeMs: 10000,
        read: (nonce) =>
          Promise.resolve({
            ...scope,
            nonce,
            remaining,
            active,
            paidFallback,
            asOf,
            expires: asOf + 60000,
          }),
      }, q.contracts);
    const signal = new AbortController().signal;
    try {
      check(await read() === null);
      check(!await gate().refresh(signal));
      const expired = await read();
      check(
        expired.expired && expired.expires === asOf + 10000 &&
          expired.outcome === "positive",
      );
      asOf = Date.now() - 500;
      check(await gate().refresh(signal));
      peer.close();
      peer = new Queue(path);
      check(!gate().available());
      const report = await read();
      check(
        !report.expired && report.observed === asOf &&
          report.outcome === "positive" && Object.keys(report).length === 4,
      );
      check(await read(build({ ...scope, unit: "other" })) === null);
      check(
        (await (await endpoint(peer)(request())).json()).quota === undefined,
      );
      const failed = new ContractQuota({
        ...scope,
        maxAgeMs: 10000,
        read: () => Promise.resolve(null),
      }, q.contracts);
      check(!await failed.refresh(signal));
      check(
        (await (await build()(request())).json()).quotaRead.state === "failed",
      );
      check((await read()).outcome === "positive");
      remaining = 0;
      check(
        !await gate().refresh(signal) && (await read()).outcome === "exhausted",
      );
      check((await (await build()(request())).json()).quotaRead === null);
      remaining = 1;
      check(
        !await gate().refresh(signal) && (await read()).outcome === "exhausted",
      );
      asOf++;
      paidFallback = true;
      check(!await gate().refresh(signal) && (await read()).outcome === "paid");
      asOf++;
      active = false;
      check(
        !await gate().refresh(signal) && (await read()).outcome === "inactive",
      );
      asOf++;
      active = true;
      paidFallback = false;
      remaining = NaN;
      check(
        !await gate().refresh(signal) && (await read()).outcome === "invalid",
      );
    } finally {
      q.close();
      peer.close();
    }
  }));

Deno.test("人間のCloseに対する提案は権限・版・再起動を越えて一度だけ、再開時に未送信を撤回", () =>
  shared(async (path) => {
    let q = new Queue(path);
    const id = crypto.randomUUID();
    let user: Principal = admin;
    const api = () =>
      dashboardApi({
        origin,
        queue: q,
        worker: "supervised",
        identify: () => user,
      });
    const command = "/propose #1 recurrence";
    try {
      q.receive(opened(1));
      check(q.observeHumanState(1, "closed", 1));
      const revision = q.revision(1);
      const send = async (
        key: string | undefined,
        rev = revision,
        body = command,
      ) => (await api()(request(key, body, rev))).status;
      check(
        (await (await api()(request())).json()).jobs[0].proposed === undefined,
      );
      check(await send(crypto.randomUUID()) === 403);
      user = { ...admin, grants: ["view", "decision"] };
      check(await send(undefined) === 428);
      check(await send(crypto.randomUUID(), revision - 1) === 409);
      check(
        await send(crypto.randomUUID(), revision, command + " extra") === 403,
      );
      check(await send(id) === 200);
      q.close();
      q = new Queue(path);
      check((await result(api(), id)).reason === "applied");
      check(await send(id) === 200);
      check(await send(id, revision, "/propose #1 additional-info") === 409);
      check(await send(crypto.randomUUID(), q.revision(1)) === 409);
      check(q.get(1)?.hold === "human-closed" && !q.claimCandidate());
      check(q.outbox.pending("github").length === 0);
      check(
        q.outbox.pending("discord").filter((o) => o.event === "reopen-proposed")
          .length === 1,
      );
      check(q.observeHumanState(1, "open", 2));
      check(
        !q.outbox.pending("discord").some((o) => o.event === "reopen-proposed"),
      );
      check(await send(crypto.randomUUID(), q.revision(1)) === 409);
      check(q.observeHumanState(1, "closed", 3));
      check(await send(crypto.randomUUID(), q.revision(1)) === 200);
      check(
        q.history().filter((h) => h.event === "reopen-proposed").length === 2,
      );
      check(!q.outbox.pending("github").length);
    } finally {
      q.close();
    }
  }));
Deno.test("資源計測が停止中も画面の読込と緊急停止の受領確認を継続する", async () => {
  const q = new Queue();
  try {
    q.receive(opened(1));
    const worker = new Worker(q, new MockGVisor());
    check(worker.start()?.issue === 1);
    const api = dashboardApi({
      origin,
      queue: q,
      worker,
      identify: () => admin,
      sample: () => {
        throw Error("private fixture");
      },
    });
    const before = await api(request());
    check(before.status === 200);
    const data = await before.json();
    check(
      data.measurementFailed === true && data.resources === null &&
        data.jobs[0].stage === "working" &&
        !JSON.stringify(data).includes("private fixture"),
    );
    const id = crypto.randomUUID();
    const stopped = await api(request(id, "/emergency", 0));
    check(stopped.status === 200 && q.mode() === "emergency");
    check((await result(api, id)).allowed);
    check(q.audits().filter((a) => a.action === "emergency").length === 1);
  } finally {
    q.close();
  }
});
Deno.test("通常の判断指示では上限・同条件反復を解除せず、審査済み変更に限り元の失敗履歴を残して再開", async () => {
  for (const hold of ["limit", "unchanged"] as const) {
    const q = new Queue(":memory:", hold === "limit" ? 1 : 3);
    try {
      const actor: Principal = { id: "operator", grants: ["decision", "view"] };
      q.receive(opened(1));
      const attempts = hold === "limit" ? 1 : 2;
      for (let i = 0; i < attempts; i++) {
        q.release(q.claim()!, "checkpoint", {
          stage: "failed",
          reason: "same failure",
        });
      }
      const job = q.get(1)!;
      const revision = q.revision(1);
      check(job.hold === hold && job.failures === attempts);
      for (const expected of [undefined, job]) {
        check(
          !control(q, "supervised", actor, {
            action: "decision",
            issue: 1,
            changeId: "manual-" + String(!!expected),
            reason: "review needed",
            expected,
          }),
        );
        check(q.audits().at(-1)?.reason === "conflict");
        check(
          q.revision(1) === revision && q.get(1)?.hold === hold && !q.claim(),
        );
      }
      const entry = {
        authority: "fixture",
        record: 2,
        issue: 1,
        revision,
        attempt: attempts,
        hold,
        kind: "implementation" as const,
        summary: "変更を確認",
        before: "sha256:" + "a".repeat(64),
        after: "sha256:" + "b".repeat(64),
        expires: Date.now() + 60000,
      };
      const api = dashboardApi({
        origin,
        queue: q,
        worker: "supervised",
        identify: () => actor,
        failureReview: { authority: entry.authority, read: () => entry },
      });
      const source =
        (await (await api(request())).json()).jobs[0].change.source;
      const retry = () =>
        api(
          request(
            crypto.randomUUID(),
            "/retry #1 " + source + " 検証記録を照合",
            revision,
          ),
        );
      check((await retry()).ok);
      check(q.get(1)?.failures === 0 && q.get(1)?.attempt === attempts);
      check(q.failureReviews.record(1, revision)?.record === entry.record);
      check(
        q.history().filter((h) => h.event === "failure").length === attempts,
      );
      check(q.claim()?.attempt === attempts + 1);
    } finally {
      q.close();
    }
  }
});
Deno.test("中断後の通常判断は緊急停止中・古い版・空の理由で拒否し、有効な指示だけ一度受理する", () => {
  const q = new Queue();
  try {
    q.receive(opened(1));
    const worker = new Worker(q, new MockGVisor());
    check(worker.start());
    check(q.requestMode("emergency") && worker.recover());
    const revision = q.revision(1);
    const issue = 1;
    const user: Principal = { id: "operator", grants: ["view", "decision"] };
    const decide = (reason: string, version: number) =>
      control(
        q,
        worker,
        user,
        { action: "decision", issue, changeId: "restored", reason },
        undefined,
        version,
      );
    check(
      !decide("復旧確認", revision) &&
        q.audits().at(-1)?.reason === "emergency",
    );
    check(q.requestMode("running"));
    check(
      !decide("復旧確認", revision - 1) &&
        q.audits().at(-1)?.reason === "stale",
    );
    check(!decide("  ", revision) && q.audits().at(-1)?.reason === "conflict");
    check(q.get(1)?.hold === "interrupted" && q.revision(1) === revision);
    check(decide("復旧確認", revision) && q.get(1)?.stage === "queued");
    check(!decide("復旧確認", revision));
    check(q.history().filter((h) => h.event === "resumed").length === 1);
  } finally {
    q.close();
  }
});
Deno.test("緊急中断の再開は運転版と案件版を照合し、前回の失敗と反復条件を維持する", () =>
  shared(async (path) => {
    let q = new Queue(path);
    const host = new MockGVisor();
    let user: Principal = { id: "operator", grants: ["view", "decision"] };
    const api = () =>
      dashboardApi({
        origin,
        queue: q,
        worker: "supervised",
        identify: () => user,
      });
    try {
      q.receive(opened(1));
      const w = new Worker(q, host);
      check(w.stop(w.start()!, "first", { stage: "failed", reason: "same" }));
      check(w.start() && q.requestMode("emergency") && w.recover());
      const revision = q.revision(1);
      const id = crypto.randomUUID();
      const send = (
        mode = q.modeRevision(),
        version = revision,
        key: string | undefined = crypto.randomUUID(),
        attempt = 2,
      ) =>
        api()(
          request(
            key,
            "/recover #1 " + attempt + " " + mode + " private-note",
            version,
          ),
        );
      check((await send()).status === 409);
      check(q.requestMode("running"));
      const current = q.modeRevision();
      check(
        (await api()(
          request(
            undefined,
            "/recover #1 2 " + current + " private-note",
            revision,
          ),
        )).status === 428,
      );
      check((await send(current, revision - 1)).status === 409);
      check(
        (await send(current, revision, crypto.randomUUID(), 1)).status === 409,
      );
      check(q.requestMode("paused") && q.requestMode("running"));
      check((await send(current)).status === 409);
      user = { ...user, grants: ["view"] };
      check((await send()).status === 403);
      user = { ...user, grants: ["view", "decision"] };
      const mode = q.modeRevision();
      check((await send(mode, revision, id)).status === 200);
      q.close();
      q = new Queue(path);
      check((await result(api(), id)).allowed);
      const replay = await send(mode, revision, id);
      check(replay.ok && !(await replay.text()).includes("private-note"));
      check(q.get(1)?.stage === "queued" && q.get(1)?.failures === 1);
      check(q.history().filter((h) => h.event === "resumed").length === 1);
      const next = new Worker(q, host);
      check(
        next.stop(next.start()!, "third", { stage: "failed", reason: "same" }),
      );
      check(q.get(1)?.hold === "unchanged" && q.get(1)?.failures === 2);
      check(
        (await send(mode, q.revision(1), crypto.randomUUID(), 3)).status ===
          409,
      );
    } finally {
      q.close();
    }
  }));
Deno.test("契約枠の復活記録後も運転と中断案件の再開は別操作。確認前の要求は再適用しない", async () => {
  const q = new Queue(), host = new MockGVisor(), s = new Supervisor(q, host);
  const api = dashboardApi({
    origin,
    queue: q,
    worker: "supervised",
    identify: () => ({ id: "operator", grants: ["view", "decision"] }),
  });
  try {
    q.receive(opened(1));
    check(s.tick({ quotaAvailable: true }) === "started");
    host.confirm = false;
    check(s.tick({ quotaAvailable: false }) === "stopping");
    check(q.requestMode("emergency"));
    host.confirm = true;
    check(s.recoverPending() === "stopped" && q.requestMode("running"));
    const job = async () => (await (await api(request())).json()).jobs[0];
    const before = await job();
    check(before.quotaPending && !before.emergencyReview);
    const cmd = "/recover #1 1 " + q.modeRevision() + " 復旧確認";
    const id = crypto.randomUUID();
    check((await api(request(id, cmd, before.revision))).status === 409);
    check(
      s.tick({
        quotaAvailable: true,
        restored: { issue: 1, attempt: 1, changeId: "confirmed" },
      }) === "quota-confirmed",
    );
    const after = await job();
    check(
      !after.quotaPending && after.emergencyReview &&
        after.revision > before.revision,
    );
    check((await api(request(id, cmd, before.revision))).status === 409);
    check(
      (await api(request(crypto.randomUUID(), cmd, before.revision))).status ===
        409,
    );
    check(q.get(1)?.hold === "interrupted");
    check(
      (await api(request(crypto.randomUUID(), cmd, after.revision))).status ===
        200,
    );
    check(q.get(1)?.stage === "queued" && !q.occupied());
  } finally {
    q.close();
  }
});
Deno.test("契約枠だけの復活でも累積失敗と反復条件を引き継ぐ", () => {
  const q = new Queue(), s = new Supervisor(q, new MockGVisor());
  try {
    q.receive(opened(1));
    const failed = () =>
      s.worker.stop(s.worker.start()!, "saved", {
        stage: "failed",
        reason: "same",
      });
    check(failed() && s.tick({ quotaAvailable: true }) === "started");
    check(s.tick({ quotaAvailable: false }) === "stopped");
    check(
      s.tick({
        quotaAvailable: true,
        restored: { issue: 1, attempt: 2, changeId: "verified" },
      }) === "resumed",
    );
    check(q.get(1)?.failures === 1 && failed());
    check(q.get(1)?.hold === "unchanged" && q.get(1)?.failures === 2);
  } finally {
    q.close();
  }
});
Deno.test("管理者喪失の復旧判断は終了証明と版に結び、再起動後の再送と反復失敗を区別", () =>
  shared(async (path) => {
    let q = new Queue(path);
    const host = Object.assign(new MockGVisor(), {
      lineage: crypto.randomUUID(),
    });
    const fail = () => {
      const w = new Worker(q, host);
      return w.stop(w.start()!, "private-checkpoint", {
        stage: "failed",
        reason: "same",
      });
    };
    const user: Principal = { id: "reviewer", grants: ["view", "decision"] };
    const api = (who = user) =>
      dashboardApi({
        origin,
        queue: q,
        worker: "supervised",
        identify: () => who,
      });
    try {
      q.receive(opened(1));
      check(fail());
      check(new Worker(q, host).start()?.attempt === 2);
      host.loseOwner("1/2");
      host.confirm = false;
      const next = new Worker(q, host);
      check(!next.reconcileOrphan("1/2") && !q.workspaceReview(1));
      host.confirm = true;
      check(next.recover("1/2") && !q.resume(1, "skip", "generic"));
      const rev = q.revision(1);
      const raw = await (await api()(request())).text();
      const proof = JSON.parse(raw).jobs[0].workspaceReview;
      check(
        proof.kind === "lost" && proof.outcome === "exited" &&
          !raw.includes(host.lineage) && !raw.includes("private-checkpoint"),
      );
      check(
        !(await (await api(admin)(request())).json()).jobs[0].workspaceReview,
      );
      const cmd = (source: string) => "/restore #1 " + source + " 照合済み";
      const send = (source: string, id = crypto.randomUUID(), v = rev) =>
        api()(request(id, cmd(source), v)).then((r) => r.status);
      check(
        (await api(admin)(request(crypto.randomUUID(), cmd(proof.source), rev)))
          .status === 403,
      );
      check(
        (await api()(request(undefined, cmd(proof.source), rev))).status ===
          428,
      );
      check(await send(proof.source, crypto.randomUUID(), rev + 1) === 409);
      check(
        q.requestMode("paused") && !q.workspaceReview(1) &&
          q.requestMode("running"),
      );
      check(await send(proof.source) === 409);
      const current = q.workspaceReview(1)!;
      const id = crypto.randomUUID();
      check(await send(current.source, id) === 200);
      q.close();
      q = new Queue(path);
      check(
        await send(current.source, id) === 200 &&
          (await result(api(), id)).allowed,
      );
      check(
        await send(current.source) === 409 && !q.workspaceReview(1) &&
          !q.occupied(),
      );
      check(
        q.get(1)?.failures === 1 && fail() && q.get(1)?.hold === "unchanged",
      );
    } finally {
      q.close();
    }
  }));
for (
  const sql of [
    "UPDATE workspace_manager_binding SET lineage='other'",
    "UPDATE jobs SET checkpoint='other'",
    "UPDATE jobs SET attempt=2",
    "UPDATE managed_claims SET outcome='exited'",
    "INSERT INTO workspace_starts VALUES(1,1)",
    "DELETE FROM workspace_retirements",
  ]
) {
  Deno.test(
    "起動未確認の復旧には同じ世代と管理元の未起動証明が必要 " + sql,
    () =>
      shared((path) => {
        const q = new Queue(path), db = new DatabaseSync(path);
        try {
          const host = Object.assign(new MockGVisor(), {
            lineage: crypto.randomUUID(),
          });
          host.start = () => ({ state: "unknown" });
          const w = new Worker(q, host);
          q.receive(opened(1));
          try {
            w.start();
            throw Error("expected stop");
          } catch (e) {
            check(
              e instanceof Error && e.message === "Workspace start unconfirmed",
            );
          }
          host.confirmNeverStarted("1/1");
          check(w.recover("1/1"));
          const review = q.workspaceReview(1);
          check(review?.kind === "start" && review.outcome === "never-started");
          db.exec(sql);
          check(!q.workspaceReview(1) && !q.resume(1, "generic", "skip"));
        } finally {
          db.close();
          q.close();
        }
      }),
  );
}
Deno.test("未起動の照合中に緊急停止しても通常の中断解除では復旧できない", async () => {
  const q = new Queue();
  try {
    const host = Object.assign(new MockGVisor(), {
      lineage: crypto.randomUUID(),
    });
    q.receive(opened(1));
    check(q.claim(undefined, host.lineage)?.issue === 1);
    host.loseOwner("1/1");
    const w = new Worker(q, host);
    check(!w.reconcileOrphan("1/1") && q.requestMode("emergency"));
    host.confirmNeverStarted("1/1");
    check(w.interrupt("1/1") && !q.workspaceReview(1));
    check(
      q.get(1)?.reason === "workspace owner lost" && q.requestMode("running"),
    );
    const proof = q.workspaceReview(1);
    check(proof?.outcome === "never-started");
    const api = dashboardApi({
      origin,
      queue: q,
      worker: "supervised",
      identify: () => ({ id: "operator", grants: ["view", "decision"] }),
    });
    const send = (body: string) =>
      api(request(crypto.randomUUID(), body, q.revision(1))).then((r) =>
        r.status
      );
    check(
      await send("/recover #1 1 " + q.modeRevision() + " 照合済み") === 409,
    );
    check(
      await send("/restore #1 " + proof.source + " 未起動確認済み") === 200,
    );
    check(new Worker(q, host).start()?.attempt === 2);
  } finally {
    q.close();
  }
});
Deno.test("時間切れは作業枠・準備・実行を区別し、別案件や仕様待ちの解除に転用できない", async () => {
  const q = new Queue(),
    host = Object.assign(new MockGVisor(), { lineage: crypto.randomUUID() });
  try {
    const w = new Worker(q, host);
    for (
      const [issue, reason, hold, kind] of [
        [1, "workspace deadline exceeded", undefined, "deadline"],
        [2, "role preparation timed out", "interrupted", "preparationTimeout"],
        [3, "role flow timed out", "interrupted", "executionTimeout"],
        [4, "workspace deadline exceeded", "spec", undefined],
        [5, "role flow timed out", "quota", undefined],
        [6, "role flow timed out private", "interrupted", undefined],
      ] as const
    ) {
      q.receive(opened(issue));
      const j = w.start()!;
      check(
        j.issue === issue &&
          w.stop(j, "checkpoint/private", {
            stage: "blocked",
            reason,
            ...hold ? { hold } : {},
          }),
      );
      check(q.workspaceReview(issue)?.kind === kind);
      if (kind) check(!q.resume(issue, "generic", "skip"));
    }
    const api = dashboardApi({
      origin,
      queue: q,
      worker: "supervised",
      identify: () => ({ id: "operator", grants: ["view", "decision"] }),
    });
    const send = (issue: number, source: string) =>
      api(
        request(
          crypto.randomUUID(),
          "/restore #" + issue + " " + source + " 分割済み",
          q.revision(issue),
        ),
      ).then((r) => r.status);
    const sources = [1, 2, 3].map((id) => q.workspaceReview(id)!.source);
    for (const i of [2, 3, 4, 5, 6]) check(await send(i, sources[0]) === 409);
    for (const i of [1, 2, 3]) {
      check(await send(i, sources[i - 1]) === 200);
      check(
        q.get(i)?.checkpoint === "checkpoint/private" &&
          q.get(i)?.stage === "queued",
      );
    }
    check(
      q.get(4)?.hold === "spec" && q.get(5)?.hold === "quota" &&
        q.get(6)?.stage === "blocked",
    );
  } finally {
    q.close();
  }
});

Deno.test("応答消失後の拒否理由は本人の同じ操作の監査だけから再起動後も照合する", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const db = new DatabaseSync(path);
  db.exec(
    "CREATE TABLE dashboard_commands(actor TEXT NOT NULL,id TEXT NOT NULL,action TEXT NOT NULL,intent TEXT NOT NULL,reason TEXT NOT NULL,PRIMARY KEY(actor,id))",
  );
  const old = crypto.randomUUID();
  db.prepare("INSERT INTO dashboard_commands VALUES(?,?,?,?,?)").run(
    admin.id,
    old,
    "pause",
    "legacy",
    "conflict",
  );
  db.close();
  let q = new Queue(path);
  let who = admin;
  const connect = () =>
    dashboardApi({
      origin,
      queue: q,
      worker: "supervised",
      identify: () => who,
    });
  const stale = crypto.randomUUID(),
    emergency = crypto.randomUUID(),
    stopping = crypto.randomUUID();
  try {
    let api = connect();
    q.receive(opened(1));
    q.claim();
    check((await api(request(stale, "/pause", 1))).status === 409);
    q.requestMode("emergency");
    check(
      (await api(request(emergency, "/pause", q.modeRevision()))).status ===
        409,
    );
    check(
      (await api(request(stopping, "/resume", q.modeRevision()))).status ===
        409,
    );
    q.close();
    q = new Queue(path);
    api = connect();
    const read = async (id: string) =>
      (await (await api(request(id))).json()).commandDenial;
    for (
      const [id, reason] of [[stale, "stale"], [emergency, "emergency"], [
        stopping,
        "stopping",
      ]]
    ) {
      check((await result(api, id)).reason === "conflict");
      check(await read(id) === reason);
    }
    check(await read(old) === undefined);
    who = { ...admin, id: "google/other" };
    check(await read(stale) === undefined);
    who = admin;
    const peer = new DatabaseSync(path);
    try {
      peer.exec(
        "UPDATE audit SET reason='private' WHERE reason='stale'; UPDATE audit SET actor='google/other' WHERE reason='emergency';DELETE FROM audit WHERE reason='stopping'",
      );
    } finally {
      peer.close();
    }
    for (const id of [stale, emergency, stopping]) {
      check(await read(id) === undefined);
    }
  } finally {
    q.close();
    Deno.removeSync(path);
  }
});
