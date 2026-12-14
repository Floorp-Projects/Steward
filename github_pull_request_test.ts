import {
  recordBaseline,
  recordProposal,
  submitProposal,
} from "./case_record.ts";
import { opened } from "./demo.ts";
import { githubPullRequests, type Publication } from "./github_pull_request.ts";
import { MockServices, NotSent, type Operation } from "./outbox.ts";
import { Queue, REPO } from "./queue.ts";
import { MockGVisor, Worker } from "./worker.ts";

function eq(actual: unknown, expected: unknown) {
  if (actual !== expected) throw Error(`expected ${expected}, got ${actual}`);
}
const sha = "a".repeat(40);
const base = {
  os: "Windows",
  version: "1.2",
  steps: ["タブを固定", "再起動"],
  actual: "固定が解除",
  expected: "固定を維持",
  impact: "internal impact",
  reproduced: true,
  before: "失敗",
  criteria: ["固定を維持", "通常のタブは変更しない"],
};
const proposal = {
  cause: "復元漏れ",
  fix: "保存済みの状態を復元",
  after: "再現せず",
  risks: "他 OS 未検証",
  regression: "test/tabs",
  sha,
  approaches: [{
    plan: "internal plan",
    accepted: true,
    reason: "internal reason",
    decidedBy: "internal actor",
  }],
};
const publication: Publication = {
  repo: REPO,
  issue: 1,
  issueUpdatedAt: "2026-12-01T12:00:00Z",
  base: "main",
  sha,
  previousReceipt: null,
  publicLinks: {
    approved: true,
    site: "example",
    jira: "TEST-3",
    space: "TEST",
    page: 4,
  },
};
const op: Operation = {
  id: 10,
  issue: 1,
  target: "github",
  event: "qa",
  tries: 1,
  generation: 0,
  uncertain: true,
  payload: JSON.stringify({ job: { sha }, summary: { ...base, ...proposal } }),
};
const key = "Floorp/github/1/10";
const api = "https://api.github.com/repos/" + REPO;

class GitHubFixture {
  calls: Request[] = [];
  writes: Record<string, unknown>[] = [];
  saved?: { title: string; body: string };
  current = sha;
  approved: Publication | null = publication;
  active = true;
  assigned = false;
  hidden = false;
  lost = false;
  extra = false;
  change: Record<string, unknown> = {};
  beforeRef = () => {};
  beforeRead = () => {};
  pull() {
    return {
      number: 19,
      state: "open",
      draft: true,
      merged: false,
      html_url: "https://github.com/" + REPO + "/pull/19",
      user: { id: 8, type: "Bot" },
      head: { ref: "steward/1", sha: this.current, repo: { full_name: REPO } },
      base: { ref: "main", repo: { full_name: REPO } },
      ...this.saved,
      ...this.change,
    };
  }
  async request(req: Request) {
    this.calls.push(req);
    const url = new URL(req.url);
    if (req.url === api + "/issues/1") {
      return Response.json({
        number: 1,
        repository_url: api,
        state: "open",
        user: { type: "User" },
        updated_at: "2026-12-01T12:00:00Z",
        assignees: this.assigned ? [{}] : [],
      });
    }
    if (req.url === api + "/git/ref/heads/steward/1") {
      this.beforeRef();
      return Response.json({
        ref: "refs/heads/steward/1",
        object: { type: "commit", sha: this.current },
      });
    }
    if (req.method === "GET") {
      if (req.url === api + "/pulls/19" && this.saved) {
        this.beforeRead();
        return Response.json(this.pull());
      }
      if (
        url.origin + url.pathname === api + "/pulls" &&
        url.searchParams.get("state") === "all" &&
        url.searchParams.get("head") === "Floorp-Projects:steward/1"
      ) {
        return Response.json(
          !this.saved || this.hidden
            ? []
            : this.extra
            ? [{ number: 19 }, { number: 20 }]
            : [{ number: 19 }],
        );
      }
      return new Response(null, { status: 404 });
    }
    const data = await req.json();
    this.writes.push(data);
    if (req.method === "POST" && req.url === api + "/pulls" && !this.saved) {
      this.saved = { title: data.title, body: data.body };
    } else if (
      req.method === "PATCH" && req.url === api + "/pulls/19" && this.saved
    ) {
      this.saved.body = data.body;
    } else return new Response(null, { status: 422 });
    if (this.lost) throw new NotSent("synthetic lost response");
    return Response.json(this.pull(), {
      status: req.method === "POST" ? 201 : 200,
    });
  }
  adapter(
    other: import("./outbox.ts").AsyncAdapter = {
      apply: () => "unrelated",
      lookup: () => ({ kind: "unknown" } as const),
    },
  ) {
    return githubPullRequests({
      request: (req) => this.request(req),
      botId: 8,
      reviewed: () => this.approved,
      canPublish: () => this.active,
    }, other);
  }
}

Deno.test("調査記録から専用ブランチの draft PR を予約し、応答喪失後は再起動しても照合だけを行う", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let q = new Queue(path);
  const other = new MockServices(), remote = new GitHubFixture();
  try {
    q.receive(opened(1));
    const worker = new Worker(q, new MockGVisor()), job = worker.start()!;
    eq(recordBaseline(q, job, base), true);
    eq(recordProposal(q, job, proposal), true);
    eq(submitProposal(q, worker, job, "branch"), true);
    remote.lost = true;
    await q.outbox.drainAsync(remote.adapter(other));
    eq(remote.writes.length, 1);
    const [lost] = q.outbox.pending();
    eq(lost.target, "github");
    eq(lost.uncertain, true);
    eq(lost.tries, 1);
    const body = String(remote.writes[0].body);
    for (
      const value of [
        "Floorp Steward (Bot)",
        "/issues/1",
        "/compare/main..." + sha,
        "https://example.atlassian.net/browse/TEST-3",
        "https://example.atlassian.net/wiki/spaces/TEST/pages/4",
        "タブを固定",
        "通常のタブは変更しない",
        proposal.regression,
        proposal.risks,
        "Floorp/github/1/" + lost.id,
      ]
    ) eq(body.includes(value), true);
    eq(body.includes("internal"), false);
    eq(remote.writes[0].head, "steward/1");
    eq(remote.writes[0].base, "main");
    eq(remote.writes[0].draft, true);
    q.close();
    q = new Queue(path);
    remote.hidden = true;
    await q.outbox.drainAsync(remote.adapter(other));
    eq(q.outbox.pending()[0].uncertain, true);
    remote.hidden = false;
    remote.extra = true;
    await q.outbox.drainAsync(remote.adapter(other));
    eq(q.outbox.pending()[0].uncertain, true);
    remote.extra = false;
    remote.active = false;
    q.outbox.withdrawGitHub(1);
    await q.outbox.drainAsync(remote.adapter(other));
    eq(q.outbox.pending().length, 0);
    eq(remote.writes.length, 1);
    eq(remote.calls.filter((r) => r.method !== "GET").length, 1);
    for (const req of remote.calls) {
      eq(req.credentials, "omit");
      eq(req.redirect, "error");
      eq(req.headers.has("Authorization"), false);
      eq(req.url.startsWith(api + "/"), true);
    }
  } finally {
    other.close();
    q.close();
    Deno.removeSync(path);
  }
});

Deno.test("次の修正は前回の受領と同一の PR だけを更新し、手動編集や別 PR を上書きしない", async () => {
  const remote = new GitHubFixture(), adapter = remote.adapter();
  const receipt = await adapter.apply(key, op);
  eq(JSON.parse(receipt).number, 19);
  eq(remote.calls.at(-1)?.url, api + "/pulls/19");
  eq(remote.calls.at(-1)?.method, "GET");
  eq(remote.saved!.body.includes("internal"), false);
  eq(await adapter.apply(key, op), receipt);
  eq(remote.writes.length, 1);
  const next = "b".repeat(40);
  const request = {
    ...op,
    id: 11,
    payload: JSON.stringify({
      job: { sha: next },
      summary: { ...base, ...proposal, fix: "再修正" },
    }),
  };
  const id = "Floorp/github/1/11";
  remote.current = next;
  const updated = { ...publication, sha: next, previousReceipt: receipt };
  const original = remote.saved!.body;
  for (
    const previousReceipt of [
      null,
      JSON.stringify({ ...JSON.parse(receipt), number: 20 }),
      receipt,
    ]
  ) {
    remote.approved = { ...updated, previousReceipt };
    if (previousReceipt === receipt) remote.saved!.body += "manual edit";
    await refused(() => adapter.apply(id, request));
    eq(remote.writes.length, 1);
  }
  remote.saved!.body = original;
  remote.approved = updated;
  remote.beforeRef = () => {
    remote.saved!.body += "edit during preflight";
  };
  await refused(() => adapter.apply(id, request));
  eq(remote.writes.length, 1);
  remote.beforeRef = () => {};
  remote.saved!.body = original;
  const newReceipt = await adapter.apply(id, request);
  eq(JSON.parse(newReceipt).number, 19);
  eq(JSON.parse(newReceipt).sha, next);
  eq(Object.keys(remote.writes[1]).join(), "body");
  eq(remote.saved!.body.includes("再修正"), true);
  eq(remote.calls.filter((r) => r.method === "PATCH").length, 1);
  eq((await adapter.lookup(id, request)).kind, "confirmed");
  eq(remote.writes.length, 2);
});

async function refused(run: () => string | Promise<string>) {
  try {
    await run();
  } catch (e) {
    if (e instanceof NotSent) return;
    throw e;
  }
  throw Error("Expected publication to be withheld");
}

Deno.test("未承認・担当済み・不一致のブランチ・GET 中の停止では書き込まない", async () => {
  const remote = new GitHubFixture(), adapter = remote.adapter();
  for (
    const approved of [
      null,
      { ...publication, issue: 2 },
      { ...publication, sha: "c".repeat(40) },
      {
        ...publication,
        publicLinks: { ...publication.publicLinks!, site: "not/a/site" },
      },
    ]
  ) {
    remote.approved = approved;
    await refused(() => adapter.apply(key, op));
  }
  remote.approved = publication;
  await refused(() => adapter.apply("other", op));
  await refused(() =>
    adapter.apply(key, { ...op, payload: JSON.stringify({ job: { sha } }) })
  );
  await refused(() =>
    adapter.apply(key, {
      ...op,
      payload: JSON.stringify({
        job: { sha },
        summary: { ...base, ...proposal, fix: "https://internal.example/" },
      }),
    })
  );
  eq(remote.calls.length, 0);
  remote.approved = { ...publication, issueUpdatedAt: "2026-11-01T12:00:00Z" };
  await refused(() => adapter.apply(key, op));
  remote.approved = publication;
  remote.assigned = true;
  await refused(() => adapter.apply(key, op));
  remote.assigned = false;
  remote.current = "c".repeat(40);
  await refused(() => adapter.apply(key, op));
  remote.current = sha;
  remote.beforeRef = () => {
    remote.active = false;
  };
  await refused(() => adapter.apply(key, op));
  eq(remote.writes.length, 0);
});

Deno.test("作成直後の読み戻しで本文が変わった場合は、成功応答だけで受領を確定しない", async () => {
  const remote = new GitHubFixture(), adapter = remote.adapter();
  remote.approved = { ...publication, publicLinks: undefined };
  remote.beforeRead = () => {
    remote.change = { body: "changed" };
  };
  let uncertain = false;
  try {
    await adapter.apply(key, op);
  } catch (error) {
    uncertain = error instanceof Error && !(error instanceof NotSent);
  }
  eq(uncertain, true);
  eq(remote.saved!.body.includes("atlassian.net"), false);
  eq((await adapter.lookup(key, op)).kind, "unknown");
  remote.beforeRead = () => {};
  remote.change = {};
  eq((await adapter.lookup(key, op)).kind, "confirmed");
  eq(remote.writes.length, 1);
});

Deno.test("PR 一覧のページ継続、読取失敗、応答超過は未送信の証明や空の検索結果に使わない", async () => {
  for (
    const response of [
      () =>
        Response.json([], {
          headers: { Link: '<https://example.invalid/>; rel="next"' },
        }),
      () => new Response(null, { status: 503 }),
      () => Response.json(["x".repeat(2 ** 20)]),
    ]
  ) {
    const remote = new GitHubFixture(), adapter = remote.adapter();
    const request = remote.request.bind(remote);
    remote.request = (req) =>
      req.url.startsWith(api + "/pulls?")
        ? Promise.resolve(response())
        : request(req);
    await refused(() => adapter.apply(key, op));
    eq((await adapter.lookup(key, op)).kind, "unknown");
    eq(remote.writes.length, 0);
  }
});

Deno.test("作成応答や読み戻しが別リポジトリ・作成者・本文・SHA なら成否不明を維持", async () => {
  for (
    const mismatch of [
      { head: { ref: "steward/1", sha, repo: { full_name: "other/repo" } } },
      { user: { type: "Bot", id: 9 } },
      { body: "wrong" },
      {
        head: {
          ref: "steward/1",
          sha: "b".repeat(40),
          repo: { full_name: REPO },
        },
      },
      { base: { ref: "release", repo: { full_name: REPO } } },
      { state: "closed" },
    ]
  ) {
    const remote = new GitHubFixture(), adapter = remote.adapter();
    remote.change = mismatch;
    let unknown = false;
    try {
      await adapter.apply(key, op);
    } catch (error) {
      unknown = error instanceof Error && !(error instanceof NotSent);
    }
    eq(unknown, true);
    eq((await adapter.lookup(key, op)).kind, "unknown");
    eq(remote.writes.length, 1);
  }
});
