import { NotSent, type Operation } from "./outbox.ts";
import { opened } from "./demo.ts";
import { Queue } from "./queue.ts";
import { trackingAdapter, type TrackingOptions } from "./tracking.ts";
import { TrackingLedger } from "./tracking_ledger.ts";

function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Tracking contract mismatch");
}
const site = {
  origin: "https://tracking.invalid",
  accountId: "synthetic-bot",
  projectId: "110",
  issueTypeId: "120",
  spaceId: "130",
  parentId: "140",
};
const issue = 88, task = "/rest/api/3/issue", pages = "/wiki/api/v2/pages";
const author = { accountId: site.accountId };
const comment = task + "/23/comment";
const updated = "2026-01-01T00:00:00Z";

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

// Synthetic HTTP transport only. No credentials, external URLs or requests.
class Services {
  writes: string[] = [];
  reads = 0;
  tasks: { id: string }[] = [];
  pageIds: { id: string }[] = [];
  description = {};
  fields: Record<string, unknown> = {};
  page = "";
  pageVersion = 0;
  comments: { id: string; body: unknown; author: { accountId: string } }[] = [];
  lose = false;
  conflict = false;
  allow = true;
  options(q: Queue): TrackingOptions {
    return {
      site,
      outbox: q.outbox,
      stages: { queued: "受付", working: "作業中" },
      send: (r) => this.http(r),
      canWrite: () => this.allow,
    };
  }
  async http(req: Request) {
    const url = new URL(req.url), path = url.pathname;
    check(
      url.origin === site.origin && req.redirect === "error" &&
        req.credentials === "omit",
    );
    check(!req.headers.has("authorization"));
    if (req.method === "GET") {
      this.reads++;
      if (path === "/rest/api/3/search/jql") {
        check(url.searchParams.get("jql")?.includes("floorp-steward-88"));
        return Response.json({ isLast: true, issues: this.tasks });
      }
      if (path === pages) {
        check(url.searchParams.get("space-id") === site.spaceId);
        return Response.json({ results: this.pageIds });
      }
      if (path === task + "/23") {
        return Response.json({
          id: "23",
          key: "DEMO-1",
          fields: {
            ...this.fields,
            description: this.description,
            creator: author,
          },
        });
      }
      if (path === comment) {
        const startAt = Number(url.searchParams.get("startAt"));
        return Response.json({
          comments: this.comments.slice(startAt, startAt + 1),
          total: this.comments.length,
          startAt,
        });
      }
      const receipt = this.comments.find((c) => path === comment + "/" + c.id);
      if (receipt) return Response.json(receipt);
      if (path === pages + "/25") {
        check(url.searchParams.get("body-format") === "storage");
        return Response.json({
          id: "25",
          title: "Floorp-Projects/Floorp #88",
          parentId: site.parentId,
          spaceId: site.spaceId,
          status: "current",
          version: { number: this.pageVersion, authorId: site.accountId },
          body: { storage: { value: this.page } },
        });
      }
      return new Response(null, { status: 404 });
    }
    this.writes.push(req.method + " " + path);
    const body = await req.json();
    check(!JSON.stringify(body).includes("excluded-note"));
    let id: string;
    if (path === task && req.method === "POST") {
      check(
        body.fields.project.id === site.projectId &&
          body.fields.issuetype.id === site.issueTypeId,
      );
      this.fields = { ...body.fields, updated };
      this.description = body.fields.description;
      id = "23";
      this.tasks.push({ id });
    } else if (path === comment && req.method === "POST") {
      id = String(27 + this.comments.length);
      this.comments.push({ id, body: body.body, author });
    } else if (path === pages && req.method === "POST") {
      check(body.parentId === site.parentId && body.spaceId === site.spaceId);
      this.page = body.body.value;
      this.pageVersion = 1;
      id = "25";
      this.pageIds.push({ id });
    } else if (path === pages + "/25" && req.method === "PUT") {
      check(body.id === "25" && body.version.number === this.pageVersion + 1);
      if (this.conflict) {
        this.page += "<p>manual</p>";
        this.pageVersion++;
        return new Response(null, { status: 409 });
      }
      this.page = body.body.value;
      this.pageVersion++;
      id = "25";
    } else throw Error("Unexpected method");
    if (this.lose) throw new NotSent("synthetic transport lost response");
    return Response.json({ id }, { status: req.method === "POST" ? 201 : 200 });
  }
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
