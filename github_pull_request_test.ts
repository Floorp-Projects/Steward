import { githubDraftClient } from "./github_draft_client.ts";
import { githubBranchClient } from "./github_branch_client.ts";
import { inspectSnapshot, snapshotDigest } from "./snapshot.ts";
import { DatabaseSync } from "node:sqlite";
import {
  type BranchIntent,
  type BranchPolicy,
  prepareBranches,
} from "./github_branch.ts";
import {
  recordBaseline,
  recordProposal,
  submitProposal,
} from "./case_record.ts";
import { opened } from "./demo.ts";
import type { PublishedDraft } from "./github_publication_store.ts";
import {
  type AtomicDraftUpdates,
  githubPullRequests,
  previewPublication,
  type Publication,
} from "./github_pull_request.ts";
import { MockServices, NotSent, type Operation } from "./outbox.ts";
import { Queue, REPO } from "./queue.ts";
import { MockGVisor, Worker } from "./worker.ts";

function detachedSnapshot(db: DatabaseSync, path: string) {
  const detached = path + ".copy";
  // All synthetic writers are idle at these checkpoints.
  eq(db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy, 0);
  Deno.copyFileSync(path, detached);
  try {
    const digest = snapshotDigest(detached);
    const state = inspectSnapshot(detached, digest);
    eq(snapshotDigest(detached), digest);
    return state;
  } finally {
    Deno.removeSync(detached);
  }
}

function eq(actual: unknown, expected: unknown) {
  if (actual !== expected) throw Error(`expected ${expected}, got ${actual}`);
}
import {
  api,
  approve,
  base,
  branchIssue,
  key,
  op,
  proposal,
  seedBranch,
  sha,
  target,
} from "./testing/branch_fixture.ts";
const publication = await approve(op, target);

class GitHubFixture {
  private attempts = new Map<string, PublishedDraft>();
  private identity(op: Readonly<Operation>) {
    return JSON.stringify([
      op.id,
      op.generation,
      op.tries,
      op.issue,
      op.payload,
    ]);
  }
  publications: Parameters<typeof githubPullRequests>[0]["publications"] = {
    save: (op, draft) => {
      const id = this.identity(op);
      if (this.attempts.has(id)) return false;
      this.attempts.set(id, structuredClone(draft));
      return true;
    },
    pin: (op, draft, number) => {
      const id = this.identity(op), saved = this.attempts.get(id);
      if (
        !saved || JSON.stringify(saved) !== JSON.stringify(draft) ||
        (saved.number !== null && saved.number !== number)
      ) return false;
      this.attempts.set(id, { ...saved, number });
      return true;
    },
    saved: (op) => this.attempts.get(this.identity(op)),
  };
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
  beforeReplace = () => {};
  replacements = 0;
  atomic = false;
  updates: AtomicDraftUpdates = {
    guarantee: "compare-and-swap",
    replaceIfUnchanged: (expected, body, signal) => {
      this.replacements++;
      signal.throwIfAborted();
      this.beforeReplace();
      const current = this.pull();
      if (
        !this.saved || current.number !== expected.number ||
        current.user.type !== "Bot" || current.user.id !== expected.botId ||
        current.state !== expected.state || current.draft !== expected.draft ||
        current.merged !== expected.merged ||
        current.title !== expected.title ||
        current.head.repo.full_name !== expected.repo ||
        current.base.repo.full_name !== expected.repo ||
        current.head.ref !== expected.head ||
        current.base.ref !== expected.base ||
        current.head.sha !== expected.sha || current.body !== expected.body
      ) {
        return Promise.resolve({ kind: "conflict" });
      }
      this.saved.body = body;
      this.writes.push({ body });
      if (this.lost) {
        throw new NotSent("synthetic conditional update reply lost");
      }
      return Promise.resolve({ kind: "updated", pull: this.pull() });
    },
  };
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
      publications: this.publications,
      request: (req) => this.request(req),
      botId: 8,
      reviewed: () => this.approved,
      canPublish: () => this.active,
      updates: this.atomic ? this.updates : undefined,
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
    const pending = q.outbox.pending().find((entry) =>
      entry.target === "github"
    )!;
    remote.approved = await approve(pending, target);
    remote.publications = q.github.publications;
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
    remote.publications = q.github.publications;
    remote.approved = null;
    const saved = q.github.publications.saved(lost)!;
    eq(saved.key, "Floorp/github/1/" + lost.id);
    eq(saved.number, null);
    eq(JSON.stringify(saved).includes("atlassian.net"), false);
    eq(JSON.stringify(saved).includes(proposal.regression), false);
    eq(q.github.publications.save(lost, saved), false);
    for (
      const changed of [
        { tries: lost.tries + 1 },
        { generation: lost.generation + 1 },
        { issue: 2 },
        { payload: "{}" },
        { event: "closed" },
      ]
    ) eq(q.github.publications.saved({ ...lost, ...changed }), undefined);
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
  const remote = new GitHubFixture();
  remote.atomic = true;
  const adapter = remote.adapter();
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
  const updated = { ...target, sha: next, previousReceipt: receipt };
  const original = remote.saved!.body;
  for (
    const previousReceipt of [
      null,
      JSON.stringify({ ...JSON.parse(receipt), number: 20 }),
      receipt,
    ]
  ) {
    remote.approved = await approve(request, { ...updated, previousReceipt });
    if (previousReceipt === receipt) remote.saved!.body += "manual edit";
    await refused(() => adapter.apply(id, request));
    eq(remote.writes.length, 1);
  }
  remote.saved!.body = original;
  remote.approved = await approve(request, updated);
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
  eq(remote.calls.filter((r) => r.method === "PATCH").length, 0);
  eq(remote.replacements, 1);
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

Deno.test("公開前のプレビューと送信するタイトル・本文・リンクが一致し、未承認の差し替えは照合にも使わない", async () => {
  const remote = new GitHubFixture(), adapter = remote.adapter();
  const preview = await previewPublication(op, target);
  eq(preview.digest, publication.approvedDigest);
  eq(/^sha256:[0-9a-f]{64}$/.test(preview.digest), true);
  eq(Object.isFrozen(preview) && Object.isFrozen(preview.links), true);
  eq(preview.links.length, 4);
  eq(preview.links.every((link) => preview.body.includes(link)), true);
  eq(preview.body.includes("internal"), false);
  const changed = {
    ...op,
    payload: JSON.stringify({
      job: { sha },
      summary: { ...base, ...proposal, fix: "未承認の変更" },
    }),
  };
  eq(
    (await previewPublication(changed, target)).digest === preview.digest,
    false,
  );
  await refused(() => adapter.apply(key, changed));
  eq((await adapter.lookup(key, changed)).kind, "unknown");
  for (
    const mismatched of [
      target as Publication,
      { ...publication, approvedDigest: "sha256:" + "0".repeat(64) },
      { ...publication, publicLinks: undefined },
      { ...publication, publicLinks: { ...target.publicLinks!, page: 27 } },
      {
        ...publication,
        publicLinks: { ...target.publicLinks!, jira: "OTHER-8" },
      },
      { ...publication, base: "release" },
      { ...publication, issueUpdatedAt: "2026-12-01T12:00:01Z" },
      { ...publication, previousReceipt: "{}" },
    ]
  ) {
    remote.approved = mismatched;
    await refused(() => adapter.apply(key, op));
    eq((await adapter.lookup(key, op)).kind, "unknown");
  }
  remote.approved = publication;
  await refused(() => adapter.apply("Floorp/github/1/11", { ...op, id: 11 }));
  eq(remote.calls.length, 0);
  await adapter.apply(key, op);
  eq(remote.writes.length, 1);
  eq(remote.writes[0].title, preview.title);
  eq(remote.writes[0].body, preview.body);
});

Deno.test("事前照合中に承認が取り消されたら送信しない", async () => {
  const remote = new GitHubFixture(), adapter = remote.adapter();
  remote.beforeRef = () => {
    remote.approved = null;
  };
  await refused(() => adapter.apply(key, op));
  eq(remote.writes.length, 0);
});

async function revision() {
  const remote = new GitHubFixture();
  const receipt = await remote.adapter().apply(key, op);
  remote.current = "b".repeat(40);
  const next = {
    ...op,
    id: 11,
    payload: JSON.stringify({
      job: { sha: remote.current },
      summary: { ...base, ...proposal, fix: "再検証後の修正" },
    }),
  };
  remote.approved = await approve(next, {
    ...target,
    sha: remote.current,
    previousReceipt: receipt,
  });
  return { remote, next, id: "Floorp/github/1/11" };
}

Deno.test("既存 PR の条件付き更新を保証できない場合は通常の PATCH に切り替えない", async () => {
  const { remote, next, id } = await revision();
  const original = remote.saved!.body;
  await refused(() => remote.adapter().apply(id, next));
  eq(remote.replacements, 0);
  remote.atomic = true;
  remote.updates.replaceIfUnchanged = () =>
    Promise.resolve({ kind: "unsupported" });
  await refused(() => remote.adapter().apply(id, next));
  eq(remote.writes.length, 1);
  eq(remote.saved!.body, original);
  eq(remote.calls.some((r) => r.method === "PATCH"), false);
});

for (const change of ["body", "title", "head", "draft"]) {
  Deno.test(
    "最終照合後から条件付き更新までの人手変更を保護 " + change,
    async () => {
      const { remote, next, id } = await revision();
      const original = remote.saved!.body;
      remote.atomic = true;
      remote.beforeReplace = () => {
        if (change === "body") remote.saved!.body = "manual";
        if (change === "title") remote.saved!.title = "manual";
        if (change === "head") remote.current = "c".repeat(40);
        if (change === "draft") remote.change = { draft: false };
      };
      await refused(() => remote.adapter().apply(id, next));
      eq(remote.replacements, 1);
      eq(remote.writes.length, 1);
      eq(remote.saved!.body, change === "body" ? "manual" : original);
      eq(remote.calls.some((r) => r.method === "PATCH"), false);
    },
  );
}

Deno.test("条件付き更新の受領消失後は承認本文を読取照合し、再度更新しない", async () => {
  const { remote, next, id } = await revision();
  remote.atomic = true;
  remote.lost = true;
  const result = await Promise.resolve(remote.adapter().apply(id, next))
    .catch((e: unknown) => e);
  eq(result instanceof Error && !(result instanceof NotSent), true);
  eq(remote.replacements, 1);
  eq(remote.writes.length, 2);
  remote.atomic = false;
  remote.active = false;
  remote.approved = null;
  const lookup = await remote.adapter().lookup(id, next);
  eq(lookup.kind, "confirmed");
  eq(remote.replacements, 1);
  eq(remote.writes.length, 2);
});

Deno.test("送信直後に承認撤回。後の別承認や一覧の空欄では再送せず、元の送信内容だけを確認", async () => {
  const remote = new GitHubFixture();
  const send = remote.request.bind(remote);
  remote.request = async (req) => {
    const response = await send(req);
    if (req.method === "POST") remote.approved = null;
    return response;
  };
  const adapter = remote.adapter();
  async function uncertain() {
    const result = await Promise.resolve(adapter.apply(key, op)).catch((
      e: unknown,
    ) => e);
    eq(result instanceof Error && !(result instanceof NotSent), true);
  }
  await uncertain();
  const original = remote.saved!.body;
  remote.hidden = true;
  remote.approved = await approve(op, { ...target, publicLinks: undefined });
  eq((await adapter.lookup(key, op)).kind, "unknown");
  await uncertain();
  remote.hidden = false;
  remote.saved!.body = (await previewPublication(op, remote.approved)).body;
  eq((await adapter.lookup(key, op)).kind, "unknown");
  remote.approved = null;
  remote.saved!.body = original;
  eq((await adapter.lookup(key, op)).kind, "confirmed");
  eq(remote.writes.length, 1);
  eq(remote.calls.filter((r) => r.method !== "GET").length, 1);
});

Deno.test("照合記録が残らない場合は書き込まず、現在の承認だけで既送信扱いにしない", async () => {
  const remote = new GitHubFixture();
  remote.publications.save = () => false;
  const adapter = remote.adapter();
  const result = await Promise.resolve(adapter.apply(key, op)).catch((
    e: unknown,
  ) => e);
  eq(result instanceof Error, true);
  eq(remote.writes.length, 0);
  remote.saved = await previewPublication(op, target);
  eq((await adapter.lookup(key, op)).kind, "unknown");
  eq(remote.writes.length, 0);
});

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
  remote.approved = await approve(op, {
    ...target,
    issueUpdatedAt: "2026-11-01T12:00:00Z",
  });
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
  remote.approved = await approve(op, { ...target, publicLinks: undefined });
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
Deno.test("専用ブランチ更新は直前の受領と Bot を照合し、停止競合・異なる照合結果では進めない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const q = new Queue(path),
    peer = new Queue(path),
    db = new DatabaseSync(path);
  try {
    const prior = {
      repo: REPO,
      issue: 1,
      id: 8,
      number: 43,
      sha: "b".repeat(40),
      base: "main",
      head: "steward/1",
      digest: "d".repeat(64),
    };
    const receipt = JSON.stringify(prior);
    db.prepare("INSERT INTO jobs(issue,stage,backlog,sha) VALUES(1,'qa',0,?)")
      .run(sha);
    db.prepare(
      "INSERT INTO operations(id,issue,target,event,payload,tries,receipt) VALUES(8,1,'github','qa',?,1,?)",
    ).run(JSON.stringify({ job: { sha: prior.sha } }), receipt);
    db.prepare(
      "INSERT INTO operations(id,issue,target,event,payload) VALUES(10,1,'github','qa',?)",
    ).run(op.payload);
    const writes: BranchIntent[] = [];
    let doc = await approve(op, { ...target, previousReceipt: receipt });
    let result: Awaited<ReturnType<BranchPolicy["lookup"]>> = null,
      pause = false;
    let retry: { key: string; fence: string } | undefined;
    const policy: BranchPolicy = {
      guarantee: "atomic-fast-forward",
      approval: () => ({
        retry,
        digest: doc.approvedDigest,
        botId: 8,
        sha,
        baseSha: "c".repeat(40),
      }),
      publishIfUnchanged(intent) {
        writes.push(intent);
        return Promise.resolve();
      },
      lookup: () => Promise.resolve(result),
    };
    const run = (queue: Queue) =>
      prepareBranches(
        queue,
        policy,
        8,
        () => {
          if (pause) {
            q.requestMode("emergency");
            q.requestMode("running");
          }
          return Promise.resolve(
            Response.json({
              number: 1,
              state: "open",
              assignees: [],
              user: { type: "User" },
              repository_url: api,
              updated_at: target.issueUpdatedAt,
            }),
          );
        },
        () => doc,
        () => true,
        undefined,
        new AbortController().signal,
      );
    await run(q);
    eq(writes.length, 0);
    const saved = {
      ...prior,
      botId: 8,
      key: "Floorp/github/1/8",
      title: "Floorp Steward · Proposed fix for #1",
      approvedDigest: "sha256:" + "c".repeat(64),
    };
    const persist = db.prepare(
      "INSERT OR REPLACE INTO github_publication_writes VALUES(8,0,1,?)",
    );
    for (
      const changed of [{ botId: 9 }, { key: "Floorp/github/1/9" }, {
        approvedDigest: null,
      }]
    ) {
      persist.run(JSON.stringify({ ...saved, ...changed }));
      await run(q);
      eq(writes.length, 0);
    }
    persist.run(JSON.stringify(saved));
    doc = await approve(op, {
      ...target,
      previousReceipt: JSON.stringify({ ...prior, number: 44 }),
    });
    await run(q);
    eq(writes.length, 0);
    doc = await approve(op, { ...target, previousReceipt: receipt });
    pause = true;
    await run(q);
    eq(writes.length, 0);
    pause = false;
    await Promise.all([run(q), run(peer)]);
    eq(writes.length, 1);
    eq(writes[0].expected, prior.sha);
    const pending = q.outbox.pending("github")[0];
    for (
      const change of [
        { botId: 9 },
        { sha: prior.sha },
        { baseSha: sha },
        { expected: null },
        { key: "wrong" },
        { head: "other" },
      ]
    ) {
      result = { ...writes[0], ...change };
      await run(peer);
      eq(q.github.branches.ready(pending, doc, 8, policy), false);
    }
    const snapshot = () => detachedSnapshot(db, path);
    const old = writes[0];
    eq(snapshot()?.branchChecks, 1);
    db.exec("DELETE FROM github_branch_writes");
    const lostReservation = new Queue(path);
    try {
      await run(lostReservation);
      eq(writes.length, 1);
      eq(lostReservation.github.branches.waiting(), 1);
      db.exec(`UPDATE operations SET withdrawn=1 WHERE id=10;
        INSERT INTO operations(id,issue,target,event,payload) SELECT 11,issue,target,event,payload FROM operations WHERE id=10`);
      const newer = lostReservation.outbox.pending("github").find((o) =>
        o.id === 11
      )!;
      eq(lostReservation.github.branches.authorized(newer, 8), false);
      eq(
        lostReservation.github.branches.reserve(newer, {
          ...old,
          operation: 11,
          key: "Floorp/branch/1/11",
        }, lostReservation.modeRevision()),
        false,
      );
      db.exec(
        "DELETE FROM operations WHERE id=11;UPDATE operations SET withdrawn=0 WHERE id=10",
      );
      eq(lostReservation.github.branches.dashboardCounts().branchChecks, 1);
      eq(lostReservation.github.branches.ready(pending, doc, 8), false);
      eq(snapshot(), null);
    } finally {
      lostReservation.close();
    }
    db.prepare("INSERT INTO github_branch_writes VALUES(10,1,?,0)").run(
      JSON.stringify(old),
    );
    db.exec("UPDATE github_branch_writes SET confirmed=1");
    eq(q.github.branches.waiting(), 1);
    eq(q.github.branches.ready(pending, doc, 8, policy), false);
    eq(snapshot(), null);
    db.exec("UPDATE github_branch_writes SET confirmed=0");
    db.exec(
      "CREATE TRIGGER omit_history BEFORE UPDATE ON github_branch_history BEGIN SELECT RAISE(IGNORE);END",
    );
    result = old;
    await run(peer);
    eq(q.github.branches.waiting(), 1);
    eq(snapshot()?.branchChecks, 1);
    result = null;
    db.exec("DROP TRIGGER omit_history");
    db.exec(
      "UPDATE github_branch_writes SET intent=json_remove(intent,'$.head')",
    );
    eq(q.github.branches.pending().length, 0);
    eq(snapshot(), null);
    db.prepare("UPDATE github_branch_writes SET intent=?").run(
      JSON.stringify(old),
    );
    eq(q.github.branches.pending().length, 1);
    const counts = () => q.github.branches.dashboardCounts();
    eq(counts().branchChecks, 1);
    // A terminal hold also creates a private referral. The synthetic reset
    // must restore both sides before exercising the unrelated branch retry.
    eq(q.github.referrals.pending().length, 0);
    db.prepare("UPDATE jobs SET hold='security' WHERE issue=1").run();
    eq(counts().branchChecks, 0);
    eq(q.github.referrals.pending()[0]?.issue, 1);
    db.prepare("UPDATE jobs SET hold=NULL WHERE issue=1").run();
    eq(snapshot(), null);
    eq(
      db.prepare(
        "DELETE FROM private_referrals WHERE issue=1 AND confirmed IS NULL AND target IS NULL",
      ).run().changes,
      1,
    );
    eq(snapshot()?.branchChecks, 1);
    const rejected = {
      kind: "fenced-absent" as const,
      intent: old,
      fence: "decision-1",
    };
    result = { ...rejected, intent: { ...old, baseSha: sha } };
    await run(q);
    eq(q.github.branches.waiting(), 1);
    result = rejected;
    await Promise.all([run(q), run(peer)]);
    eq(q.github.branches.waiting(), 0);
    eq(counts().branchRejected, 1);
    eq(snapshot()?.branchRejections, 1);
    eq(counts().branchChecks, 0);
    db.prepare("UPDATE operations SET withdrawn=1 WHERE id=10").run();
    eq(counts().branchRejected, 0);
    await run(peer);
    eq(writes.length, 1);
    db.prepare("UPDATE operations SET withdrawn=0 WHERE id=10").run();
    eq(
      q.github.branches.authorized(pending, 9, {
        key: old.key,
        fence: rejected.fence,
      }),
      false,
    );
    eq(q.github.branches.ready(pending, doc, 8), false);
    eq(writes.length, 1);
    const reopened = new Queue(path);
    try {
      retry = { key: old.key, fence: "wrong" };
      await run(reopened);
      eq(writes.length, 1);
      retry = { key: old.key, fence: rejected.fence };
      pause = true;
      await run(reopened);
      eq(writes.length, 1);
      pause = false;
      await Promise.all([run(q), run(reopened)]);
      eq(writes.length, 2);
      eq(writes[1].key === old.key, false);
      eq(counts().branchRejected, 0);
      eq(counts().branchChecks, 1);
      eq(q.github.branches.waiting(), 1);
      await run(reopened);
      eq(q.github.branches.waiting(), 1);
      result = old;
      await run(reopened);
      eq(q.github.branches.ready(pending, doc, 8, policy), false);
    } finally {
      reopened.close();
    }
    result = writes[1];
    await run(peer);
    eq(q.github.branches.ready(pending, doc, 8, policy), true);
    eq(q.github.branches.ready(pending, doc, 8), false);
    const verified = snapshot();
    eq(verified?.branchConfirmed, 1);
    eq(verified?.branchRejections, 1);
    eq(verified?.releaseAllowed, false);
    eq(JSON.stringify(verified).includes(old.key), false);
    const ready = () => peer.github.branches.ready(pending, doc, 8, policy);
    for (
      const change of [
        { issue: 2 },
        { repo: "other/project" },
        { head: "steward/2" },
        { base: "other" },
        { key: old.key },
        { expected: null },
        { previousReceipt: null },
        { issueUpdatedAt: "2026-12-01T12:01:00Z" },
      ]
    ) {
      db.prepare("UPDATE github_branch_writes SET intent=? WHERE operation=10")
        .run(JSON.stringify({ ...writes[1], ...change }));
      eq(ready(), false);
    }
    db.prepare("UPDATE github_branch_writes SET intent=? WHERE operation=10")
      .run(JSON.stringify(writes[1]));
    eq(ready(), true);
    db.exec("DELETE FROM github_branch_writes");
    eq(counts().branchChecks, 1);
    eq(counts().branchRejected, 0);
    eq(snapshot(), null);
    await run(peer);
    eq(writes.length, 2);
    db.prepare("INSERT INTO github_branch_writes VALUES(10,1,?,1)").run(
      JSON.stringify(writes[1]),
    );
    eq(ready(), true);
    db.exec("DELETE FROM github_branch_rejections");
    eq(snapshot(), null);
    eq(ready(), false);
    eq(writes.length, 2);
  } finally {
    db.close();
    peer.close();
    q.close();
    Deno.removeSync(path);
  }
});

Deno.test("投稿前の照合で同じ下書きを発見したら再投稿せず、承認撤回後も元の番号で照合する", async () => {
  const remote = new GitHubFixture();
  const preview = await previewPublication(op, target);
  remote.saved = { title: preview.title, body: preview.body };
  const adapter = remote.adapter();
  const receipt = await adapter.apply(key, op);
  eq(JSON.parse(receipt).number, 19);
  eq(remote.writes.length, 0);
  eq(remote.publications.saved(op)?.number, 19);
  remote.approved = null;
  eq((await adapter.lookup(key, op)).kind, "confirmed");
  eq(remote.writes.length, 0);
});

Deno.test("作成済み PR 番号の保存失敗は照合待ち。再起動後は同じ番号だけを受領し再投稿しない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let q = new Queue(path);
  const peer = new DatabaseSync(path),
    remote = new GitHubFixture(),
    other = new MockServices();
  try {
    q.receive(opened(1));
    const worker = new Worker(q, new MockGVisor()), job = worker.start()!;
    eq(recordBaseline(q, job, base), true);
    eq(recordProposal(q, job, proposal), true);
    eq(submitProposal(q, worker, job, "branch"), true);
    const pending = q.outbox.pending("github")[0];
    remote.approved = await approve(pending, target);
    remote.publications = q.github.publications;
    peer.exec(
      "CREATE TRIGGER lost_number BEFORE UPDATE ON github_publication_writes BEGIN SELECT RAISE(IGNORE);END",
    );
    await q.outbox.drainAsync(remote.adapter(other));
    eq(remote.writes.length, 1);
    const lost = q.outbox.pending("github")[0];
    eq(lost.uncertain, true);
    eq(q.github.publications.saved(lost)?.number, null);
    q.close();
    q = new Queue(path);
    remote.publications = q.github.publications;
    remote.approved = null;
    peer.exec("DROP TRIGGER lost_number");
    const adapter = remote.adapter(other);
    const key = "Floorp/github/1/" + lost.id;
    eq((await adapter.lookup(key, lost)).kind, "confirmed");
    const stored = q.github.publications.saved(lost)!;
    eq(stored.number, 19);
    eq(q.github.publications.pin(lost, stored, 20), false);
    eq(
      q.github.publications.pin(
        { ...lost, generation: lost.generation + 1 },
        stored,
        19,
      ),
      false,
    );
    remote.change = { number: 20 };
    eq((await adapter.lookup(key, lost)).kind, "unknown");
    remote.change = {};
    await q.outbox.drainAsync(adapter);
    eq(q.outbox.pending("github").length, 0);
    eq(remote.writes.length, 1);
    eq(q.dashboardPublications(1)[0]?.publication, 19);
    eq(detachedSnapshot(peer, path)?.branchConfirmed, 0);
    peer.exec(
      "CREATE TEMP TABLE backup AS SELECT * FROM github_publication_writes",
    );
    for (
      const mutation of [
        "DELETE FROM github_publication_writes",
        "UPDATE github_publication_writes SET intent=json_set(intent,'$.botId',12345)",
        "UPDATE github_publication_writes SET intent=json_set(intent,'$.approvedDigest','sha256:" +
        "f".repeat(64) + "')",
        "UPDATE github_publication_writes SET tries=tries+1; UPDATE operations SET tries=tries+1 WHERE target='github' AND event='qa'",
      ]
    ) {
      peer.exec(mutation);
      eq(q.dashboardPublications(1)[0]?.publication, null);
      eq(detachedSnapshot(peer, path), null);
      peer.exec(
        "DELETE FROM github_publication_writes; INSERT INTO github_publication_writes SELECT * FROM backup; UPDATE operations SET tries=(SELECT tries FROM backup) WHERE target='github' AND event='qa'",
      );
      eq(q.dashboardPublications(1)[0]?.publication, 19);
    }
    peer.exec(
      "UPDATE operations SET receipt=json_remove(receipt,'$.draftBinding') WHERE target='github' AND event='qa'",
    );
    eq(q.dashboardPublications(1)[0]?.publication, 19);
    eq(detachedSnapshot(peer, path)?.branchConfirmed, 0);
    peer.prepare(
      "UPDATE operations SET receipt=json_set(receipt,'$.number',20) WHERE id=?",
    ).run(lost.id);
    eq(detachedSnapshot(peer, path), null);
    eq(q.dashboardPublications(1)[0]?.publication, null);
  } finally {
    q.close();
    peer.close();
    other.close();
    Deno.removeSync(path);
  }
});

async function branchCase(
  test: (
    q: Queue,
    doc: Publication,
    run: (policy: BranchPolicy) => Promise<void>,
    db: DatabaseSync,
    path: string,
    restart: () => Queue,
  ) => Promise<void>,
) {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let q = new Queue(path);
  const db = new DatabaseSync(path);
  try {
    seedBranch(db);
    const doc = await approve(op, target);
    const run = (policy: BranchPolicy) =>
      prepareBranches(
        q,
        policy,
        8,
        branchIssue,
        () => doc,
        () => true,
        undefined,
        new AbortController().signal,
      );
    await test(q, doc, run, db, path, () => {
      q.close();
      q = new Queue(path);
      return q;
    });
  } finally {
    db.close();
    q.close();
    Deno.removeSync(path);
  }
}
for (const when of ["before", "after"] as const) {
  Deno.test(
    "専用ブランチの予約前後で承認が撤回されたら送信しない " + when,
    () =>
      branchCase(async (q, doc, run) => {
        let valid = true, writes = 0, interrupted = false;
        const policy: BranchPolicy = {
          guarantee: "atomic-fast-forward",
          approval: () =>
            valid
              ? {
                botId: 8,
                digest: doc.approvedDigest,
                sha,
                baseSha: "c".repeat(40),
              }
              : null,
          publishIfUnchanged() {
            writes++;
            return Promise.resolve();
          },
          lookup: () => Promise.resolve(null),
        };
        const store = q.github.branches, reserve = store.reserve.bind(store);
        store.reserve = (...args) => {
          interrupted = true;
          if (when === "before") valid = false;
          const result = reserve(...args);
          if (when === "after") valid = false;
          return result;
        };
        await run(policy);
        eq(interrupted, true);
        eq(writes, 0);
        eq(store.waiting(), when === "before" ? 0 : 1);
        store.reserve = reserve;
        valid = true;
        await run(policy);
        eq(writes, when === "before" ? 1 : 0);
        eq(store.waiting(), 1);
      }),
  );
}

Deno.test("ブランチ実行先の応答消失・未反映・再承認と再起動をまたぎ同一の実行先だけで確定", () =>
  branchCase(async (_q, doc, run, db, path, restart) => {
    const origin = "https://branch.invalid";
    const posts: BranchIntent[] = [], nonces = new Set<string>();
    let variant = "missing", unexpected = false, otherRequests = 0;
    const review: { retry?: { key: string; fence: string } } = {};
    const approval = () => ({
      botId: 8,
      digest: doc.approvedDigest,
      sha,
      baseSha: "c".repeat(40),
      retry: review.retry,
    });
    const other = githubBranchClient("https://other.invalid", approval, () => {
      otherRequests++;
      throw Error("unexpected");
    });
    const policy = githubBranchClient(origin, approval, async (req) => {
      const nonce = req.headers.get("X-Steward-Nonce");
      if (
        req.redirect !== "error" || req.cache !== "no-store" ||
        req.credentials !== "omit" || req.headers.has("authorization")
      ) unexpected = true;
      if (req.method === "POST") {
        const body = await req.json();
        if (
          nonce || Object.keys(body).join() !== "intent" ||
          body.intent.authority !== origin ||
          req.url !==
            origin + "/v1/github/branches/" +
              body.intent.key.slice("Floorp/branch/".length)
        ) unexpected = true;
        posts.push(body.intent);
        if (posts.length === 1) throw Error("lost");
        return Response.json({
          state: "published",
          intent: body.intent,
          tip: sha,
        });
      }
      const intent = posts.at(-1)!;
      if (
        req.method !== "GET" || !nonce || nonces.has(nonce) || req.body ||
        req.url !==
          origin + "/v1/github/branches/" +
            intent.key.slice("Floorp/branch/".length)
      ) unexpected = true;
      nonces.add(nonce!);
      const proof = { nonce, intent, state: "published", tip: sha };
      switch (variant) {
        case "missing":
          return new Response(null, { status: 404 });
        case "old":
          return Response.json({ ...proof, intent: posts[0] });
        case "stale":
          return Response.json({ ...proof, nonce: "previous" });
        case "changed":
          return Response.json({ ...proof, intent: { ...intent, botId: 9 } });
        case "tip":
          return Response.json({ ...proof, tip: "b".repeat(40) });
        case "extra":
          return Response.json({ ...proof, fence: "conflict" });
        case "duplicate":
          return new Response(
            '{"state":"unknown",' + JSON.stringify(proof).slice(1),
            { headers: { "content-type": "application/json" } },
          );
        case "fence":
          return Response.json({
            nonce,
            intent,
            state: "fenced-absent",
            fence: "proof-1",
          });
        default:
          return Response.json(proof);
      }
    });
    await run(policy);
    eq(posts.length, 1);
    eq(posts[0].key, "Floorp/branch/1/10");
    eq(detachedSnapshot(db, path)?.branchChecks, 1);
    const peer = restart();
    const store = peer.github.branches;
    await run(other);
    eq(otherRequests, 0);
    for (
      const v of ["missing", "stale", "changed", "tip", "extra", "duplicate"]
    ) {
      variant = v;
      await run(policy);
      eq(store.waiting(), 1);
      eq(posts.length, 1);
    }
    variant = "fence";
    await run(policy);
    eq(store.waiting(), 0);
    eq(posts.length, 1);
    review.retry = { key: posts[0].key, fence: "proof-1" };
    await run(other);
    eq(otherRequests, 0);
    await run(policy);
    eq(posts.length, 2);
    eq(store.waiting(), 1);
    eq(posts[1].key.startsWith(posts[0].key + "/"), true);
    variant = "old";
    await run(policy);
    eq(store.waiting(), 1);
    variant = "current";
    await run(policy);
    eq(store.waiting(), 0);
    const pending = peer.outbox.pending("github")[0];
    eq(store.ready(pending, doc, 8, other), false);
    eq(store.ready(pending, doc, 8, policy), true);
    eq(posts.length, 2);
    review.retry = { key: posts[0].key, fence: "changed" };
    eq(store.ready(pending, doc, 8, policy), false);
    delete review.retry;
    eq(store.ready(pending, doc, 8, policy), false);
    eq(nonces.size, 9);
    eq(unexpected, false);
    eq(detachedSnapshot(db, path)?.branchRejections, 1);
  }));

for (const change of ["approval", "stop"] as const) {
  for (const route of ["create", "update"] as const) {
    Deno.test(
      "PR 予約の保存中に承認撤回または停止なら送信しない " + route + "/" +
        change,
      async () => {
        const { remote, next, id } = route === "update"
          ? await revision()
          : { remote: new GitHubFixture(), next: op, id: key };
        remote.atomic = true;
        const original = remote.approved, prior = remote.writes.length;
        const save = remote.publications.save;
        remote.publications.save = (operation, draft) => {
          const saved = save(operation, draft);
          if (change === "approval") remote.approved = null;
          else remote.active = false;
          return saved;
        };
        const attempt = async () => {
          const result = await Promise.resolve(remote.adapter().apply(id, next))
            .catch((e: unknown) => e);
          eq(result instanceof Error && !(result instanceof NotSent), true);
          eq(remote.writes.length, prior);
          eq(remote.replacements, 0);
        };
        await attempt();
        remote.approved = original;
        remote.active = true;
        eq((await remote.adapter().lookup(id, next)).kind, "unknown");
        await attempt();
      },
    );
  }
}

for (
  const scenario of [
    "updated",
    "manual",
    "conflict",
    "nonce",
    "proof",
    "extra",
    "lost",
    "unknown",
  ]
) {
  Deno.test(
    "PR 条件付き更新の実行先と独立した読み戻し " + scenario,
    async () => {
      const { remote, next, id } = await revision();
      remote.atomic = true;
      const old = remote.saved!.body;
      let calls = 0, valid = false, reads = 0;
      const digest = async (text: string) =>
        new Uint8Array(
          await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
        ).toHex();
      remote.updates = githubDraftClient(
        "https://writer.invalid",
        async (req) => {
          calls++;
          const data = await req.json();
          const { nonce, intent, replacement } = data;
          valid = req.method === "POST" &&
            req.url === "https://writer.invalid/v1/github/drafts/19" &&
            req.redirect === "error" && req.credentials === "omit" &&
            !req.headers.has("authorization") &&
            Object.keys(data).sort().join() === "intent,nonce,replacement" &&
            !!nonce &&
            intent.repo === REPO && intent.number === 19 &&
            intent.head === "steward/1" && intent.base === "main" &&
            intent.sha === remote.current && intent.botId === 8 &&
            intent.title === remote.saved!.title && intent.state === "open" &&
            intent.draft === true && intent.merged === false &&
            !Object.hasOwn(intent, "body") &&
            intent.bodyDigest === await digest(old) &&
            intent.replacementDigest === await digest(replacement) &&
            replacement !== old;
          remote.beforeRead = () => {
            reads++;
          };
          if (scenario === "conflict") {
            return Response.json({ nonce, intent, state: "fenced-conflict" });
          }
          if (scenario === "unknown") {
            return Response.json({ nonce, intent, state: "conflict" });
          }
          remote.saved!.body = scenario === "manual" ? "edited" : replacement;
          if (scenario === "lost") {
            throw Error("lost");
          }
          if (scenario === "proof") {
            intent.bodyDigest = intent.replacementDigest;
          }
          return Response.json({
            nonce: scenario === "nonce" ? "old" : nonce,
            intent,
            state: "updated",
            ...(scenario === "extra" ? { more: true } : {}),
          });
        },
      );
      const result = await Promise.resolve(remote.adapter().apply(id, next))
        .catch((e: unknown) => e);
      eq(valid, true);
      eq(calls, 1);
      eq(remote.calls.some((r) => r.method === "PATCH"), false);
      if (scenario === "updated") {
        eq(typeof result, "string");
        eq(reads, 1);
        return;
      }
      eq(result instanceof Error, true);
      eq(result instanceof NotSent, scenario === "conflict");
      if (scenario === "conflict") {
        eq(remote.saved!.body, old);
        return;
      }
      eq(reads, scenario === "manual" ? 1 : 0);
      eq(
        (await remote.adapter().lookup(id, next)).kind,
        scenario === "manual" || scenario === "unknown"
          ? "unknown"
          : "confirmed",
      );
      eq(calls, 1);
    },
  );
}
