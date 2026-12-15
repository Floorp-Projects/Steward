import { DatabaseSync } from "node:sqlite";
import {
  comment,
  pages,
  site,
  task,
  TrackingFixture as Services,
  updated,
} from "./testing/services.ts";
import { type Operation } from "./outbox.ts";
import { opened } from "./demo.ts";
import { Queue } from "./queue.ts";
import { trackingAdapter, trackingScope } from "./tracking.ts";
import { CloudTracking, hash } from "./tracking_cloud.ts";
import {
  type Intent,
  reservationDigest,
  TrackingLedger,
} from "./tracking_ledger.ts";

function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Tracking contract mismatch");
}
const issue = 88;

function reserve(
  q: Queue,
  event: "opened" | "claimed",
  targets: ("jira" | "confluence")[] = ["jira", "confluence"],
) {
  q.outbox.reserve(
    issue,
    event,
    targets,
    JSON.stringify({
      job: {
        issue,
        stage: event === "opened" ? "queued" : "working",
        attempt: event === "opened" ? 0 : 1,
      },
      detail: "excluded-note",
    }),
  );
}

async function withCloud(
  run: (q: Queue, ledger: TrackingLedger, mock: Services) => Promise<void>,
) {
  const q = new Queue(), ledger = new TrackingLedger(":memory:");
  try {
    await run(q, ledger, new Services());
  } finally {
    ledger.close();
    q.close();
  }
}

Deno.test("Jira コメントの受領は全ページを照合し、同じ記録が複数なら保留", () =>
  withCloud(async (q, ledger, mock) => {
    const adapter = trackingAdapter(ledger, mock.options(q));
    reserve(q, "opened", ["jira"]);
    await q.outbox.drainAsync(adapter);
    mock.lose = true;
    reserve(q, "claimed", ["jira"]);
    await q.outbox.drainAsync(adapter);
    mock.comments.unshift({
      id: "28",
      body: {},
      author: { accountId: "different" },
    });
    mock.comments.push({ ...mock.comments[1], id: "29" });
    await q.outbox.drainAsync(adapter);
    check(q.outbox.pending()[0].uncertain);
    mock.comments.pop();
    await q.outbox.drainAsync(adapter);
    check(q.outbox.pending().length === 0 && mock.writes.length === 2);
  }));

Deno.test("別の SQLite 接続で同じ作成が競合しても書込は一回、受領確定後の照合は通信不要", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const q = new Queue(path),
    a = new TrackingLedger(path),
    b = new TrackingLedger(path);
  try {
    const mock = new Services(), options = mock.options(q);
    const observed = Promise.withResolvers<void>();
    let count = 0;
    options.send = async (request) => {
      const response = await mock.http(request);
      if (new URL(request.url).pathname.endsWith("/search/jql")) {
        if (++count === 2) observed.resolve();
        await observed.promise;
      }
      return response;
    };
    reserve(q, "opened", ["jira"]);
    const op = q.outbox.pending()[0], key = "Floorp/jira/88/" + op.id;
    const attempts = await Promise.allSettled(
      [a, b].map((db) => trackingAdapter(db, options).apply(key, op)),
    );
    check(attempts.filter((r) => r.status === "fulfilled").length === 1);
    check(mock.writes.length === 1);
    const before = mock.reads;
    await q.outbox.drainAsync(trackingAdapter(b, options));
    check(
      q.outbox.pending().length === 0 && mock.reads === before &&
        mock.writes.length === 1,
    );
  } finally {
    a.close();
    b.close();
    q.close();
    Deno.removeSync(path);
  }
});

Deno.test("書込前の事前照合中に緊急停止した場合は、配信を始めず明示再開後のみ作成", () =>
  withCloud(async (q, ledger, mock) => {
    reserve(q, "opened", ["confluence"]);
    const options = mock.options(q);
    options.canWrite = () => q.mode() !== "emergency";
    options.send = async (request) => {
      const response = await mock.http(request);
      q.setMode("emergency");
      return response;
    };
    await q.outbox.drainAsync(trackingAdapter(ledger, options));
    check(
      !q.outbox.pending()[0].uncertain && !ledger.head("confluence", issue),
    );
    check(!mock.writes.length);
    q.setMode("running");
    await q.outbox.drainAsync(trackingAdapter(ledger, mock.options(q)));
    check(!q.outbox.pending().length && mock.pageVersion === 1);
  }));

Deno.test("管理台帳の受領保存後に配送側の応答が途絶えても外部操作を再実行しない", () =>
  withCloud(async (q, ledger, mock) => {
    const adapter = trackingAdapter(ledger, mock.options(q));
    reserve(q, "opened");
    await q.outbox.drainAsync({
      lookup: adapter.lookup,
      async apply(key, op) {
        await adapter.apply(key, op);
        throw Error("acknowledgement delayed");
      },
    });
    check(q.outbox.pending().every((op) => op.uncertain));
    const before = mock.reads;
    await q.outbox.drainAsync(adapter);
    check(
      !q.outbox.pending().length && mock.reads === before &&
        mock.writes.length === 2,
    );
  }));

function pendingTracking(q: Queue) {
  return q.outbox.pending().filter((op) =>
    op.target === "jira" || op.target === "confluence"
  );
}

async function dispatch(q: Queue, ledger: TrackingLedger, mock: Services) {
  const revision = q.modeRevision();
  const adapter = trackingAdapter(ledger, {
    ...mock.options(q),
    canWrite: (op) => mock.allow && q.outbox.canDispatch(op, revision),
  });
  await q.outbox.drainRoutes((op) =>
    op.target === "jira" || op.target === "confluence" ? adapter : undefined
  );
}

function linkedOnce(mock: Services) {
  const links = JSON.stringify([mock.description, ...mock.comments]);
  check(
    links.split(
      '"href":"' + site.origin + '/wiki/pages/viewpage.action?pageId=25"',
    ).length === 2,
  );
  check(
    mock.page.split('<a href="' + site.origin + '/browse/DEMO-1">').length ===
      2,
  );
}

Deno.test("新規受付だけでも不足する Jira 側のリンクを一回だけ予約し、同じ受領を再処理しても増えない", () =>
  withCloud(async (q, ledger, mock) => {
    check(q.receive(opened(issue)));
    const originals = pendingTracking(q);
    await dispatch(q, ledger, mock);
    const links = pendingTracking(q);
    check(
      links.length === 1 && links[0].target === "jira" &&
        links[0].event === "tracking-link" && links[0].tries === 0,
    );
    const adapter = trackingAdapter(ledger, mock.options(q));
    const replay = () =>
      Promise.all(
        originals.map((op) =>
          adapter.lookup("Floorp/" + op.target + "/" + issue + "/" + op.id, op)
        ),
      );
    await replay();
    check(
      pendingTracking(q).length === 1 &&
        pendingTracking(q)[0].id === links[0].id,
    );
    await dispatch(q, ledger, mock);
    await replay();
    await dispatch(q, ledger, mock);
    check(mock.writes.length === 3 && !pendingTracking(q).length);
    linkedOnce(mock);
  }));

for (const service of ["jira", "confluence"] as const) {
  for (
    const phase of ["commit-busy", "busy", "revoked", "receipt", "peer-id"]
  ) {
    Deno.test(
      "片側の追跡予約・受領の競合を区別し再起動で相互参照を復元 " + service +
        " " + phase,
      async () => {
        Deno.mkdirSync(".test", { recursive: true });
        const path = Deno.makeTempFileSync({ dir: ".test" }),
          store = path + ".ledger";
        const peer = new DatabaseSync(store), mock = new Services();
        const other = service === "jira" ? "confluence" : "jira";
        async function pass(first: boolean) {
          const q = new Queue(path), ledger = new TrackingLedger(store);
          try {
            if (first) {
              check(q.receive(opened(issue)));
              const dispatchOne = async (target: "jira" | "confluence") => {
                const revision = q.modeRevision();
                const adapter = trackingAdapter(ledger, {
                  ...mock.options(q),
                  canWrite: (op) => q.outbox.canDispatch(op, revision),
                });
                await q.outbox.drainRoutes((op) =>
                  op.target === target ? adapter : undefined
                );
              };
              await dispatchOne(other);
              check(ledger.confirmed(other, issue)?.result);
              const begin = ledger.begin.bind(ledger);
              ledger.begin = (...args) => {
                if (phase === "commit-busy") {
                  peer.exec("BEGIN; SELECT 1 FROM tracking_steps");
                }
                if (phase === "busy") peer.exec("BEGIN IMMEDIATE");
                if (phase === "revoked") {
                  check(q.requestMode("emergency"));
                  check(q.requestMode("running"));
                }
                if (phase === "peer-id") {
                  peer.exec(
                    "INSERT OR REPLACE INTO creation_hints SELECT 'tracking_steps',operation,'99999' FROM tracking_steps",
                  );
                }
                const result = begin(...args);
                if (phase === "receipt") peer.exec("BEGIN IMMEDIATE");
                return result;
              };
              await dispatchOne(service);
              const op = q.outbox.pending(service)[0];
              check(op.uncertain === (phase === "receipt"));
              check(op.tries === Number(phase === "receipt"));
              check(!!ledger.head(service, issue) === (phase === "receipt"));
              check(mock.writes.length === (phase === "receipt" ? 2 : 1));
            } else {
              for (let i = 0; i < 3; i++) await dispatch(q, ledger, mock);
              check(
                pendingTracking(q).length === 0 && mock.writes.length === 3,
              );
              linkedOnce(mock);
            }
          } finally {
            ledger.close();
            q.close();
          }
        }
        try {
          await pass(true);
          if (peer.isTransaction) peer.exec("ROLLBACK");
          if (phase === "peer-id") {
            peer.exec(
              "INSERT OR REPLACE INTO creation_hints SELECT 'tracking_steps',operation,json_extract(result,'$.id') FROM tracking_steps",
            );
          }
          await pass(false);
        } finally {
          peer.close();
          Deno.removeSync(path);
          Deno.removeSync(store);
        }
      },
    );
  }
}

Deno.test("両方の作成・相互参照の応答を失った場合も再起動後は照合と不足リンクの補完だけ", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const mock = new Services();
  let q = new Queue(path), ledger = new TrackingLedger(path);
  const restart = () => {
    q.close();
    ledger.close();
    q = new Queue(path);
    ledger = new TrackingLedger(path);
  };
  try {
    check(q.receive(opened(issue)));
    mock.lose = true;
    await dispatch(q, ledger, mock);
    check(
      pendingTracking(q).every((op) => op.uncertain && op.event === "opened"),
    );
    restart();
    await dispatch(q, ledger, mock);
    const links = pendingTracking(q);
    check(
      links.length === 2 &&
        links.every((op) => op.tries === 0 && op.event === "tracking-link"),
    );
    check(mock.writes.join() === ["POST " + task, "POST " + pages].join());
    restart();
    await dispatch(q, ledger, mock);
    check(
      pendingTracking(q).every((op) =>
        op.uncertain && op.event === "tracking-link"
      ),
    );
    check(
      mock.writes.join() ===
        [
          "POST " + task,
          "POST " + pages,
          "POST " + comment,
          "PUT " + pages + "/25",
        ].join(),
    );
    restart();
    await dispatch(q, ledger, mock);
    restart();
    await dispatch(q, ledger, mock);
    check(!pendingTracking(q).length && mock.writes.length === 4);
    linkedOnce(mock);
  } finally {
    q.close();
    ledger.close();
    Deno.removeSync(path);
  }
});

Deno.test("受領保存後に片方の補完予約で停止しても、照合から残りだけを予約する", () =>
  withCloud(async (q, ledger, mock) => {
    check(q.receive(opened(issue)));
    mock.lose = true;
    await dispatch(q, ledger, mock);
    const interrupted = trackingAdapter(ledger, {
      ...mock.options(q),
      outbox: {
        reserveTrackingLink(issue, target, payload) {
          if (target === "confluence") throw Error("reservation interrupted");
          q.outbox.reserveTrackingLink(issue, target, payload);
        },
      },
    });
    await q.outbox.drainRoutes((op) =>
      op.target === "discord" ? undefined : interrupted
    );
    check(
      pendingTracking(q).filter((op) => op.event === "tracking-link").length ===
        1,
    );
    check(
      pendingTracking(q).some((op) => op.uncertain && op.event === "opened"),
    );
    mock.lose = false;
    await dispatch(q, ledger, mock);
    await dispatch(q, ledger, mock);
    check(!pendingTracking(q).length && mock.writes.length === 4);
    linkedOnce(mock);
  }));

for (const confidential of [true, false]) {
  Deno.test(
    "公開可否の再確認中はリンクを配信せず、機密なら予約の復活も禁止 機密=" +
      confidential,
    () =>
      withCloud(async (q, ledger, mock) => {
        check(q.receive(opened(issue)));
        const originals = pendingTracking(q);
        mock.lose = true;
        await dispatch(q, ledger, mock);
        const edit = {
          issue,
          action: "edited",
          delivery: "edit-case",
          updatedAt: "2026-01-02T12:00:00Z",
          state: "open",
          assigned: false,
        } as const;
        check(q.github.observe(edit));
        mock.lose = false;
        await dispatch(q, ledger, mock);
        await dispatch(q, ledger, mock);
        check(
          pendingTracking(q).length === 2 && pendingTracking(q).every((op) =>
            op.event === "tracking-link" && op.tries === 0
          ),
        );
        check(mock.writes.length === 2);
        const revision = q.github.get(issue)!.revision;
        if (confidential) {
          check(q.github.confirm(issue, revision, "security") === "security");
          const adapter = trackingAdapter(ledger, mock.options(q));
          for (const op of originals) {
            await adapter.lookup(
              "Floorp/" + op.target + "/" + issue + "/" + op.id,
              op,
            );
          }
          await dispatch(q, ledger, mock);
          check(!pendingTracking(q).length && mock.writes.length === 2);
        } else {
          check(
            q.github.confirm(issue, revision, "normal", {
              ...edit,
              author: "User",
            }) === "queued",
          );
          await dispatch(q, ledger, mock);
          check(!pendingTracking(q).length);
          linkedOnce(mock);
        }
      }),
  );
}

Deno.test("案件同期は初回作成と更新を区別し、GitHub・Jira・Confluence の対応と受領を記録", () =>
  withCloud(async (q, ledger, mock) => {
    check(q.receive(opened(issue)));
    check(q.claim()?.issue === issue);
    await dispatch(q, ledger, mock);
    await dispatch(q, ledger, mock);
    check(!pendingTracking(q).length);
    check(
      mock.writes.join() ===
        [
          "POST " + task,
          "POST " + pages,
          "POST " + comment,
          "PUT " + pages + "/25",
          "POST " + comment,
        ].join(),
    );
    check(mock.page.includes("github.com/Floorp-Projects/Floorp/issues/88"));
    check(mock.page.includes("/browse/DEMO-1"));
    check(mock.page.includes("受付") && mock.page.includes("作業中"));
    check(JSON.stringify(mock.comments).includes("pageId=25"));
    linkedOnce(mock);
    check(ledger.head("jira", issue)?.result?.receipt === "jira/23/comment/28");
    check(ledger.head("confluence", issue)?.result?.version === 2);
  }));

Deno.test("作成・更新の応答を失っても再起動後の照合でのみ受領を確定し、再送しない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const mock = new Services();
  let q = new Queue(path), ledger = new TrackingLedger(path);
  try {
    for (const event of ["opened", "claimed"] as const) {
      mock.lose = true;
      reserve(q, event);
      await q.outbox.drainAsync(trackingAdapter(ledger, mock.options(q)));
      check(
        q.outbox.pending().length === 2 &&
          q.outbox.pending().every((op) => op.uncertain),
      );
      const count = mock.writes.length;
      q.close();
      ledger.close();
      q = new Queue(path);
      ledger = new TrackingLedger(path);
      await q.outbox.drainAsync(trackingAdapter(ledger, mock.options(q)));
      check(mock.writes.length === count && q.outbox.pending().length === 0);
    }
    check(
      mock.writes.length === 4 && mock.comments.length === 1 &&
        mock.pageVersion === 2,
    );
  } finally {
    q.close();
    ledger.close();
    Deno.removeSync(path);
  }
});

for (const service of ["jira", "confluence"] as const) {
  Deno.test(
    "作成成功の応答があっても同じ案件が複数なら受領・相互参照を確定しない " +
      service,
    () =>
      withCloud(async (q, ledger, mock) => {
        check(q.receive(opened(issue)));
        const options = mock.options(q);
        const rows = service === "jira" ? mock.tasks : mock.pageIds;
        const adapter = trackingAdapter(ledger, {
          ...options,
          send: async (request) => {
            const response = await mock.http(request);
            if (
              request.method === "POST" &&
              new URL(request.url).pathname ===
                (service === "jira" ? task : pages)
            ) {
              rows.push({ id: "333" });
            }
            return response;
          },
        });
        const run = () =>
          q.outbox.drainRoutes((op) =>
            op.target === "jira" || op.target === "confluence"
              ? adapter
              : undefined
          );
        await run();
        check(rows.length === 2);
        check(!ledger.confirmed(service, issue));
        check(q.outbox.pending(service)[0]?.uncertain);
        await run();
        check(mock.writes.length === 2 && pendingTracking(q).length === 1);
        rows.pop();
        await run();
        await run();
        check(!pendingTracking(q).length);
        linkedOnce(mock);
      }),
  );
}

Deno.test("Jira の作成 ID は検索に反映されるまで再起動後も維持し、同じ本文の別課題へ移さない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const object = { id: "23", key: "DEMO-1" },
    mock = new Services(issue, site.origin, object);
  async function pass(first = false) {
    const q = new Queue(path), ledger = new TrackingLedger(path);
    try {
      if (first) reserve(q, "opened", ["jira"]);
      await q.outbox.drainAsync(trackingAdapter(ledger, {
        ...mock.options(q),
        send: async (request) => {
          const result = await mock.http(request);
          if (first && request.method === "POST") mock.tasks = [];
          return result;
        },
      }));
      return {
        pending: q.outbox.pending("jira")[0]?.uncertain,
        id: ledger.confirmed("jira", issue)?.result?.id,
      };
    } finally {
      q.close();
      ledger.close();
    }
  }
  try {
    check((await pass(true)).pending);
    object.id = "99";
    mock.tasks = [{ id: object.id }];
    const wrong = await pass();
    check(wrong.pending && !wrong.id);
    object.id = "23";
    mock.tasks = [{ id: object.id }];
    const right = await pass();
    check(!right.pending && right.id === "23" && mock.writes.length === 1);
  } finally {
    Deno.removeSync(path);
  }
});

Deno.test("検索結果なし・複数件・本文違いでは未送信と決めず、後続も書き込まない", () =>
  withCloud(async (q, ledger, mock) => {
    const adapter = trackingAdapter(ledger, mock.options(q));
    mock.lose = true;
    reserve(q, "opened");
    reserve(q, "claimed");
    await q.outbox.drainAsync(adapter);
    const description = mock.description, page = mock.page;
    mock.tasks = [];
    mock.pageIds = [];
    await q.outbox.drainAsync(adapter);
    mock.tasks = [{ id: "23" }, { id: "24" }];
    mock.pageIds = [{ id: "25" }, { id: "26" }];
    await q.outbox.drainAsync(adapter);
    mock.tasks.pop();
    mock.pageIds.pop();
    mock.page = page + "different";
    mock.description = {};
    await q.outbox.drainAsync(adapter);
    check(mock.writes.length === 2 && q.outbox.pending().length === 4);
    check(
      q.outbox.pending().slice(0, 2).every((op) =>
        op.uncertain && op.tries === 1
      ),
    );
    mock.description = description;
    mock.page = page;
    mock.lose = false;
    await q.outbox.drainAsync(adapter);
    check(q.outbox.pending().length === 0 && mock.comments.length === 1);
  }));

Deno.test("手動更新した Jira・Confluence と移動先の違う案件には追加書込を行わない", () =>
  withCloud(async (q, ledger, mock) => {
    const adapter = trackingAdapter(ledger, mock.options(q));
    reserve(q, "opened");
    await q.outbox.drainAsync(adapter);
    mock.fields.updated = "2026-01-02T00:00:00Z";
    mock.pageVersion++;
    reserve(q, "claimed");
    await q.outbox.drainAsync(adapter);
    check(q.outbox.pending().length === 2 && mock.writes.length === 2);
    mock.fields.updated = updated;
    mock.fields.project = { id: "111" };
    mock.pageVersion--;
    mock.page += "<p>manual</p>";
    await q.outbox.drainAsync(adapter);
    check(q.outbox.pending().length === 2 && mock.writes.length === 2);
    check(q.outbox.pending().every((op) => !op.uncertain));
  }));

Deno.test("Confluence の取得直後の版競合は照合待ちにして人間の変更を維持", () =>
  withCloud(async (q, ledger, mock) => {
    const adapter = trackingAdapter(ledger, mock.options(q));
    reserve(q, "opened", ["confluence"]);
    await q.outbox.drainAsync(adapter);
    reserve(q, "claimed", ["confluence"]);
    mock.conflict = true;
    await q.outbox.drainAsync(adapter);
    await q.outbox.drainAsync(adapter);
    check(mock.writes.length === 2 && q.outbox.pending()[0].uncertain);
    check(mock.page.endsWith("<p>manual</p>"));
  }));

Deno.test("再配送は同一の案件・宛先・操作内容のみに紐づけ、知識ページを案件に混ぜない", () =>
  withCloud(async (q, ledger, mock) => {
    const adapter = trackingAdapter(ledger, mock.options(q));
    reserve(q, "opened", ["jira"]);
    const op = q.outbox.pending()[0], key = "Floorp/jira/88/" + op.id;
    await q.outbox.drainAsync(adapter);
    check(await adapter.apply(key, op) === "jira/23/issue/23");
    const wrong = trackingAdapter(ledger, {
      ...mock.options(q),
      site: { ...site, projectId: "777" },
    });
    check((await wrong.lookup(key, op)).kind === "unknown");
    for (
      const patch of [
        { issue: 99 },
        { payload: "{}" },
        { event: "knowledge" },
        { target: "github" },
      ] as Partial<Operation>[]
    ) {
      check(
        (await adapter.lookup(key, { ...op, ...patch })).kind === "unknown",
      );
    }
    check(mock.writes.length === 1);
  }));

Deno.test("初回検索で既存案件がある場合と書込直前に停止した場合は送信しない", () =>
  withCloud(async (q, ledger, mock) => {
    const adapter = trackingAdapter(ledger, mock.options(q));
    mock.tasks.push({ id: "23" });
    mock.pageIds.push({ id: "25" });
    reserve(q, "opened");
    await q.outbox.drainAsync(adapter);
    check(mock.writes.length === 0);
    mock.tasks = [];
    mock.pageIds = [];
    mock.allow = false;
    await q.outbox.drainAsync(adapter);
    check(mock.writes.length === 0 && q.outbox.pending().length === 2);
  }));
Deno.test("Jira は試行ごとの失敗と保留種別を記録し、受領消失後も原文も重複も残さない", async () => {
  for (const repeated of [true, false]) {
    const q = new Queue(":memory:", 2), ledger = new TrackingLedger(":memory:");
    try {
      const mock = new Services(), options = mock.options(q);
      options.stages = { ...options.stages, blocked: "保留" };
      const send = () =>
        q.outbox.drainRoutes(
          () => trackingAdapter(ledger, options),
          false,
          "jira",
        );
      q.receive(opened(issue));
      for (let n = 1; n <= 2; n++) {
        const job = q.claim()!;
        check(job.attempt === n);
        await send();
        q.release(job, "private-checkpoint", {
          stage: "failed",
          reason: "private-cause-" + (repeated ? 1 : n),
        });
        mock.lose = true;
        await send();
        check(q.outbox.pending("jira")[0]?.uncertain);
        mock.lose = false;
        await send();
        check(!q.outbox.pending("jira").length);
      }
      const bodies = mock.comments.map((c) => JSON.stringify(c.body));
      check(bodies.length === 4 && !bodies.join("").includes("private-"));
      check(bodies[1].includes("試行1・失敗1回・再修正待ち"));
      check(
        bodies[3].includes(
          "試行2・失敗2回・" +
            (repeated ? "同条件の反復で保留" : "上限到達で保留"),
        ),
      );
    } finally {
      ledger.close();
      q.close();
    }
  }
});
Deno.test("Jira は失敗回数と保留の矛盾を送信せず後続も止める", () =>
  withCloud(async (q, ledger, mock) => {
    const adapter = trackingAdapter(ledger, mock.options(q));
    reserve(q, "opened", ["jira"]);
    await q.outbox.drainAsync(adapter);
    q.outbox.reserve(
      issue,
      "failure",
      ["jira"],
      JSON.stringify({
        job: { issue, stage: "queued", attempt: 1, failures: 2, hold: null },
      }),
    );
    reserve(q, "claimed", ["jira"]);
    await q.outbox.drainAsync(adapter);
    check(mock.writes.length === 1 && q.outbox.pending("jira").length === 2);
  }));
Deno.test("旧版が投稿済みの失敗コメントは旧本文の一致だけで受領し、新しい文面で追記しない", () =>
  withCloud(async (q, ledger, mock) => {
    const options = mock.options(q), adapter = trackingAdapter(ledger, options);
    reserve(q, "opened", ["jira"]);
    await q.outbox.drainAsync(adapter);
    const head = ledger.head("jira", issue)!;
    const scope = head.intent.scope, prior = head.result!;
    q.outbox.reserve(
      issue,
      "failure",
      ["jira"],
      JSON.stringify({
        job: { issue, stage: "queued", hold: null, failures: 1, attempt: 1 },
      }),
    );
    const op = q.outbox.pending("jira")[0],
      key = "Floorp/jira/" + issue + "/" + op.id;
    const old = [
      "受付",
      "1",
      "https://github.com/Floorp-Projects/Floorp/issues/" + issue,
      key,
    ].join(" · ");
    const cloud = new CloudTracking(options.site, options.send);
    const write = await cloud.prepare("jira", issue, old, prior);
    const intent: Intent = {
      key,
      scope,
      service: "jira",
      issue,
      serial: op.id,
      prior,
      peerId: null,
      fingerprint: await hash(
        JSON.stringify([scope, key, op.event, op.payload, "受付"]),
      ),
      expectedBodyHash: await hash(old),
    };
    intent.reservation = reservationDigest(intent, op.event, op.payload);
    check(ledger.begin(intent));
    await cloud.write(write);
    const original = mock.comments[0].body;
    mock.comments[0].body = JSON.parse(
      JSON.stringify(original).replace("受付", "変更済み"),
    );
    await q.outbox.drainAsync(adapter);
    check(q.outbox.pending("jira")[0]?.uncertain && mock.comments.length === 1);
    mock.comments[0].body = original;
    await q.outbox.drainAsync(adapter);
    check(
      !q.outbox.pending("jira").length && mock.comments.length === 1 &&
        mock.writes.length === 2,
    );
  }));

for (
  const [name, service, raw, link] of [
    [
      "Jira 重複キー",
      "jira",
      '{"isLast":false,"isL\\u0061st":true,"issues":[]}',
      "",
    ],
    [
      "Jira 警告の型違い",
      "jira",
      '{"isLast":true,"issues":[],"warningMessages":{}}',
      "",
    ],
    [
      "Confluence 次ページ",
      "confluence",
      '{"results":[]}',
      '</wiki/api/v2/pages?cursor=2>; rel="next"',
    ],
    ["Confluence 不正なリンク", "confluence", '{"results":[],"_links":[]}', ""],
  ] as const
) {
  Deno.test(
    "同期検索の不確かな空結果では作成しない " + name,
    () =>
      withCloud(async (q, ledger, mock) => {
        reserve(q, "opened", [service]);
        const options = mock.options(q);
        options.send = (req) =>
          req.method === "GET"
            ? Promise.resolve(
              new Response(raw, {
                headers: {
                  "Content-Type": "application/json",
                  ...(link ? { link } : {}),
                },
              }),
            )
            : mock.http(req);
        await q.outbox.drainAsync(trackingAdapter(ledger, options));
        check(
          !mock.writes.length && q.outbox.pending().length === 1 &&
            !q.outbox.pending()[0].uncertain,
        );
        await q.outbox.drainAsync(trackingAdapter(ledger, mock.options(q)));
        check(Number(mock.writes.length) === 1 && !q.outbox.pending().length);
      }),
  );
}

Deno.test("同期検索後のJira本文に別リンクがあれば再起動後も受領を保留", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const mock = new Services();
  let q = new Queue(path), ledger = new TrackingLedger(path);
  try {
    mock.lose = true;
    reserve(q, "opened", ["jira"]);
    await q.outbox.drainAsync(trackingAdapter(ledger, mock.options(q)));
    q.close();
    ledger.close();
    q = new Queue(path);
    ledger = new TrackingLedger(path);
    const original = mock.description;
    const altered = structuredClone(original) as {
      content: { content: object[] }[];
    };
    Object.assign(altered.content[0].content[0], {
      marks: [{ type: "link", attrs: { href: "https://other.invalid/" } }],
    });
    mock.description = altered;
    const adapter = trackingAdapter(ledger, mock.options(q));
    await q.outbox.drainAsync(adapter);
    check(q.outbox.pending()[0]?.uncertain && mock.writes.length === 1);
    mock.description = original;
    await q.outbox.drainAsync(adapter);
    check(!q.outbox.pending().length && mock.writes.length === 1);
  } finally {
    q.close();
    ledger.close();
    Deno.removeSync(path);
  }
});
Deno.test("再起動後も Jira 作成時の ID と違う履歴を参照・追記しない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const q = new Queue(path), db = new DatabaseSync(path), mock = new Services();
  let ledger = new TrackingLedger(path);
  try {
    check(q.receive(opened(issue)));
    await dispatch(q, ledger, mock);
    await dispatch(q, ledger, mock);
    const scope = await trackingScope(site);
    const ref = (view: "history" | "current" = "current") =>
      ledger.verifiedReference(q.outbox, "jira", issue, scope, view);
    const step = ref();
    check(step?.intent.prior);
    const original = db.prepare(
      "SELECT operation FROM tracking_steps WHERE service='jira' ORDER BY serial LIMIT 1",
    ).get()!;
    const pin = db.prepare(
      "INSERT OR REPLACE INTO creation_hints VALUES('tracking_steps',?,?)",
    );
    ledger.close();
    pin.run(String(original.operation), "99999");
    ledger = new TrackingLedger(path);
    check(!ref() && !ref("history"));
    check(
      ledger.verifiedReference(q.outbox, "confluence", issue, scope, "current"),
    );
    const count = mock.writes.length;
    reserve(q, "claimed", ["jira"]);
    await dispatch(q, ledger, mock);
    check(mock.writes.length === count);
    pin.run(String(original.operation), step.result.id);
    pin.run(step.intent.key, step.result.id);
    check(!ref());
    db.prepare("DELETE FROM creation_hints WHERE operation=?").run(
      step.intent.key,
    );
    check(ref());
    const swap = db.prepare(
      "UPDATE tracking_steps SET intent=json_set(intent,'$.issue',?) WHERE operation=?",
    );
    swap.run(issue + 1, step.intent.key);
    await dispatch(q, ledger, mock);
    check(mock.writes.length === count);
    swap.run(issue, step.intent.key);
    await dispatch(q, ledger, mock);
    check(mock.writes.length === count + 1);
  } finally {
    ledger.close();
    db.close();
    q.close();
    Deno.removeSync(path);
  }
});
