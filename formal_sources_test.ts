import {
  binding as workflowBinding,
  interruptedRegistry,
} from "./testing/workflow_fixture.ts";
import { githubWorkflowRuns } from "./github_workflow_runs.ts";
import { formalConfiguration } from "./formal_configuration.ts";
import { watchQueue } from "./queue_monitor.ts";
import {
  formalAuthority,
  formalDecisions,
  mergeAuthority,
} from "./formal_authority.ts";
import { collectMirror } from "./artifact_mirror.ts";
import { collectArtifacts } from "./artifact_import.ts";
import { inspectArchivedArtifacts } from "./artifact_snapshot.ts";
import { snapshotDigest } from "./snapshot.ts";
import { snapshot } from "./controls.ts";
import { githubCaseFiles } from "./github_case_file.ts";
import { githubArtifacts } from "./github_artifacts.ts";
import { githubFormalInputs } from "./github_formal_inputs.ts";
import { receiver } from "./github.ts";
import { DatabaseSync } from "node:sqlite";
import { DiscordFixture, target as destination } from "./testing/services.ts";
import { DiscordDeliveryStore } from "./discord_delivery_store.ts";
import { deliverServices } from "./service_delivery.ts";
import data from "./legacy.synthetic.json" with { type: "json" };
import { reviewFormalPage } from "./formal_monitor.ts";
import { recordBaseline, recordProposal } from "./case_record.ts";
import { opened } from "./demo.ts";
import {
  assessFormalQA,
  formalContext,
  type Review,
  sameFormalReview,
  type Verification,
} from "./formal_qa.ts";
import {
  type Definition,
  type Execution,
  type FormalInputs,
  formalSources,
  syncFormalPlan,
} from "./formal_sources.ts";
import { Queue, REPO } from "./queue.ts";

function eq(actual: unknown, expected: unknown) {
  if (actual !== expected) throw Error(`expected ${expected}, got ${actual}`);
}
const issue = destination.issue, sha = "a".repeat(40), base = "b".repeat(40);
const target = {
  repo: REPO,
  issue,
  pr: 48,
  sha,
  base,
  diffDigest: "sha256:" + "d".repeat(64),
};
const regression = "_qa/fixture.yaml";
const cases = [
  { os: "windows", name: "restore" },
  { os: "linux", name: "restore" },
] as const;
const digest =
  "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
const artifact = { id: 9, digest, version: "fixture-1", build: "11" };

function setup(q = new Queue(), actors?: FormalInputs["actors"]) {
  q.receive(opened(issue));
  const job = q.claim()!;
  eq(
    recordBaseline(q, job, {
      os: "Windows",
      version: "1",
      steps: ["reload"],
      actual: "missing",
      expected: "saved",
      reproduced: true,
      impact: "lost setting",
      before: "failed",
      criteria: ["visible", "retained"],
    }),
    true,
  );
  eq(
    recordProposal(q, job, {
      sha,
      cause: "missing save",
      fix: "persist",
      after: "saved",
      risks: "upgrades",
      regression,
      approaches: [{
        plan: "persist",
        accepted: true,
        reason: "local",
        decidedBy: "operator",
      }],
    }),
    true,
  );
  q.release(job, "saved", { stage: "qa", sha });
  const definition: Definition = {
    ...target,
    enabled: true,
    revision: "policy-1",
    version: artifact.version,
    build: artifact.build,
    qa: { workflow: "synthetic-qa", authority: "qa-operator" },
    checks: [{ name: "build", workflow: "build-tests", authority: "builder" }, {
      name: "test",
      workflow: "unit-tests",
      authority: "independent",
    }],
    cases: cases.map((c) => ({
      ...c,
      source: regression,
      sourceDigest: digest,
    })),
    criteria: [{ criterion: "visible", caseIndex: 0 }, {
      criterion: "retained",
      caseIndex: 1,
    }],
    regression: { reference: regression, caseIndex: 1 },
    excluded: { macos: "feature unavailable" },
  };
  const verify: Verification = {
    id: "verification-1",
    actor: "verifier",
    context: "",
    criteria: [{ caseIndex: 0, outcome: "passed" }, {
      caseIndex: 1,
      outcome: "passed",
    }],
    regression: { caseIndex: 1, outcome: "passed" },
  };
  const review: Review = {
    id: "approval-1",
    actor: "reviewer",
    context: "",
    verdict: "approved",
    unresolvedMajor: 0,
  };
  const qa = { runId: 22, attempt: 2 };
  const ci = {
    build: { runId: 31, attempt: 3 },
    test: { runId: 49, attempt: 1 },
  };
  const reads = { runs: 0, originals: 0, index: 0 };
  const source: FormalInputs = {
    actors,
    caseFile: (ref) =>
      Promise.resolve({ ...ref, bytes: new TextEncoder().encode("abc") }),
    pullState: () =>
      Promise.resolve({ ...target, complete: true, status: "clear" }),
    change: () => Promise.resolve({ ...target, implementers: ["author"] }),
    definition: () => Promise.resolve(definition),
    runs(selector) {
      reads.runs++;
      const run = selector.check === null
        ? qa
        : ci[selector.check as keyof typeof ci];
      const current: Execution = {
        ...selector,
        ...run,
        mode: "enforce",
        status: "passed",
      };
      return Promise.resolve({
        complete: true,
        executions: [
          current,
          { ...current, runId: run.runId - 1, attempt: 32, status: "failed" },
          ...(run.attempt > 1
            ? [{ ...current, attempt: run.attempt - 1 }]
            : []),
        ],
      });
    },
    results: (run) =>
      Promise.resolve({
        ...run,
        artifacts: cases.map((c) => ({
          ...c,
          ...artifact,
          sha,
          runId: run.runId,
          attempt: run.attempt,
          status: "passed",
        })),
      }),
    index(run) {
      reads.index++;
      return Promise.resolve({
        ...run,
        entries: [{ ...artifact, cases: cases.map((c) => ({ ...c })) }],
      });
    },
    original(run) {
      reads.originals++;
      return Promise.resolve({
        ...run,
        ...artifact,
        bytes: new TextEncoder().encode("abc"),
      });
    },
    review: () => Promise.resolve(review),
    verification: () => Promise.resolve(verify),
  };
  const stop = new AbortController();
  const sources = formalSources(q, issue, source, stop.signal);
  const sync = () => syncFormalPlan(q, issue, source, stop.signal);
  const assess = () => assessFormalQA(q, issue, sources);
  async function decide() {
    const [change, qa, checks] = await Promise.all([
      sources.change(issue),
      sources.latestQA(issue),
      sources.requiredChecks(issue),
    ]);
    const context = (await formalContext(q, issue, { change, qa, checks }))!;
    verify.context = review.context = context.digest;
  }
  return {
    q,
    definition,
    source,
    sources,
    verify,
    review,
    qa,
    ci,
    reads,
    stop,
    sync,
    assess,
    decide,
  };
}
type Fixture = ReturnType<typeof setup>;

function removeIfPresent(file: string) {
  try {
    Deno.removeSync(file);
  } catch (e) {
    if (!(e instanceof Deno.errors.NotFound)) throw e;
  }
}

function artifactInputs(
  { q, source, definition }: Fixture,
  directory: string,
  expired: () => boolean,
) {
  return githubArtifacts({
    queue: q,
    directory,
    maxBytes: 3,
    bindings: [{
      ...definition.qa,
      repo: REPO,
      issue,
      pr: target.pr,
      sha,
      revision: definition.revision,
      check: null,
      workflowId: 17,
      repositoryId: 7,
      headRepositoryId: 9,
    }],
    approved: source.index,
    request: (req) => {
      if (
        req.url !==
          "https://api.github.com/repos/" + REPO +
            "/actions/runs/22/artifacts?per_page=100" ||
        req.method !== "GET" || req.redirect !== "error"
      ) throw Error("unexpected transport");
      return Promise.resolve(Response.json({
        total_count: 1,
        artifacts: [{
          id: 9,
          digest,
          size_in_bytes: 3,
          expired: expired(),
          name: "ignore",
          archive_download_url: "https://example.invalid/ignored",
          workflow_run: {
            id: 22,
            head_sha: sha,
            repository_id: 7,
            head_repository_id: 9,
          },
        }],
      }));
    },
  });
}

for (const route of ["stream", "mirror"]) {
  Deno.test(
    route +
      " 正式判定の目録から共有原本を一度だけ取り込み、失効後も過去の判定を再実測",
    async () => {
      Deno.mkdirSync(".test", { recursive: true });
      const root = Deno.makeTempDirSync({ dir: ".test" }),
        path = root + "/queue.sqlite",
        copy = root + "/copy.sqlite",
        directory = root + "/archives";
      Deno.mkdirSync(directory);
      const f = setup(new Queue(path));
      const { q, source, sync, decide, assess, stop, sources } = f;
      let expired = false;
      try {
        Object.assign(source, artifactInputs(f, directory, () => expired));
        eq(await sync(), "scheduled");
        await decide();
        eq(await assess(), "qa");
        eq(q.get(issue)?.reason, "missing evidence");
        const revision = q.revision(issue);
        // Synthetic queue has exactly one writer and no pending transaction.
        Deno.copyFileSync(path, copy);
        let reads = 0;
        const detached = { path: copy, digest: snapshotDigest(copy) };
        const scope = { repository: 7, run: 22, attempt: 2, maxBytes: 3 };
        const stored = route === "mirror"
          ? await collectMirror(
            detached,
            {
              ...scope,
              capacity: { maxStoredBytes: 3, minFreeBytes: 1 },
              timeoutMs: 3000,
            },
            directory,
            "https://qa.example.invalid",
            stop.signal,
            (req) => {
              reads++;
              eq(req.url, "https://qa.example.invalid/artifacts/7/22/2/9.zip");
              return Promise.resolve(
                new Response("abc", {
                  headers: { "content-type": "application/octet-stream" },
                }),
              );
            },
            () => 4n,
          )
          : await collectArtifacts(
            detached,
            scope,
            directory,
            (id) => {
              reads++;
              eq(id, 9);
              return Promise.resolve(new Response("abc").body);
            },
            stop.signal,
          );
        eq(stored?.stored, 1);
        eq(stored?.releaseAllowed, false);
        eq(reads, 1);
        eq(q.revision(issue), revision);
        eq(q.get(issue)?.stage, "qa");
        eq(await assess(), "review");
        const event = Number(
          q.history().filter((r) => r.event === "result").at(-1)!.id,
        );
        expired = true;
        eq(await sameFormalReview(q, issue, sources), false);
        Deno.copyFileSync(path, copy);
        const result = inspectArchivedArtifacts(
          { path: copy, digest: snapshotDigest(copy) },
          issue,
          event,
          directory,
        );
        eq(result?.measuredCases, 2);
        eq(result?.originFiles, 1);
        eq(result?.files, 1);
        eq(result?.releaseAllowed, false);
        for (
          const sql of [
            "UPDATE github_artifact_origins SET workflow=99",
            "DELETE FROM github_artifact_origins",
            "DROP TABLE github_artifact_origins",
          ]
        ) {
          Deno.copyFileSync(path, copy);
          const db = new DatabaseSync(copy);
          try {
            db.exec(sql);
          } finally {
            db.close();
          }
          eq(
            inspectArchivedArtifacts(
              { path: copy, digest: snapshotDigest(copy) },
              issue,
              event,
              directory,
            ),
            null,
          );
        }
      } finally {
        q.close();
        removeIfPresent(path);
        removeIfPresent(copy);
        removeIfPresent(directory + "/9.zip");
        removeIfPresent(directory + "/.steward-import.lock");
        Deno.removeSync(directory);
        Deno.removeSync(root);
      }
    },
  );
}

Deno.test("GitHub の目録と隔離原本を正式判定に接続し、同サイズの差し替えや実測後の失効を保留", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const directory = Deno.makeTempDirSync({ dir: ".test" });
  const path = directory + "/9.zip";
  const f = setup();
  const { q, source, sync, decide, assess, sources } = f;
  let reads = 0, expired = false, expireAfterRead = false, staged = false;
  try {
    const adapter = artifactInputs(f, directory, () => expired);
    source.index = adapter.index;
    source.original = async (...args) => {
      reads++;
      const result = await adapter.original(...args);
      if (result) lastByte = result.bytes.at(-1);
      if (expireAfterRead) expired = true;
      return result;
    };
    let lastByte: number | undefined;
    eq(await sync(), "scheduled");
    await decide();
    eq(await assess(), "qa");
    eq(q.get(issue)?.reason, "missing evidence");
    const revision = q.revision(issue);
    Deno.writeTextFileSync(path, "abd");
    staged = true;
    eq(await assess(), "ignored");
    eq(lastByte, 100);
    eq(q.revision(issue), revision);
    eq(q.get(issue)?.stage, "qa");
    Deno.writeTextFileSync(path, "abc");
    expireAfterRead = true;
    eq(await assess(), "ignored");
    eq(lastByte, 99);
    eq(expired, true);
    eq(q.get(issue)?.stage, "qa");
    eq(reads, 3);
    expired = expireAfterRead = false;
    eq(await assess(), "review");
    eq(reads, 4);
    const result = JSON.parse(
      String(q.history().filter((r) => r.event === "result").at(-1)?.detail),
    );
    eq(result.evidence.artifacts.length, 2);
    eq(result.evidence.artifacts[1].actualDigest, digest);
    expired = true;
    eq(await sameFormalReview(q, issue, sources), false);
    eq(JSON.stringify(q.history()).includes("example.invalid"), false);
  } finally {
    q.close();
    if (staged) Deno.removeSync(path);
    Deno.removeSync(directory);
  }
});

Deno.test("GitHub の正式 QA と必須 CI を全件照合し、再実行の片側遅延や旧承認ではレビューに進めない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const directory = Deno.makeTempDirSync({ dir: ".test" });
  const file = directory + "/9.zip";
  const { q, source, definition, ci, sync, decide, assess, sources, reads } =
    setup();
  try {
    const bindings = [definition.qa, ...definition.checks].map((origin, i) => ({
      ...origin,
      repo: REPO,
      issue,
      pr: target.pr,
      sha,
      revision: definition.revision,
      check: i ? definition.checks[i - 1].name : null,
      repositoryId: 7,
      workflowId: 101 + i,
      headRepositoryId: 9,
    }));
    const pins = [[22, 2], [31, 3], [49, 1]];
    const seen = new Set<number>();
    const authority = { ...source, pullState: source.pullState! };
    let rejected = 0;
    for (
      const changed of [
        { ...bindings[0], workflowId: 104 },
        { workflowId: 101 },
        { repositoryId: 8 },
        {
          headRepositoryId: 10,
        },
      ]
    ) {
      try {
        githubFormalInputs({
          queue: q,
          directory,
          maxBytes: 3,
          authority,
          bindings: [bindings[0], { ...bindings[1], ...changed }],
          request: () => {
            throw Error("unexpected request");
          },
        });
      } catch (e) {
        if (
          e instanceof Error && e.message === "Ambiguous QA workflow bindings"
        ) rejected++;
      }
    }
    eq(rejected, 4);
    Deno.writeTextFileSync(file, "abc");
    let expired = false;
    const root = "https://api.github.com/repos/" + REPO;
    Object.assign(
      source,
      githubFormalInputs({
        queue: q,
        directory,
        maxBytes: 3,
        authority,
        bindings,
        request: (req) => {
          if (req.url === root + "/contents/" + regression + "?ref=" + sha) {
            return Promise.resolve(
              Response.json({
                type: "file",
                name: "fixture.yaml",
                path: regression,
                encoding: "base64",
                content: "YWJj",
                size: 3,
              }),
            );
          }
          if (req.url === root + "/actions/runs/22/artifacts?per_page=100") {
            return Promise.resolve(Response.json({
              total_count: 1,
              artifacts: [{
                id: 9,
                digest,
                size_in_bytes: 3,
                expired,
                workflow_run: {
                  id: 22,
                  head_sha: sha,
                  repository_id: 7,
                  head_repository_id: 9,
                  workflow_id: 101,
                  run_attempt: 2,
                },
              }],
            }));
          }
          const i = bindings.findIndex((b) =>
            req.url ===
              "https://api.github.com/repos/" + REPO + "/actions/workflows/" +
                b.workflowId + "/runs?head_sha=" + sha +
                "&event=pull_request&per_page=100"
          );
          if (
            i < 0 || req.method !== "GET" || req.redirect !== "error" ||
            req.cache !== "no-store"
          ) throw Error("unexpected request");
          seen.add(i);
          const [id, attempt] = pins[i];
          const common = {
            workflow_id: 101 + i,
            event: "pull_request",
            head_sha: sha,
            status: "completed",
            repository: { id: 7, full_name: REPO },
            head_repository: { id: 9 },
            pull_requests: [{
              number: target.pr,
              head: { sha, repo: { id: 9 } },
              base: { repo: { id: 7 } },
            }],
          };
          return Promise.resolve(Response.json({
            total_count: 2,
            workflow_runs: [
              { ...common, id: id - 1, run_attempt: 32, conclusion: "failure" },
              { ...common, id, run_attempt: attempt, conclusion: "success" },
            ],
          }));
        },
      }),
    );
    eq(await sync(), "scheduled");
    eq(seen.size, 3);
    await decide();
    pins[1][1]++;
    eq(await sync(), "unavailable");
    eq(await assess(), "qa");
    ci.build.attempt++;
    eq(await sync(), "scheduled");
    eq(await assess(), "qa");
    await decide();
    eq(await assess(), "review");
    eq(reads.originals, 0);
    eq(await sameFormalReview(q, issue, sources), true);
    expired = true;
    eq(await sameFormalReview(q, issue, sources), false);
    expired = false;
    eq(await sameFormalReview(q, issue, sources), true);
    pins[0][1]++;
    eq(await sameFormalReview(q, issue, sources), false);
  } finally {
    q.close();
    removeIfPresent(file);
    Deno.removeSync(directory);
  }
});

Deno.test("QA 原本の再確認中やマージ確定直前に別経路で観測した新試行を上書きしない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  for (
    const point of [
      "result",
      "merge",
      "new-ci",
      "lost-page",
      "lost-origin",
      "conflicting-run",
      "failed-result",
      "failed-merge",
    ]
  ) {
    const path = Deno.makeTempFileSync({ dir: ".test" });
    const { q, source, sync, decide, assess } = setup(new Queue(path));
    const peer = new Queue(path);
    try {
      const key = { pr: target.pr, sha, repositoryId: 7, workflowId: 101 };
      const observe = (attempt: number) =>
        peer.observeWorkflowAttempts(
          key,
          point === "new-ci"
            ? new Map(attempt === 2 ? [[31, 3]] : [[31, 3], [32, 1]])
            : new Map([[22, point === "lost-page" ? 2 : attempt]]),
          point === "lost-page" && attempt === 3 ? 101 : undefined,
        );
      eq(observe(2), true);
      if (point === "lost-origin") {
        eq(
          q.bindArtifactOrigins({ ...key, headRepositoryId: 9 }, {
            runId: 22,
            attempt: 2,
          }, new Map([[9, { digest, size: 3 }]])),
          true,
        );
      }
      eq(await sync(), "scheduled");
      await decide();
      const failure = () =>
        peer.observeWorkflowAttempts(key, new Map([[22, 2]]), 1, new Set([22]));
      if (
        point !== "merge" && point !== "failed-merge" && point !== "lost-origin"
      ) {
        const index = source.index;
        let calls = 0;
        source.index = (...args) => {
          if (++calls === 2) {
            if (point === "conflicting-run") {
              peer.observeWorkflowAttempts(
                { ...key, workflowId: 102 },
                new Map([[22, 2]]),
              );
            } else if (point === "failed-result") failure();
            else observe(3);
          }
          return index(...args);
        };
        eq(await assess(), "ignored");
        eq(calls, 2);
        eq(q.get(issue)?.stage, "qa");
      } else {
        eq(await assess(), "review");
        const confirmation = {
          revision: q.revision(issue),
          modeRevision: q.modeRevision(),
          pr: target.pr,
          run: "22/2",
          commit: "c".repeat(40),
          parents: [base, sha] as [string, string],
          mergedAt: "2026-12-10T00:00:00Z",
          authority: "human",
        };
        if (point === "lost-origin") {
          eq(q.reviewProof(issue)?.originsChanged, false);
          const db = new DatabaseSync(path);
          try {
            db.exec("DELETE FROM github_artifact_origins");
          } finally {
            db.close();
          }
          eq(q.reviewProof(issue)?.originsChanged, true);
          eq(
            await sameFormalReview(
              q,
              issue,
              formalSources(q, issue, source, new AbortController().signal),
            ),
            false,
          );
          eq(q.finish(issue, sha), false);
        } else if (point === "failed-merge") failure();
        else observe(3);
        eq(q.finish(issue, sha, "en", confirmation), false);
        eq(q.get(issue)?.stage, "review");
        if (point === "lost-origin") {
          eq(
            q.invalidateFormalReview(
              issue,
              "22/2",
              q.revision(issue),
              q.modeRevision(),
              "formal evidence unavailable",
            ),
            true,
          );
          eq(await assess(), "ignored");
          const bind = (workflowId: number) =>
            q.bindArtifactOrigins({ ...key, headRepositoryId: 9, workflowId }, {
              runId: 22,
              attempt: 2,
            }, new Map([[9, { digest, size: 3 }]]));
          eq(bind(102), true);
          eq(await assess(), "ignored");
          const db = new DatabaseSync(path);
          try {
            db.exec("DELETE FROM github_artifact_origins");
          } finally {
            db.close();
          }
          eq(bind(101), true);
          eq(await assess(), "review");
        }
      }
    } finally {
      peer.close();
      q.close();
      Deno.removeSync(path);
    }
  }
});

Deno.test("運用定義で QA と複数の必須 CI を個別に固定し、共有原本を一度実測して復旧後に再照合", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let q = new Queue(path);
  try {
    const { sync, assess, reads, decide, sources, source, stop, definition } =
      setup(q);
    eq(await sources.archive(9), null);
    eq(await sync(), "scheduled");
    eq(reads.runs, 3);
    eq(reads.index, 0);
    eq(await sync(), "current");
    const plan = q.plan(issue, "22/2");
    eq(plan.checkRuns.build.attempt, 3);
    eq(plan.checkRuns.test.runId, 49);
    eq(plan.definitionDigest.startsWith("sha256:"), true);
    await decide();
    eq(await sources.archive(74), null);
    eq(reads.originals, 0);
    eq(await assess(), "review");
    eq(reads.originals, 1);
    eq(reads.index, 3);
    const result = JSON.parse(
      String(q.history().find((r) => r.event === "result")?.detail),
    );
    eq(result.evidence.artifacts.length, 2);
    eq(result.evidence.artifacts[0].actualDigest, digest);
    eq(JSON.stringify(result).includes("bytes"), false);
    q.close();
    q = new Queue(path);
    const next = formalSources(q, issue, source, stop.signal);
    eq(await sameFormalReview(q, issue, next), true);
    eq(reads.originals, 1);
    definition.cases[0].source = "_qa/replaced.yaml";
    eq(await sameFormalReview(q, issue, next), false);
  } finally {
    q.close();
    Deno.removeSync(path);
  }
});

Deno.test("履歴の不完全・未承認定義・対応の曖昧さ・実行元違いでは予定を確定しない", async () => {
  const changes: ((f: Fixture) => void)[] = [
    ({ source }) => source.definition = () => Promise.resolve(null),
    ({ definition }) => definition.base = "c".repeat(40),
    ({ definition }) => definition.issue++,
    ({ definition }) => definition.repo = "other",
    ({ definition }) => definition.pr++,
    ({ definition }) => definition.criteria[0].criterion = "other",
    ({ definition }) => definition.criteria[0].caseIndex = 5,
    ({ definition }) => definition.regression.reference = "other",
    ({ definition }) => definition.regression.caseIndex = -1,
    ({ definition }) => definition.cases[0].source = "",
    ({ definition }) => definition.cases.push(definition.cases[0]),
    ({ definition }) => delete definition.excluded.macos,
    ({ definition }) => definition.excluded.windows = "ambiguous",
    ({ definition }) => definition.checks.splice(0),
    ({ definition }) => definition.checks[0].authority = "",
    ({ definition }) => definition.checks[1].name = "build",
    ...([
      (h) => h.complete = false,
      (h) => h.executions.splice(0),
      (h) => h.executions[0].attempt = 0,
      (h) => h.executions.push({ ...h.executions[0], status: "failed" }),
      (h) => h.executions[0].authority = "other",
      (h) => h.executions[0].workflow = "other",
      (h) => h.executions[0].revision = "other",
      (h) => h.executions[0].sha = "f".repeat(40),
      (h) => h.executions[0].mode = "shadow",
    ] as ((h: Awaited<ReturnType<FormalInputs["runs"]>>) => void)[]).map(
      (edit) => ({ source }: Fixture) => {
        const runs = source.runs;
        source.runs = async (...args) => {
          const h = await runs(...args);
          if (args[0].check === "build") edit(h);
          return h;
        };
      },
    ),
  ];
  for (const edit of changes) {
    const f = setup();
    try {
      edit(f);
      eq(await f.sync(), "unavailable");
      eq(f.q.get(issue)?.expected, null);
      eq(await f.assess(), "ignored");
      eq(f.reads.originals, 0);
    } finally {
      f.q.close();
    }
  }
});

Deno.test("QAの履歴だけが古い・不明な間も同じ定義の最新CIは取り込み、結果の認定はしない", async () => {
  for (const unknown of [false, true]) {
    const { q, qa, ci, source, sync, assess, decide } = setup();
    try {
      eq(await sync(), "scheduled");
      await decide();
      eq(await assess(), "review");
      const original = source.runs;
      if (unknown) {
        source.runs = (...args) =>
          args[0].check === null
            ? Promise.reject(Error("missing history"))
            : original(...args);
      } else qa.attempt--;
      ci.test.runId++;
      eq(await sync(), "unavailable");
      eq(q.get(issue)?.stage, "qa");
      eq(q.get(issue)?.expected, "22/2");
      eq(q.plan(issue, "22/2").checkRuns.test.runId, 50);
      eq(q.reviewProof(issue), undefined);
      eq(await assess(), "qa");
      source.runs = original;
      qa.attempt = 2;
      eq(await sync(), "current");
      await decide();
      eq(await assess(), "review");
    } finally {
      q.close();
    }
  }
});

Deno.test("同一試行の取消・失敗や運用定義の変更で旧レビューと未送信の案内を撤回", async () => {
  for (const problem of ["policy", "ci", "qa"]) {
    const { q, source, sync, assess, definition, decide } = setup();
    try {
      eq(await sync(), "scheduled");
      await decide();
      eq(await assess(), "review");
      const notice = () =>
        q.outbox.pending().filter((op) =>
          op.event === "result" && op.target === "discord"
        );
      eq(notice().length, 1);
      const runs = source.runs;
      if (problem === "policy") definition.revision = "policy-2";
      else {source.runs = async (...args) => {
          const result = await runs(...args);
          if (args[0].check === (problem === "ci" ? "test" : null)) {
            result.executions[0].status = problem === "ci"
              ? "failed"
              : "pending";
          }
          return result;
        };}
      await sync();
      eq(q.reviewProof(issue), undefined);
      eq(q.get(issue)?.stage, "qa");
      eq(notice().length, 0);
      eq((await assess()) === "review", false);
    } finally {
      q.close();
    }
  }
});

Deno.test("取得元が中断を無視しても期限で保留し、回復後は新しい読取で再判定する", async () => {
  const { q, sync, source, decide, assess, sources } = setup();
  try {
    source.timeoutMs = 50;
    const change = source.change;
    let aborted = 0;
    source.change = (_issue, signal) => {
      signal.addEventListener("abort", () => aborted++, { once: true });
      return new Promise(() => {});
    };
    eq(await sync(), "unavailable");
    eq(q.get(issue)?.expected, null);
    source.change = change;
    eq(await sync(), "scheduled");
    await decide();
    const original = source.original;
    source.original = (_run, _id, signal) => {
      signal.addEventListener("abort", () => aborted++, { once: true });
      return new Promise(() => {});
    };
    eq(await assess(), "qa");
    source.original = original;
    eq(await assess(), "review");
    const review = source.review;
    source.review = (_issue, signal) => {
      signal.addEventListener("abort", () => aborted++, { once: true });
      return new Promise(() => {});
    };
    eq(await sameFormalReview(q, issue, sources), false);
    source.review = review;
    eq(await sameFormalReview(q, issue, sources), true);
    eq(aborted, 3);
  } finally {
    q.close();
  }
});

Deno.test("取得中断の後に返った原本や最終レビューは判定・履歴・通知に反映しない", async () => {
  for (const when of ["original", "confirmation"]) {
    const { q, source, sync, decide, assess, stop } = setup();
    try {
      eq(await sync(), "scheduled");
      await decide();
      if (when === "original") {
        source.original = (_run, _id, signal) => {
          stop.abort();
          eq(signal.aborted, true);
          return new Promise(() => {});
        };
      } else {
        const review = source.review;
        let calls = 0;
        source.review = (...args) => {
          if (++calls === 2) stop.abort();
          return review(...args);
        };
      }
      const before = q.revision(issue), pending = q.outbox.pending().length;
      eq(await assess(), "ignored");
      eq(q.revision(issue), before);
      eq(q.outbox.pending().length, pending);
      eq(q.get(issue)?.stage, "qa");
    } finally {
      q.close();
    }
  }
});

Deno.test("マージ前の正式レビュー再照合で取得障害や停止と再開が入っても同じ承認として扱わない", async () => {
  for (const failure of ["error", "mode", "abort"]) {
    const { q, source, sources, sync, decide, assess, stop } = setup();
    try {
      eq(await sync(), "scheduled");
      await decide();
      eq(await assess(), "review");
      const review = source.review;
      source.review = (...args) => {
        if (failure === "error") return Promise.reject(Error("synthetic"));
        if (failure === "abort") stop.abort();
        if (failure === "mode") {
          q.requestMode("emergency");
          q.requestMode("running");
        }
        return review(...args);
      };
      eq(await sameFormalReview(q, issue, sources), false);
    } finally {
      q.close();
    }
  }
});

Deno.test("必須CIの一方が古くても、他方の新しい試行を失わず旧レビューを撤回する", async () => {
  const { q, sync, decide, assess, ci } = setup();
  try {
    eq(await sync(), "scheduled");
    await decide();
    eq(await assess(), "review");
    ci.build.attempt++;
    ci.test.runId--;
    eq(await sync(), "unavailable");
    eq(q.get(issue)?.stage, "qa");
    eq(q.plan(issue, "22/2").checkRuns.build.attempt, 4);
    eq(q.plan(issue, "22/2").checkRuns.test.runId, 49);
    ci.build.attempt--;
    ci.test.runId++;
    eq(await sync(), "unavailable");
    eq(await assess(), "qa");
    ci.build.attempt++;
    eq(await sync(), "current");
    await decide();
    eq(await assess(), "review");
  } finally {
    q.close();
  }
});

Deno.test("必須CIの一部欠落が初回・連続でも、復旧後に古い QA と異なる定義で上書きしない", async () => {
  for (const bootstrap of [true, false]) {
    Deno.mkdirSync(".test", { recursive: true });
    const path = Deno.makeTempFileSync({ dir: ".test" });
    let q = new Queue(path);
    try {
      const { sync, qa, ci, source, definition, stop } = setup(q);
      if (!bootstrap) eq(await sync(), "scheduled");
      const runs = source.runs;
      source.runs = (...args) =>
        args[0].check === "test"
          ? Promise.reject(Error("no history"))
          : runs(...args);
      for (const attempt of [3, 4]) {
        qa.attempt = attempt;
        ci.build.attempt++;
        eq(await sync(), "unavailable");
        eq(q.get(issue)?.expected, null);
        eq(q.plan(issue, "22/" + attempt), undefined);
      }
      q.close();
      q = new Queue(path);
      source.runs = runs;
      const resume = () => syncFormalPlan(q, issue, source, stop.signal);
      qa.attempt = 3;
      eq(await resume(), "ignored");
      qa.attempt = 4;
      ci.build.attempt--;
      eq(await resume(), "ignored");
      ci.build.attempt++;
      definition.revision = "other";
      eq(await resume(), "ignored");
      eq(q.get(issue)?.expected, null);
      definition.revision = "policy-1";
      eq(await resume(), "scheduled");
      eq(q.get(issue)?.expected, "22/4");
    } finally {
      q.close();
      Deno.removeSync(path);
    }
  }
});

Deno.test("結果読取は予定を動かさず、再実行の最新試行だけを独立した同期で採用", async () => {
  const { q, source, sync, assess, decide, ci, qa } = setup();
  try {
    eq(await sync(), "scheduled");
    await decide();
    ci.build.attempt++;
    eq(await assess(), "qa");
    eq(q.plan(issue, "22/2").checkRuns.build.attempt, 3);
    eq(await sync(), "scheduled");
    eq(q.plan(issue, "22/2").checkRuns.build.attempt, 4);
    eq(await assess(), "qa");
    await decide();
    eq(await assess(), "review");
    qa.attempt++;
    eq(await sync(), "scheduled");
    eq(q.get(issue)?.expected, "22/3");
    eq(q.get(issue)?.stage, "qa");
    const runs = source.runs;
    source.runs = async (...args) => {
      const h = await runs(...args);
      if (args[0].check === "test") h.executions[0].status = "failed";
      return h;
    };
    eq(await assess(), "queued");
  } finally {
    q.close();
  }
});

Deno.test("新しいQAが確定して必須CIを取得できない間も旧レビューを取り消し、未完成の予定は使わせない", async () => {
  for (const rerun of ["qa", "build"]) {
    const { q, source, sync, assess, decide, qa, ci } = setup();
    try {
      eq(await sync(), "scheduled");
      await decide();
      eq(await assess(), "review");
      if (rerun === "qa") qa.attempt++;
      else ci.build.attempt++;
      const runs = source.runs;
      source.runs = (...args) =>
        args[0].check === "test"
          ? Promise.reject(Error("missing history"))
          : runs(...args);
      eq(await sync(), "unavailable");
      eq(q.get(issue)?.stage, "qa");
      eq(q.reviewProof(issue), undefined);
      eq(q.get(issue)?.expected, rerun === "qa" ? null : "22/2");
      eq(q.plan(issue, "22/3"), undefined);
      eq((await assess()) === "review", false);
      source.runs = runs;
      eq(await sync(), rerun === "qa" ? "scheduled" : "current");
      eq(await assess(), "qa");
      await decide();
      eq(await assess(), "review");
    } finally {
      q.close();
    }
  }
});

Deno.test("原本確認中に必須CIやQAの再実行、版変更が入ると確定しない", async () => {
  for (
    const advance of [
      (f: Fixture) => f.qa.attempt++,
      (f: Fixture) => f.ci.test.runId++,
      (f: Fixture) => f.definition.revision = "policy-2",
    ]
  ) {
    const f = setup();
    try {
      eq(await f.sync(), "scheduled");
      await f.decide();
      const download = f.source.original;
      f.source.original = async (...args) => {
        const original = await download(...args);
        advance(f);
        return original;
      };
      eq(await f.assess(), "ignored");
      eq(f.q.get(issue)?.stage, "qa");
    } finally {
      f.q.close();
    }
  }
});

type Result = NonNullable<Awaited<ReturnType<FormalInputs["results"]>>>;
type Index = NonNullable<Awaited<ReturnType<FormalInputs["index"]>>>;
type Original = NonNullable<Awaited<ReturnType<FormalInputs["original"]>>>;

Deno.test("QA報告と独立した目録で対象、版、ケースの所属を照合し、不一致なら原本を取得しない", async () => {
  const invalidReports: ((r: Result) => void)[] = [
    (r) => r.issue++,
    (r) => r.artifacts[0].attempt--,
    (r) => r.artifacts[0].sha = base,
    (r) => r.artifacts[0].id++,
    (r) => r.artifacts[0].build = "wrong",
    (r) => r.artifacts[0].version = "wrong",
    (r) => r.artifacts[0].digest = "sha256:" + "0".repeat(64),
    (r) => r.artifacts.push(r.artifacts[0]),
  ];
  const invalidIndexes: ((i: Index) => void)[] = [
    (i) => i.authority = "other",
    (i) => i.attempt--,
    (i) => i.entries[0].id++,
    (i) => i.entries[0].version = "wrong",
    (i) => i.entries[0].cases.pop(),
    (i) => i.entries.push(i.entries[0]),
    (i) => i.entries.push({ ...i.entries[0], id: 103 }),
    (i) => i.entries[0].cases[0].os = "macos",
  ];
  for (
    const change of [
      ...invalidReports.map((edit) => (s: FormalInputs) => {
        const load = s.results;
        s.results = async (...args) => {
          const r = (await load(...args))!;
          edit(r);
          return r;
        };
      }),
      ...invalidIndexes.map((edit) => (s: FormalInputs) => {
        const load = s.index;
        s.index = async (...args) => {
          const r = (await load(...args))!;
          edit(r);
          return r;
        };
      }),
    ]
  ) {
    const f = setup();
    try {
      eq(await f.sync(), "scheduled");
      await f.decide();
      change(f.source);
      eq(await f.assess(), "qa");
      eq(f.reads.originals, 0);
    } finally {
      f.q.close();
    }
  }
});

Deno.test("目録に一致しても原本が別経路・別試行・異なるバイト・取得不能なら合格しない", async () => {
  const edits: ((original: Original) => void)[] = [
    (x) => x.id++,
    (x) => x.attempt++,
    (x) => x.workflow = "wrong",
    (x) => x.authority = "other",
    (x) => x.repo = "other",
    (x) => x.build = "other",
    (x) => x.version = "different",
    (x) => x.bytes = new Uint8Array(),
    (x) => x.bytes = new Uint8Array([1]),
    (x) => x.digest = "sha256:" + "b".repeat(64),
    () => {
      throw Error("synthetic private failure");
    },
  ];
  for (const edit of edits) {
    const f = setup();
    try {
      eq(await f.sync(), "scheduled");
      await f.decide();
      const download = f.source.original;
      f.source.original = async (...args) => {
        const r = (await download(...args))!;
        edit(r);
        return r;
      };
      eq(await f.assess(), "qa");
      eq(f.reads.originals, 1);
      eq(
        JSON.stringify(f.q.history()).includes("synthetic private failure"),
        false,
      );
    } finally {
      f.q.close();
    }
  }
});

Deno.test("正式なケース対応を入れ替えた判定、欠損、旧成功と新たな保留が併存しても通さない", async () => {
  const changes: ((f: Fixture) => void)[] = [
    (f) => f.verify.regression.caseIndex = 0,
    (f) => f.verify.criteria[0].caseIndex = 1,
    (f) => f.source.index = () => Promise.resolve(null),
    (f) => f.source.results = () => Promise.resolve(null),
    (f) => f.source.original = () => Promise.resolve(null),
    (f) => f.definition.cases[0].source = "different",
    (f) => f.definition.checks[0].authority = "changed",
    (f) => f.definition.regression.caseIndex = 0,
    (f) => {
      const runs = f.source.runs;
      f.source.runs = async (...args) => {
        const history = await runs(...args);
        if (args[0].check === null) history.executions[0].status = "pending";
        return history;
      };
    },
  ];
  for (const change of changes) {
    const f = setup();
    try {
      eq(await f.sync(), "scheduled");
      await f.decide();
      change(f);
      eq(await f.assess(), "qa");
      eq(f.q.get(issue)?.stage, "qa");
    } finally {
      f.q.close();
    }
  }
});

Deno.test("予定の取得途中に中断・運転状態・対象が変化したら、予定登録と原本取得を見送る", async () => {
  for (
    const interrupt of [
      (f: Fixture) => f.stop.abort(),
      (f: Fixture) => {
        f.q.requestMode("emergency");
        f.q.requestMode("running");
      },
      (f: Fixture) => f.q.changeHead(issue, sha, "f".repeat(40)),
    ]
  ) {
    const f = setup();
    try {
      const runs = f.source.runs;
      f.source.runs = (...args) => {
        if (args[0].check === "test") interrupt(f);
        return runs(...args);
      };
      eq((await f.sync()) === "scheduled", false);
      eq(f.q.get(issue)?.expected, null);
      eq(f.reads.originals, 0);
    } finally {
      f.q.close();
    }
  }
});

Deno.test("新しい巡回の取得障害後に旧巡回の最終承認が戻っても通知せず、新規照合でのみ復帰", async () => {
  const f = setup(), { q, source, stop } = f;
  const run = (inputs = source) =>
    reviewFormalPage(q, { limit: 1, inputs, timeoutMs: 3000 }, stop.signal);
  const release = Promise.withResolvers<void>(),
    ready = Promise.withResolvers<void>();
  try {
    acknowledge(q);
    eq(await f.sync(), "scheduled");
    await f.decide();
    let reads = 0;
    const old = run({
      ...source,
      async review(...args) {
        const approved = await source.review(...args);
        if (++reads === 2) {
          ready.resolve();
          await release.promise;
        }
        return approved;
      },
    });
    await Promise.race([
      ready.promise,
      old.then(() => {
        throw Error("No final review");
      }),
    ]);
    const revision = q.revision(issue), pending = q.outbox.pending().length;
    const newer = await run({
      ...source,
      change: () => Promise.reject(Error("unavailable")),
    });
    release.resolve();
    const late = await old;
    eq(newer.unavailable, 1);
    eq(q.get(issue)?.stage, "qa");
    eq(q.revision(issue), revision);
    eq(q.outbox.pending().length, pending);
    eq(late.stale, 1);
    eq((await run()).review, 1);
  } finally {
    release.resolve();
    q.close();
  }
});

Deno.test("正式巡回は受領した PR に固定。判定撤回と欠測時に通知を撤回し同じ判定の復帰で二重通知しない", async () => {
  const f = setup(), { q, source, stop } = f;
  const run = (timeoutMs = 500) =>
    reviewFormalPage(q, { limit: 1, inputs: source, timeoutMs }, stop.signal);
  const notices = () =>
    q.outbox.pending().filter((o) =>
      o.event === "result" && o.target === "discord" &&
      JSON.parse(o.payload).job.stage === "review"
    ).length;
  try {
    eq((await run()).unavailable, 1);
    eq(f.reads.runs, 0);
    const deliver = () => acknowledge(q);
    deliver();
    const change = source.change;
    source.change = async (id, signal) => ({
      ...await change(id, signal),
      pr: target.pr + 1,
    });
    eq((await run()).unavailable, 1);
    eq(q.get(issue)?.expected, null);
    source.change = change;
    eq(await f.sync(), "scheduled");
    await f.decide();
    eq((await run()).review, 1);
    eq(notices(), 1);
    deliver();
    eq((await run()).unchanged, 1);
    const review = source.review;
    source.review = () => new Promise(() => {});
    eq((await run(30)).invalidated, 1);
    eq(q.get(issue)?.stage, "qa");
    source.review = review;
    eq((await run()).review, 1);
    eq(notices(), 0);
    f.review.unresolvedMajor = 1;
    eq((await run()).invalidated, 1);
    eq(q.get(issue)?.stage, "qa");
    f.review.unresolvedMajor = 0;
    f.review.id = "new-approval";
    eq((await run()).review, 1);
    eq(notices(), 1);
    f.ci.build.attempt++;
    eq((await run()).invalidated, 1);
    eq(notices(), 0);
    stop.abort();
    eq((await run()).stopped, true);
  } finally {
    q.close();
  }
});

Deno.test("以前の合格だけでは専用 PR の受領欠落を補えず、レビュー依頼を撤回する", async () => {
  const f = setup();
  try {
    eq(await f.sync(), "scheduled");
    await f.decide();
    eq(await f.assess(), "review");
    const notices = () =>
      f.q.outbox.pending().filter((o) =>
        o.event === "result" && o.target === "discord"
      ).length;
    eq(notices(), 1);
    const options = { inputs: f.source, timeoutMs: 500, limit: 1 };
    const result = await reviewFormalPage(f.q, options, f.stop.signal);
    eq(result.invalidated, 1);
    eq(f.q.get(issue)?.stage, "qa");
    eq(notices(), 0);
    eq(result.next, issue);
    const end = await reviewFormalPage(
      f.q,
      { ...options, after: result.next! },
      f.stop.signal,
    );
    eq(end.next, null);
    eq((await reviewFormalPage(f.q, options, f.stop.signal)).unavailable, 1);
    eq(notices(), 0);
  } finally {
    f.q.close();
  }
});
function acknowledge(q: Queue, pinned = false) {
  q.outbox.drain({
    lookup: () => ({ kind: "unknown" }),
    apply: (key, op) => {
      if (op.target !== "github" || op.event !== "qa") return "ack";
      const receipt = {
        repo: REPO,
        issue,
        id: op.id,
        number: target.pr,
        sha,
        head: "steward/" + issue,
        digest: "b".repeat(64),
      };
      if (!pinned) return JSON.stringify(receipt);
      const draft = { ...receipt, base: "main" };
      eq(
        q.github.publications.save(op, {
          ...draft,
          key,
          botId: 23,
          title: "Floorp Steward · Proposed fix for #" + issue,
          approvedDigest: "sha256:" + "c".repeat(64),
        }),
        true,
      );
      return JSON.stringify(draft);
    },
  });
}

for (const during of ["assessment", "review"]) {
  Deno.test("正式QA判定と終了時に保存済みPRを再照合 " + during, async () => {
    Deno.mkdirSync(".test", { recursive: true });
    const file = Deno.makeTempFileSync({ dir: ".test" });
    const f = setup(new Queue(file)), { q, source, stop } = f;
    const peer = new DatabaseSync(file);
    const run = () =>
      reviewFormalPage(
        q,
        { limit: 1, inputs: source, timeoutMs: 1000 },
        stop.signal,
      );
    const change = () =>
      peer.exec(
        "UPDATE operations SET receipt=json_set(receipt,'$.number',49) WHERE target='github' AND event='qa'",
      );
    try {
      acknowledge(q, true);
      eq(q.dashboardPublications(issue)[0]?.publication, target.pr);
      eq(await f.sync(), "scheduled");
      await f.decide();
      if (during === "assessment") {
        const result = q.result.bind(q);
        q.result = (...args) => {
          change();
          return result(...args);
        };
        eq((await run()).review, 0);
      } else {
        eq((await run()).review, 1);
        const proof = q.reviewProof(issue)!;
        const links = () =>
          snapshot(q, { id: "google/fixture", grants: ["view"] }).jobs[0].links
            .map((l) => l.kind).join(",");
        eq(links(), "pull,commit,qa");
        change();
        eq(links(), "");
        eq(
          q.finish(issue, sha, "en", {
            pr: target.pr,
            run: proof.run,
            revision: q.revision(issue),
            modeRevision: q.modeRevision(),
            parents: [base, sha],
            commit: "f".repeat(40),
            authority: "fixture",
            mergedAt: "2026-01-01T00:00:00Z",
          }),
          false,
        );
        eq(q.dashboardPublications(issue)[0]?.formal, null);
        eq((await run()).invalidated, 1);
      }
      eq(q.get(issue)?.stage, "qa");
      eq(q.dashboardPublications(issue)[0]?.publication, null);
      eq(
        q.outbox.pending().some((o) =>
          o.target === "discord" && o.event === "result" &&
          JSON.parse(o.payload).job.stage === "review"
        ),
        false,
      );
    } finally {
      peer.close();
      q.close();
      Deno.removeSync(file);
    }
  });
}

for (
  const kind of [
    "revoked",
    "rerun",
    "unavailable",
    "lost",
    "disabled",
    "merged",
    "observed-ci",
    "failed-ci",
    "origin-change",
    "origin-channel",
  ]
) {
  Deno.test(
    "レビュー通知の宛先確認中にも正式判定を再照合する " + kind,
    async () => {
      const f = setup(), { q, source, stop } = f;
      const db = new DatabaseSync(":memory:"),
        store = new DiscordDeliveryStore(db),
        remote = new DiscordFixture();
      const discord = {
        store,
        reviewed: () => destination,
        request: (req: Request) => remote.request(req),
      };
      try {
        eq(store.threads.import(data.legacy, data.candidate).ok, true);
        eq(store.threads.switchOwner(issue, "legacy", 0), true);
        eq(await f.sync(), "scheduled");
        await f.decide();
        acknowledge(q);
        const recordOrigin = (repositoryId: number) =>
          q.bindArtifactOrigins(
            { repositoryId, headRepositoryId: 9, workflowId: 101, sha },
            f.qa,
            new Map([[9, { digest, size: 3 }]]),
          );
        if (kind.startsWith("origin-")) eq(recordOrigin(7), true);
        eq(await f.assess(), "review");
        const pending = () =>
          q.outbox.pending().find((o) =>
            o.target === "discord" && o.event === "result"
          );
        remote.duringChannel = () => {
          if (kind === "origin-channel") eq(recordOrigin(8), true);
          if (kind === "origin-change") {
            const review = source.review;
            source.review = (...args) => {
              eq(recordOrigin(8), true);
              return review(...args);
            };
          }
          if (kind === "merged") {
            source.pullState = () =>
              Promise.resolve({ ...target, complete: true, status: "merged" });
          }
          if (kind === "revoked") f.review.unresolvedMajor = 1;
          if (kind === "rerun") f.ci.test.attempt++;
          if (kind === "observed-ci" || kind === "failed-ci") {
            q.observeWorkflowAttempts(
              {
                pr: target.pr,
                sha,
                repositoryId: 7,
                workflowId: 103,
              },
              new Map([[49, kind === "failed-ci" ? 1 : 2]]),
              1,
              kind === "failed-ci" ? new Set([49]) : undefined,
            );
          }
          if (kind === "unavailable") {
            source.review = () => Promise.reject(Error("offline"));
          }
          if (kind === "lost") remote.loseReply = true;
        };
        await deliverServices(q, {
          discord,
          ...kind === "disabled" ? {} : { formal: source },
        }, stop.signal);
        if (kind === "lost") {
          eq(remote.posts.length, 1);
          eq(pending()?.uncertain, true);
          f.review.unresolvedMajor = 1;
          await deliverServices(q, { discord }, stop.signal);
          eq(remote.posts.length, 1);
          eq(pending(), undefined);
        } else {
          eq(remote.posts.length, 0);
          if (kind === "merged") {
            eq(q.get(issue)?.stage, "review");
            eq(pending(), undefined);
          } else if (kind === "disabled") {
            eq(pending()?.tries, 0);
            eq(remote.calls.length, 0);
          } else {
            eq(q.get(issue)?.stage, "qa");
            eq(pending(), undefined);
            if (kind.startsWith("origin-")) {
              eq(await f.sync(), "current");
              await f.decide();
              eq(await f.assess(), "ignored");
              eq(q.get(issue)?.stage, "qa");
              eq(pending(), undefined);
            }
          }
        }
      } finally {
        q.close();
        db.close();
      }
    },
  );
}

Deno.test("署名済みPR通知は受領済みの専用PRだけを再審査に戻し、通知から合格や新SHAを採用しない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let q = new Queue(path);
  const f = setup(q);
  const key = await crypto.subtle.generateKey(
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
  const notify = async (
    id: string,
    action: string,
    pr = target.pr,
    branch = "steward/" + issue,
    valid = true,
  ) => {
    const body = new TextEncoder().encode(JSON.stringify({
      installation: { id: 9 },
      repository: { full_name: REPO },
      action,
      pull_request: {
        number: pr,
        base: { repo: { full_name: REPO } },
        head: { repo: { full_name: REPO }, ref: branch, sha: "f".repeat(40) },
      },
      ...(action === "synchronize"
        ? { number: pr }
        : { review: { id: 301, state: "approved", body: "private-text" } }),
    }));
    const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, body))
      .toHex();
    return (await receiver(q, key, 9)(
      new Request("http://localhost/hooks/github", {
        method: "POST",
        body,
        headers: {
          "x-github-delivery": id,
          "x-github-event": action === "synchronize"
            ? "pull_request"
            : "pull_request_review",
          "x-hub-signature-256": "sha256=" + (valid ? sig : "0".repeat(64)),
        },
      }),
    )).status;
  };
  try {
    eq(await f.sync(), "scheduled");
    await f.decide();
    eq(await f.assess(), "review");
    eq(await notify("early", "submitted"), 204);
    acknowledge(q);
    eq(await notify("other", "submitted", 49), 204);
    eq(await notify("branch", "submitted", 48, "steward/1x"), 204);
    eq(
      await notify("invalid", "submitted", 48, "steward/" + issue, false),
      401,
    );
    eq(q.get(issue)?.stage, "review");
    eq(await notify("review", "submitted"), 202);
    eq(q.get(issue)?.stage, "qa");
    eq(q.get(issue)?.sha, sha);
    const original = f.source.original;
    let during = 0;
    f.source.original = async (...args) => {
      during = await notify("mid-assessment", "dismissed");
      return original(...args);
    };
    await f.assess();
    eq(during, 202);
    eq(q.get(issue)?.stage, "qa");
    f.source.original = original;
    eq(await f.assess(), "review");
    q.close();
    q = new Queue(path);
    eq(await notify("review", "submitted"), 204);
    eq(q.get(issue)?.stage, "review");
    eq(await notify("head", "synchronize"), 202);
    eq(q.get(issue)?.stage, "qa");
    eq(q.get(issue)?.sha, sha);
    eq(
      q.outbox.pending().some((o) => o.payload.includes("private-text")),
      false,
    );
  } finally {
    q.close();
    Deno.removeSync(path);
  }
});

for (const reason of ["conflict", "changes-requested"] as const) {
  Deno.test(
    "受領した専用PRの現行指摘を再取得し、同じ証拠が揃うまで修正に戻さない " +
      reason,
    async () => {
      const f = setup(), { q, source, stop } = f;
      const run = () =>
        reviewFormalPage(
          q,
          { limit: 1, inputs: source, timeoutMs: 1000 },
          stop.signal,
        );
      try {
        acknowledge(q);
        eq(await f.sync(), "scheduled");
        await f.decide();
        eq((await run()).review, 1);
        const state = {
          ...target,
          complete: true as const,
          status: reason,
          eventId: 999,
        };
        source.pullState = () =>
          Promise.resolve({ ...state, pr: target.pr + 1 });
        eq((await run()).invalidated, 1);
        eq(q.get(issue)?.stage, "qa");
        source.pullState = () =>
          Promise.resolve({ ...state, sha: "e".repeat(40) });
        eq((await run()).unavailable, 1);
        let calls = 0;
        source.pullState = () =>
          Promise.resolve({ ...state, eventId: ++calls });
        eq((await run()).unavailable, 1);
        eq(q.get(issue)?.stage, "qa");
        source.pullState = () => Promise.resolve(state);
        eq((await run()).requeued, 1);
        eq(q.get(issue)?.stage, "queued");
        eq((await run()).requeued, 0);
        eq(q.history().filter((h) => h.event === "review-change").length, 1);
      } finally {
        q.close();
      }
    },
  );
}
Deno.test("再確認中に停止・再開やPR通知があれば以前の指摘で再着手しない", async () => {
  for (const action of ["stop", "notice"]) {
    const f = setup(), { q, source, stop } = f;
    try {
      acknowledge(q);
      let calls = 0;
      source.pullState = () => {
        if (++calls === 2) {
          if (action === "stop") {
            q.requestMode("paused");
            q.requestMode("running");
          } else q.observePullRequest(issue, target.pr, "change");
        }
        return Promise.resolve({
          ...target,
          complete: true,
          status: "conflict",
          eventId: 88,
        });
      };
      const result = await reviewFormalPage(q, {
        limit: 1,
        inputs: source,
        timeoutMs: 1000,
      }, stop.signal);
      eq(result.stale, 1);
      eq(calls, 2);
      eq(q.get(issue)?.stage, "qa");
    } finally {
      q.close();
    }
  }
});

Deno.test("PRのマージ済み表示だけでは完了せず、本人権限とマージ両親を正式巡回で確認する", async () => {
  const f = setup(), { q, source, stop } = f;
  const commit = "d".repeat(40), repo = { full_name: REPO };
  let allowed = false, withdraw = false, short = false, delay = false;
  const grant = mergeAuthority({
    origin: "https://audit.example.invalid",
    authority: "directory",
    timeoutMs: 500,
    maxAgeMs: 10000,
    request: (req) => {
      if (withdraw) f.review.verdict = "changes_requested";
      if (short) delay = true;
      const observed = Date.now();
      return Promise.resolve(
        Response.json({
          authority: "directory",
          repo: REPO,
          issue,
          nonce: req.headers.get("X-Steward-Nonce"),
          observed,
          expires: observed + (short ? 100 : 5000),
          value: {
            pr: target.pr,
            sha,
            branch: "stable",
            commit,
            userId: 6,
            mergedAt: "2026-01-01T12:00:00Z",
            allowed,
            reference: "operator-6",
          },
        }),
      );
    },
  });
  const review = source.review;
  source.review = async (...args) => {
    if (delay) {
      delay = false;
      await new Promise((resolve) => setTimeout(resolve, 180));
    }
    return review(...args);
  };
  const run = () =>
    reviewFormalPage(q, {
      limit: 1,
      inputs: source,
      timeoutMs: 1000,
      merge: {
        locale: () => "ja",
        policy: {
          targetBranch: "stable",
          authority: grant,
        },
        request: (input, init) => {
          eq(init?.method, "GET");
          const url = "https://api.github.com/repos/" + REPO;
          if (String(input) === url + "/git/commits/" + commit) {
            return Promise.resolve(
              Response.json({ sha: commit, parents: [{ sha: base }, { sha }] }),
            );
          }
          eq(String(input), url + "/pulls/" + target.pr);
          return Promise.resolve(Response.json({
            number: target.pr,
            state: "closed",
            draft: false,
            merged: true,
            merged_by: { type: "User", id: 6 },
            merged_at: "2026-01-01T12:00:00Z",
            merge_commit_sha: commit,
            base: { ref: "stable", repo },
            head: { ref: "steward/" + issue, sha, repo },
          }));
        },
      },
    }, stop.signal);
  try {
    acknowledge(q);
    eq(await f.sync(), "scheduled");
    await f.decide();
    source.pullState = () =>
      Promise.resolve({ ...target, complete: true, status: "merged" });
    await run();
    eq(q.get(issue)?.stage, "review");
    eq(
      q.outbox.pending().some((o) =>
        o.target === "discord" && o.event === "result"
      ),
      false,
    );
    eq(q.dashboardJobs()[0].qaWait, "mergePending");
    eq((await run()).merged, 0);
    eq(q.get(issue)?.stage, "review");
    eq(q.dashboardJobs()[0].qaWait, "mergeProof");
    allowed = true;
    short = true;
    eq((await run()).pending, 1);
    eq(q.get(issue)?.stage, "review");
    eq(delay, false);
    short = false;
    withdraw = true;
    eq((await run()).invalidated, 1);
    eq(q.get(issue)?.stage, "qa");
    eq(q.reviewProof(issue), undefined);
    withdraw = false;
    f.review.verdict = "approved";
    f.review.id = "new-approval";
    eq((await run()).review, 1);
    const finish = q.finish.bind(q);
    let superseded = false;
    q.finish = (...args) => {
      superseded = q.formalWaits.begin(
        issue,
        q.modeRevision(),
        q.revision(issue),
        "review",
      )("mergeProof");
      return finish(...args);
    };
    eq((await run()).stale, 1);
    eq(superseded, true);
    eq(q.get(issue)?.stage, "review");
    eq(q.dashboardJobs()[0].qaWait, "mergeProof");
    q.finish = finish;
    eq((await run()).merged, 1);
    eq(q.get(issue)?.stage, "closed");
    eq(q.dashboardJobs()[0].qaWait, undefined);
    const { confirmation } = JSON.parse(String(q.history().at(-1)?.detail));
    eq(confirmation.authority, "operator-6");
    eq(confirmation.authorityDigest.startsWith("sha256:"), true);
    eq(Object.hasOwn(confirmation, "userId"), false);
  } finally {
    q.close();
  }
});
Deno.test("QA ケース原本を共有ファイルごとに照合し、同名の内容変更でレビューを取り消す", async () => {
  const { q, sync, source, decide, assess } = setup();
  try {
    let reads = 0;
    const load = source.caseFile;
    source.caseFile = (ref, s) => {
      reads++;
      return load(ref, s);
    };
    eq(await sync(), "scheduled");
    eq(reads, 1);
    await decide();
    eq(await assess(), "review");
    source.caseFile = (ref) =>
      Promise.resolve({ ...ref, bytes: new TextEncoder().encode("def") });
    eq(await sync(), "unavailable");
    eq(q.reviewProof(issue), undefined);
    eq(q.get(issue)?.stage, "qa");
    eq(q.outbox.pending("discord").some((op) => op.event === "result"), false);
  } finally {
    q.close();
  }
});
Deno.test("QA ケースは別コミット・原本未取得・目録の矛盾・対象外パスで計画を確定しない", async () => {
  for (
    const fault of [
      "commit",
      "missing",
      "path",
      "digest",
      "escaped",
      "moved",
      "late",
    ]
  ) {
    const { q, source, sync, definition } = setup();
    try {
      let reads = 0;
      source.timeoutMs = 50;
      source.caseFile = (ref) => {
        reads++;
        if (fault === "late") return new Promise(() => {});
        if (fault === "missing") return Promise.resolve(null);
        return Promise.resolve({
          ...ref,
          sha: fault === "commit" ? base : sha,
          path: fault === "moved" ? "_qa/other.yaml" : ref.path,
          bytes: new TextEncoder().encode("abc"),
        });
      };
      if (fault === "digest") {
        definition.cases[1].sourceDigest = "sha256:" + "0".repeat(64);
      }
      if (fault === "path") definition.cases[0].source = "elsewhere.yaml";
      if (fault === "escaped") definition.cases[0].source = "_qa/../other.yaml";
      eq(await sync(), "unavailable");
      eq(q.get(issue)?.expected, null);
      if (["digest", "path", "escaped"].includes(fault)) eq(reads, 0);
    } finally {
      q.close();
    }
  }
});
Deno.test("承認した合成 YAML と正式判定を結び、同じ SHA で原本が欠けたら再読取まで案内しない", async () => {
  const { q, sync, source, definition, decide, assess } = setup();
  const bytes = new TextEncoder().encode(
    "name: restore\nplatforms: [windows, linux]\n",
  );
  const digest = "sha256:" +
    new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)).toHex();
  for (const c of definition.cases) c.sourceDigest = digest;
  let missing = false;
  source.caseFile = githubCaseFiles((req) => {
    eq(
      req.url,
      "https://api.github.com/repos/" + REPO + "/contents/" + regression +
        "?ref=" + sha,
    );
    return Promise.resolve(
      missing ? new Response(null, { status: 404 }) : Response.json({
        type: "file",
        path: regression,
        name: "fixture.yaml",
        size: bytes.length,
        encoding: "base64",
        content: bytes.toBase64(),
      }),
    );
  });
  try {
    eq(await sync(), "scheduled");
    await decide();
    eq(await assess(), "review");
    missing = true;
    eq(await sync(), "unavailable");
    eq(q.get(issue)?.stage, "qa");
    eq(q.outbox.pending("discord").some((op) => op.event === "result"), false);
    missing = false;
    eq(await sync(), "current");
    await decide();
    eq(await assess(), "review");
    eq(
      q.outbox.pending("discord").filter((op) => op.event === "result").length,
      1,
    );
  } finally {
    q.close();
  }
});

Deno.test("同期の取得処理でタイマー通知が遅れても取得期限を過ぎた計画を採用しない", async () => {
  const { q, source, sync } = setup();
  try {
    const change = source.change;
    source.timeoutMs = 25;
    let delayed: AbortSignal | undefined;
    source.change = (id, s) => {
      delayed = s;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      return change(id, s);
    };
    eq(await sync(), "unavailable");
    eq(q.get(issue)?.expected, null);
    eq(delayed?.aborted, true);
    source.change = change;
    source.timeoutMs = 500;
    eq(await sync(), "scheduled");
  } finally {
    q.close();
  }
});

Deno.test("PR の指摘を再照合中に巡回期限を過ぎたら差し戻さず、新しい周期で取り直す", async () => {
  const { q, source, stop } = setup();
  try {
    acknowledge(q);
    let calls = 0;
    source.pullState = () => {
      if (++calls === 2) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 65);
      }
      return Promise.resolve({
        ...target,
        complete: true,
        status: "conflict",
        eventId: 19,
      });
    };
    const sweep = (timeoutMs: number) =>
      reviewFormalPage(q, { limit: 1, inputs: source, timeoutMs }, stop.signal);
    eq((await sweep(35)).unavailable, 1);
    eq(q.get(issue)?.stage, "qa");
    eq((await sweep(500)).requeued, 1);
    eq(q.get(issue)?.stage, "queued");
  } finally {
    q.close();
  }
});

Deno.test("承認の最終照合が巡回上限を越えたら合格を取り消し、次の巡回で再取得する", async () => {
  const f = setup(), { q, source, stop } = f;
  try {
    acknowledge(q);
    eq(await f.sync(), "scheduled");
    await f.decide();
    const run = (timeoutMs: number) =>
      reviewFormalPage(q, { limit: 1, inputs: source, timeoutMs }, stop.signal);
    eq((await run(1000)).review, 1);
    const review = source.review;
    let delayed = false;
    source.review = (id, signal) => {
      delayed = true;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 160);
      return review(id, signal);
    };
    eq((await run(120)).invalidated, 1);
    eq(delayed, true);
    eq(q.get(issue)?.stage, "qa");
    source.review = review;
    eq((await run(1000)).review, 1);
  } finally {
    q.close();
  }
});

Deno.test("回帰試験が指定した原本とケースの原本が別なら、同一内容でも実行を採用しない", async () => {
  const { q, sync, definition, reads, decide, assess } = setup();
  try {
    const item = definition.cases[definition.regression.caseIndex];
    item.source = "_qa/unrelated.yaml";
    eq(await sync(), "unavailable");
    eq(reads.runs, 0);
    eq(q.get(issue)?.expected, null);
    item.source = regression;
    eq(await sync(), "scheduled");
    await decide();
    eq(await assess(), "review");
    item.source = "_qa/unrelated.yaml";
    eq(await sync(), "unavailable");
    eq(q.reviewProof(issue), undefined);
    eq(q.get(issue)?.stage, "qa");
    eq(q.outbox.pending("discord").some((o) => o.event === "result"), false);
  } finally {
    q.close();
  }
});

Deno.test("正式QAは別サービスの役割別IDを本人に照合し、別名での自己承認や照合不能を保留", async () => {
  for (
    const fault of [
      "ok",
      "review",
      "verification",
      "missing",
      "duplicate",
      "expired",
      "wrong",
      "unavailable",
      "changed",
    ]
  ) {
    const directory: import("./formal_actors.ts").ActorDirectory = {
      issue,
      revision: "r1",
      expiresAt: Date.now() + 60000,
      bindings: [
        { role: "implementer", handle: "author", actor: "builder-1" },
        { role: "verification", handle: "verifier", actor: "human-2" },
        { role: "review", handle: "reviewer", actor: "human-2" },
      ],
    };
    if (fault === "review" || fault === "verification") {
      directory.bindings.find((b) => b.role === fault)!.actor = "builder-1";
    }
    const f = setup(new Queue(), () => Promise.resolve(directory));
    try {
      eq(await f.sync(), "scheduled");
      await f.decide();
      if (fault === "missing") directory.bindings.pop();
      if (fault === "duplicate") {
        directory.bindings.push({ ...directory.bindings[2], actor: "other" });
      }
      if (fault === "expired") directory.expiresAt = Date.now() - 1;
      if (fault === "wrong") directory.issue++;
      if (fault === "unavailable") directory.bindings = [];
      if (fault === "changed") directory.bindings[2].actor = "human-3";
      if (fault !== "ok") {
        eq(await f.assess(), "qa");
        eq(f.q.reviewProof(issue), undefined);
        continue;
      }
      directory.bindings.reverse();
      eq(await f.assess(), "review");
      const proof = f.q.reviewProof(issue)!.provenance;
      eq(proof.verifier, "human-2");
      eq(proof.reviewer, "human-2");
      eq(JSON.stringify(proof).includes('"author"'), false);
      eq(await sameFormalReview(f.q, issue, f.sources), true);
      directory.revision = "r2";
      eq(await sameFormalReview(f.q, issue, f.sources), false);
    } finally {
      f.q.close();
    }
  }
});

Deno.test("正式QAは原本取得中の名寄せ変更と再起動後の台帳撤去で旧承認を再利用しない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let q = new Queue(path);
  const directory: import("./formal_actors.ts").ActorDirectory = {
    issue,
    revision: "approved",
    expiresAt: Date.now() + 60000,
    bindings: [
      { role: "implementer", handle: "author", actor: "author" },
      { role: "verification", handle: "verifier", actor: "verifier" },
      { role: "review", handle: "reviewer", actor: "reviewer" },
    ],
  };
  try {
    const f = setup(q, () => Promise.resolve(directory));
    eq(await f.sync(), "scheduled");
    await f.decide();
    const original = f.source.original;
    f.source.original = (...args) => {
      directory.bindings[2].actor = "author";
      return original(...args);
    };
    const before = q.revision(issue);
    eq(await f.assess(), "ignored");
    eq(q.revision(issue), before);
    eq(q.get(issue)?.stage, "qa");
    eq(q.reviewProof(issue), undefined);
    f.source.original = original;
    directory.bindings[2].actor = "reviewer";
    eq(await f.assess(), "review");
    q.close();
    q = new Queue(path);
    const same = (source: FormalInputs) =>
      sameFormalReview(
        q,
        issue,
        formalSources(q, issue, source, f.stop.signal),
      );
    eq(await same(f.source), true);
    eq(await same({ ...f.source, actors: undefined }), false);
    eq(await same({ ...f.source, actors: () => Promise.resolve(null) }), false);
    directory.bindings[2].actor = "author";
    eq(await same(f.source), false);
  } finally {
    q.close();
    Deno.removeSync(path);
  }
});
Deno.test("未判定の繰返しは待機として数え、同一結果の履歴や通知を増やさない", async () => {
  const { q, source, stop, sync } = setup();
  try {
    acknowledge(q);
    eq(await sync(), "scheduled");
    source.review = () => Promise.resolve(null);
    const run = () =>
      reviewFormalPage(
        q,
        { limit: 1, inputs: source, timeoutMs: 1000 },
        stop.signal,
      );
    eq((await run()).pending, 1);
    const revision = q.revision(issue), count = q.outbox.pending().length;
    const again = await run();
    eq(again.pending, 1);
    eq(again.unchanged, 0);
    eq(q.revision(issue), revision);
    eq(q.outbox.pending().length, count);
  } finally {
    q.close();
  }
});
Deno.test("必須CIの失敗で再修正に移った案件を未判定として集計しない", async () => {
  const { q, source, stop } = setup();
  try {
    acknowledge(q);
    const runs = source.runs;
    source.runs = async (...args) => {
      const history = await runs(...args);
      if (history && args[0].check === "build") {
        history.executions[0].status = "failed";
      }
      return history;
    };
    const result = await reviewFormalPage(q, {
      limit: 1,
      inputs: source,
      timeoutMs: 1000,
    }, stop.signal);
    eq(q.get(issue)?.stage, "queued");
    eq(result.requeued, 1);
    eq(result.pending, 0);
  } finally {
    q.close();
  }
});
Deno.test("受付版を変えずにQA待ちの理由を保存し、再起動・取得失敗・復帰を区別する", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const file = Deno.makeTempFileSync({ dir: ".test" });
  const f = setup(new Queue(file));
  let q = f.q;
  const run = (timeoutMs = 500) =>
    reviewFormalPage(
      q,
      { inputs: f.source, timeoutMs, limit: 1 },
      f.stop.signal,
    );
  const reason = () => q.dashboardJobs().find((j) => j.issue === issue)?.qaWait;
  try {
    const revision = q.revision(issue);
    eq((await run()).unavailable, 1);
    eq(reason(), "publication");
    eq(q.revision(issue), revision);
    q.close();
    q = new Queue(file);
    eq(reason(), "publication");
    acknowledge(q);
    const pull = f.source.pullState!;
    f.source.pullState = () => Promise.reject(Error("private-data"));
    eq((await run()).unavailable, 1);
    eq(reason(), "pull");
    eq(JSON.stringify(q.dashboardJobs()).includes("private-data"), false);
    f.source.pullState = () => new Promise(() => {});
    eq((await run(30)).unavailable, 1);
    eq(reason(), "timeout");
    f.source.pullState = pull;
    const definition = f.source.definition;
    f.source.definition = () => Promise.resolve(null);
    eq((await run()).unavailable, 1);
    eq(reason(), "schedule");
    f.source.definition = definition;
    f.source.review = () => Promise.resolve(null);
    eq((await run()).pending, 1);
    eq(reason(), "verification");
    const source = formalSources(q, issue, f.source, f.stop.signal);
    const [change, qa, checks] = await Promise.all([
      source.change(issue),
      source.latestQA(issue),
      source.requiredChecks(issue),
    ]);
    const context = await formalContext(q, issue, { change, qa, checks });
    f.review.context = f.verify.context = context!.digest;
    eq((await run()).pending, 1);
    eq(reason(), "review");
    f.source.review = () => Promise.resolve(f.review);
    eq((await run()).review, 1);
    eq(reason(), undefined);
  } finally {
    q.close();
    Deno.removeSync(file);
  }
});
Deno.test("別の巡回・停止・更新通知の後に古いQA理由を表示せず、外部の文言を出さない", () => {
  const { q } = setup();
  try {
    const at = () =>
      q.formalWaits.begin(issue, q.modeRevision(), q.revision(issue));
    const reason = () => q.dashboardJobs()[0]?.qaWait;
    const prior = at(), latest = at();
    eq(latest("pull"), true);
    eq(prior("timeout"), false);
    eq(reason(), "pull");
    const obsolete = at();
    q.requestMode("paused");
    q.requestMode("running");
    eq(obsolete("timeout"), false);
    const delayed = at();
    acknowledge(q);
    q.observePullRequest(issue, target.pr, "updated");
    eq(delayed("timeout"), false);
    eq(reason(), "head");
    q.github.observe({
      issue,
      action: "edited",
      assigned: false,
      state: "open",
      updatedAt: "2026-01-01T00:00:00Z",
      delivery: "fresh",
    });
    eq(q.dashboardJobs().length, 0);
  } finally {
    q.close();
  }
});
Deno.test("照合中の変更を前回の未承認から区別し、同じ未承認に落ち着いたら元の理由を示す", async () => {
  const { q, source, stop, sync, decide, review } = setup();
  try {
    acknowledge(q);
    await sync();
    await decide();
    const run = () =>
      reviewFormalPage(
        q,
        { inputs: source, timeoutMs: 1000, limit: 1 },
        stop.signal,
      );
    const reason = () => q.dashboardJobs()[0]?.qaWait;
    source.review = () => Promise.resolve(null);
    eq((await run()).pending, 1);
    eq(reason(), "review");
    const previous = q.revision(issue);
    let reads = 0;
    source.review = () => Promise.resolve(++reads === 1 ? review : null);
    eq((await run()).pending, 1);
    eq(reason(), "changed");
    eq(q.revision(issue), previous);
    eq((await run()).pending, 1);
    eq(reason(), "review");
    eq(q.revision(issue), previous);
  } finally {
    q.close();
  }
});
Deno.test("巡回の開始を記録できない間は判定元を呼ばず、書き込み復旧後に照合する", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const f = setup(new Queue(path)), { q, source, stop } = f;
  const peer = new DatabaseSync(path);
  try {
    acknowledge(q);
    eq(await f.sync(), "scheduled");
    await f.decide();
    let reads = 0;
    const run = () =>
      reviewFormalPage(q, {
        limit: 1,
        inputs: {
          ...source,
          change(...args) {
            reads++;
            return source.change(...args);
          },
        },
        timeoutMs: 1500,
      }, stop.signal);
    peer.exec("BEGIN IMMEDIATE");
    const r = await run();
    eq(r.stale, 1);
    eq(reads, 0);
    eq(q.get(issue)?.stage, "qa");
    peer.exec("ROLLBACK");
    eq((await run()).review, 1);
    eq(reads > 0, true);
  } finally {
    if (peer.isTransaction) peer.exec("ROLLBACK");
    peer.close();
    q.close();
    Deno.removeSync(path);
  }
});

Deno.test("QA待ちの観測用書き込みは別接続の操作を待たず、履歴や元の待機設定を変えない", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const file = Deno.makeTempFileSync({ dir: ".test" });
  const { q } = setup(new Queue(file)), peer = new DatabaseSync(file);
  try {
    const revision = q.revision(issue), mode = q.modeRevision();
    const save = q.formalWaits.begin(issue, mode, revision);
    peer.exec("BEGIN IMMEDIATE");
    const start = performance.now();
    eq(save("pull"), false);
    eq(q.formalWaits.begin(issue, mode, revision)("timeout"), false);
    eq(performance.now() - start < 500, true);
    peer.exec("ROLLBACK");
    eq(q.formalWaits.begin(issue, mode, revision)("schedule"), true);
    eq(q.revision(issue), revision);
    peer.exec(
      "UPDATE formal_waits SET reason='private-data'; UPDATE jobs SET reason='private-message'",
    );
    eq(q.dashboardJobs()[0].qaWait, undefined);
    eq(JSON.stringify(q.dashboardJobs()).includes("private-"), false);
  } finally {
    peer.close();
    q.close();
    Deno.removeSync(file);
  }
});
Deno.test("証拠の取得中に本人対応表が失効したら通常のQA待ちに数えず、再取得で復帰する", async () => {
  const directory: import("./formal_actors.ts").ActorDirectory = {
    issue,
    revision: "a",
    expiresAt: Date.now() + 60000,
    bindings: [
      { role: "implementer", handle: "author", actor: "author" },
      { role: "verification", handle: "verifier", actor: "verifier" },
      { role: "review", handle: "reviewer", actor: "reviewer" },
    ],
  };
  const { q, source, stop, sync, decide } = setup(
    new Queue(),
    () => Promise.resolve(directory),
  );
  try {
    acknowledge(q);
    await sync();
    await decide();
    const original = source.original;
    const run = () =>
      reviewFormalPage(
        q,
        { limit: 1, inputs: source, timeoutMs: 2000 },
        stop.signal,
      );
    source.original = async (...args) => {
      await new Promise((resolve) => setTimeout(resolve, 180));
      return original(...args);
    };
    directory.expiresAt = Date.now() + 120;
    const report = await run();
    eq(report.unavailable, 1);
    eq(report.pending, 0);
    eq(q.dashboardJobs()[0].qaWait, "timeout");
    eq(q.reviewProof(issue), undefined);
    source.original = original;
    directory.expiresAt = Date.now() + 60000;
    eq((await run()).review, 1);
  } finally {
    q.close();
  }
});
Deno.test("PR更新後に同じ未承認を再確認したら更新待ちを解除し、その後の重複は抑える", async () => {
  const { q, source, stop, sync, decide } = setup();
  try {
    acknowledge(q);
    await sync();
    await decide();
    source.review = () => Promise.resolve(null);
    const run = () =>
      reviewFormalPage(
        q,
        { limit: 1, inputs: source, timeoutMs: 1000 },
        stop.signal,
      );
    const reason = () => q.dashboardJobs()[0]?.qaWait;
    eq((await run()).pending, 1);
    eq(reason(), "review");
    eq(q.observePullRequest(issue, target.pr, "fresh"), true);
    eq(reason(), "head");
    const before = q.revision(issue);
    eq((await run()).pending, 1);
    eq(reason(), "review");
    const confirmed = q.revision(issue);
    eq(confirmed > before, true);
    eq((await run()).pending, 1);
    eq(q.revision(issue), confirmed);
  } finally {
    q.close();
  }
});
Deno.test("保存直前に別接続で巡回を更新したら再起動後も旧合格・通知を残さない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  try {
    const f = setup(new Queue(path)), { q, source, stop } = f;
    const peer = new Queue(path);
    const run = (db: Queue) =>
      reviewFormalPage(
        db,
        { limit: 1, inputs: source, timeoutMs: 2000 },
        stop.signal,
      );
    try {
      acknowledge(q);
      eq(await f.sync(), "scheduled");
      await f.decide();
      const original = q.result.bind(q);
      const revision = q.revision(issue);
      let replaced = false;
      q.result = (...args) => {
        replaced = peer.formalWaits.begin(issue, peer.modeRevision(), revision)(
          "evidence",
        );
        return original(...args);
      };
      const r = await run(q);
      eq(replaced, true);
      eq(r.stale, 1);
    } finally {
      peer.close();
      q.close();
    }
    const restored = new Queue(path);
    try {
      eq(restored.get(issue)?.stage, "qa");
      eq(restored.dashboardJobs()[0].qaWait, "evidence");
      eq(restored.reviewProof(issue), undefined);
      eq(restored.outbox.pending().some((o) => o.event === "result"), false);
      eq((await run(restored)).review, 1);
    } finally {
      restored.close();
    }
  } finally {
    Deno.removeSync(path);
  }
});

Deno.test("正式 QA の保存直前に処理が中断された場合は合格と通知を書き込まない", async () => {
  const f = setup();
  try {
    acknowledge(f.q);
    await f.sync();
    await f.decide();
    const original = f.q.result.bind(f.q);
    let attempted = false;
    f.q.result = (...args) => {
      attempted = true;
      f.stop.abort();
      return original(...args);
    };
    const result = await f.assess();
    eq(attempted, true);
    eq(result, "ignored");
    eq(f.q.get(issue)?.stage, "qa");
    eq(f.q.reviewProof(issue), undefined);
    eq(f.q.outbox.pending().some((o) => o.event === "result"), false);
  } finally {
    f.q.close();
  }
});
Deno.test("既存レビューの再照合中に本人対応表の有効期限を超えたら承認と通知を撤回する", async () => {
  const directory: import("./formal_actors.ts").ActorDirectory = {
    issue,
    revision: "approved",
    expiresAt: Date.now() + 60000,
    bindings: [
      { role: "implementer", handle: "author", actor: "author" },
      { role: "verification", handle: "verifier", actor: "verifier" },
      { role: "review", handle: "reviewer", actor: "reviewer" },
    ],
  };
  const f = setup(new Queue(), () => Promise.resolve(directory));
  try {
    acknowledge(f.q);
    await f.sync();
    await f.decide();
    eq(await f.assess(), "review");
    const index = f.source.index;
    f.source.index = async (...args) => {
      await new Promise((resolve) => setTimeout(resolve, 170));
      return index(...args);
    };
    directory.expiresAt = Date.now() + 100;
    const r = await reviewFormalPage(f.q, {
      inputs: f.source,
      limit: 1,
      timeoutMs: 2000,
    }, f.stop.signal);
    eq(r.invalidated, 1);
    eq(f.q.get(issue)?.stage, "qa");
    eq(f.q.reviewProof(issue), undefined);
    eq(
      f.q.outbox.pending().some((o) =>
        o.target === "discord" && o.event === "result"
      ),
      false,
    );
  } finally {
    f.q.close();
  }
});
Deno.test("独立した PR 状態の有効期間を成果物照合中に超えたら承認せず、新しい照会でのみ復帰する", async () => {
  let slow = false, authority = "fixture", pulls = 0;
  const make = () =>
    formalAuthority({
      origin: "https://formal.example.invalid",
      authority,
      timeoutMs: 1000,
      maxAgeMs: 60000,
      request: (req) => {
        const pull = req.url.endsWith("/pull");
        const observed = Date.now();
        return Promise.resolve(Response.json({
          repo: REPO,
          issue,
          nonce: req.headers.get("X-Steward-Nonce"),
          authority,
          observed,
          expires: observed + (pull && slow && ++pulls === 2 ? 100 : 30000),
          value: pull
            ? { pr: target.pr, sha, complete: true, status: "clear" }
            : {
              revision: "a",
              bindings: [
                { role: "implementer", handle: "author", actor: "author" },
                { role: "verification", handle: "verifier", actor: "verifier" },
                { role: "review", handle: "reviewer", actor: "reviewer" },
              ],
            },
        }));
      },
    });
  const client = make();
  const f = setup(new Queue(), client.actors);
  Object.assign(f.source, client);
  const run = () =>
    reviewFormalPage(
      f.q,
      { inputs: f.source, limit: 1, timeoutMs: 3000 },
      f.stop.signal,
    );
  try {
    acknowledge(f.q);
    await f.sync();
    await f.decide();
    const original = f.source.original;
    f.source.original = async (...args) => {
      if (slow) await new Promise((resolve) => setTimeout(resolve, 180));
      return original(...args);
    };
    slow = true;
    eq((await run()).unavailable, 1);
    eq(f.q.get(issue)?.stage, "qa");
    slow = false;
    eq((await run()).review, 1);
    authority = "replacement";
    Object.assign(f.source, make());
    eq((await run()).invalidated, 1);
    eq(f.q.get(issue)?.stage, "qa");
    eq(f.q.reviewProof(issue), undefined);
  } finally {
    f.q.close();
  }
});
for (
  const phase of [
    "sweep",
    "emergency",
    "withdraw",
    "during-read",
    "first-sweep",
    "inserted",
    "inserted-stop",
    "busy-once",
  ]
) {
  Deno.test(
    "Discord の予約前に別接続でレビュー通知の前提が変わったら送信枠を消費しない " +
      phase,
    async () => {
      Deno.mkdirSync(".test", { recursive: true });
      const path = Deno.makeTempFileSync({ dir: ".test" });
      const f = setup(new Queue(path)), { q, source, stop } = f;
      const peer = new Queue(path);
      const db = new DatabaseSync(":memory:"),
        store = new DiscordDeliveryStore(db),
        remote = new DiscordFixture();
      const send = () =>
        deliverServices(
          q,
          {
            formal: source,
            discord: {
              store,
              reviewed: () => destination,
              request: (r) => remote.request(r),
            },
          },
          stop.signal,
          "discord",
        );
      try {
        eq(store.threads.import(data.legacy, data.candidate).ok, true);
        eq(store.threads.switchOwner(issue, "legacy", 0), true);
        await f.sync();
        await f.decide();
        acknowledge(q);
        eq(await f.assess(), "review");
        const rev = peer.revision(issue), mode = peer.modeRevision();
        const sweep = () =>
          peer.formalWaits.begin(issue, mode, rev, "review").current();
        if (phase !== "first-sweep") eq(sweep(), true);
        let changed = false;
        const begin = store.begin.bind(store), review = source.review;
        if (phase === "during-read") {
          source.review = (...args) => {
            if (!changed) changed = sweep();
            return review(...args);
          };
        } else {
          store.begin = (...args) => {
            if (phase === "sweep" || phase === "first-sweep") changed = sweep();
            if (phase === "inserted" || phase === "inserted-stop") {
              const assertReservation = args[4]!;
              args[4] = () => {
                if (
                  !changed &&
                  db.prepare("SELECT 1 FROM discord_post_sources").get()
                ) {
                  changed = phase === "inserted"
                    ? sweep()
                    : peer.requestMode("emergency") &&
                      peer.requestMode("running");
                }
                assertReservation();
              };
            }
            if (phase === "emergency") {
              changed = peer.requestMode("emergency") &&
                peer.requestMode("running");
            }
            if (phase === "busy-once") {
              const proof = q.reviewProof.bind(q);
              q.reviewProof = () => {
                changed = true;
                q.reviewProof = proof;
                throw Error("temporary queue read failure");
              };
            }
            if (phase === "withdraw") {
              changed = peer.invalidateFormalReview(
                issue,
                peer.get(issue)!.expected!,
                rev,
                mode,
                "formal evidence unavailable",
              );
            }
            return begin(...args);
          };
        }
        await send();
        eq(changed, true);
        eq(remote.posts.length, 0);
        for (
          const table of [
            "discord_posts",
            "discord_post_sources",
            "discord_routes",
          ]
        ) {
          eq(db.prepare("SELECT count(*) AS n FROM " + table).get()?.n, 0);
        }
        const pending = q.outbox.pending("discord").find((o) =>
          o.event === "result"
        );
        if (phase === "withdraw") {
          eq(q.get(issue)?.stage, "qa");
          eq(pending, undefined);
        } else {
          eq(pending?.tries, 0);
          store.begin = begin;
          source.review = review;
          await send();
          await send();
          eq(remote.posts.length, 1);
        }
      } finally {
        q.close();
        peer.close();
        db.close();
        Deno.removeSync(path);
      }
    },
  );
}

Deno.test("Discord のレビュー通知予約待ちで PR 確認が失効したら送信せず、次回の再確認で一度だけ送る", async () => {
  const f = setup(), { q, source, stop } = f;
  const db = new DatabaseSync(":memory:"),
    store = new DiscordDeliveryStore(db),
    remote = new DiscordFixture();
  const services = {
    formal: source,
    discord: {
      store,
      reviewed: () => destination,
      request: (req: Request) => remote.request(req),
    },
  };
  try {
    eq(store.threads.import(data.legacy, data.candidate).ok, true);
    eq(store.threads.switchOwner(issue, "legacy", 0), true);
    await f.sync();
    await f.decide();
    acknowledge(q);
    eq(await f.assess(), "review");
    let expiry = 0;
    const pull = source.pullState!;
    source.pullState = async (...args) => {
      const observation = await pull(...args);
      expiry = Date.now() + 200;
      return observation ? { ...observation, validUntil: expiry } : null;
    };
    const begin = store.begin.bind(store);
    let attempts = 0;
    store.begin = (...args) => {
      attempts++;
      while (
        Date.now() <= expiry
      ) { /* synchronous wait for the delivery ledger */ }
      return begin(...args);
    };
    await deliverServices(q, services, stop.signal);
    eq(attempts, 1);
    eq(remote.posts.length, 0);
    eq(
      db.prepare(
        "SELECT COUNT(*) AS n FROM discord_posts WHERE receipt IS NULL",
      ).get()?.n,
      0,
    );
    eq(
      q.outbox.pending().find((o) =>
        o.target === "discord" && o.event === "result"
      )?.tries,
      0,
    );
    store.begin = begin;
    source.pullState = pull;
    await deliverServices(q, services, stop.signal);
    eq(remote.posts.length, 1);
    await deliverServices(q, services, stop.signal);
    eq(remote.posts.length, 1);
  } finally {
    q.close();
    db.close();
  }
});
Deno.test("通知の予約挿入後に判定期限を過ぎたら送信元・宛先も一緒にロールバックする", () => {
  const db = new DatabaseSync(":memory:"), store = new DiscordDeliveryStore(db);
  try {
    eq(store.threads.import(data.legacy, data.candidate).ok, true);
    eq(store.threads.switchOwner(issue, "legacy", 0), true);
    const intent = {
      key: "Floorp/discord/" + issue + "/301",
      serial: 301,
      target: destination,
      fingerprint: "f".repeat(64),
    };
    let inserted = false;
    const deadline = {
      get expiresAt() {
        inserted = !!db.prepare("SELECT 1 FROM discord_posts WHERE operation=?")
          .get(intent.key);
        return inserted ? 0 : Infinity;
      },
    };
    eq(store.begin(intent, undefined, undefined, deadline), false);
    eq(inserted, true);
    for (
      const table of ["discord_posts", "discord_post_sources", "discord_routes"]
    ) {
      eq(db.prepare("SELECT COUNT(*) AS n FROM " + table).get()?.n, 0);
    }
    eq(
      store.begin(intent, undefined, undefined, {
        expiresAt: performance.now() + 1000,
      }),
      true,
    );
  } finally {
    db.close();
  }
});

for (const role of ["verification", "review"] as const) {
  Deno.test(
    "独立判定の期限を原本照合中に超えたら承認を確定しない " + role,
    async () => {
      const f = setup();
      try {
        acknowledge(f.q);
        await f.sync();
        await f.decide();
        const original = f.source.original;
        const get = f.source[role];
        let delay = true;
        const until = Date.now() + 100;
        Object.assign(f.source, {
          [role]: async () => ({
            ...await get(issue, f.stop.signal),
            authorityDigest: digest,
            validUntil: delay ? until : Date.now() + 5000,
          }),
        });
        f.source.original = async (...args) => {
          if (delay) await new Promise((resolve) => setTimeout(resolve, 180));
          return original(...args);
        };
        eq(await f.assess(), "ignored");
        eq(f.q.get(issue)?.stage, "qa");
        eq(f.q.reviewProof(issue), undefined);
        delay = false;
        eq(
          await assessFormalQA(
            f.q,
            issue,
            formalSources(f.q, issue, f.source, f.stop.signal),
          ),
          "review",
        );
      } finally {
        f.q.close();
      }
    },
  );
}
for (
  const reason of [
    "replacement",
    "changes_requested",
    "major",
    "regression",
    "wrong_context",
    "lost",
  ]
) {
  Deno.test(
    "検証とレビューの照会から承認を確定し、変更時は通知前に撤回 " + reason,
    async () => {
      const f = setup();
      const bind = (authority: string) =>
        Object.assign(
          f.source,
          formalDecisions({
            origin: "https://qa.example.invalid",
            authority,
            maxAgeMs: 60000,
            timeoutMs: 1000,
            request: (req) => {
              const observed = Date.now();
              const value = req.url.endsWith("/review") ? f.review : f.verify;
              return Promise.resolve(
                Response.json({
                  nonce: req.headers.get("X-Steward-Nonce"),
                  issue,
                  repo: REPO,
                  authority,
                  observed,
                  expires: observed + 30000,
                  value,
                }),
              );
            },
          }),
        );
      const scan = () =>
        reviewFormalPage(
          f.q,
          { inputs: f.source, limit: 1, timeoutMs: 3000 },
          f.stop.signal,
        );
      try {
        acknowledge(f.q);
        await f.sync();
        await f.decide();
        bind("first");
        eq((await scan()).review, 1);
        const proof = f.q.reviewProof(issue)!.provenance;
        eq(typeof proof.reviewAuthority, "string");
        eq(typeof proof.verificationAuthority, "string");
        eq((await scan()).invalidated, 0);
        switch (reason) {
          case "replacement":
            bind("second");
            break;
          case "changes_requested":
            f.review.verdict = "changes_requested";
            break;
          case "major":
            f.review.unresolvedMajor = 1;
            break;
          case "regression":
            f.verify.regression.outcome = "failed";
            break;
          case "wrong_context":
            f.verify.context = digest;
            break;
          case "lost":
            f.source.review = () => Promise.resolve(null);
            break;
        }
        eq((await scan()).invalidated, 1);
        eq(f.q.get(issue)?.stage, "qa");
        eq(f.q.reviewProof(issue), undefined);
        eq(
          f.q.outbox.pending().some((op) =>
            op.target === "discord" && op.event === "result"
          ),
          false,
        );
      } finally {
        f.q.close();
      }
    },
  );
}
Deno.test("未マージなら完了文の言語を読まず、言語台帳の障害で現在の合格を取り消さない", async () => {
  const f = setup();
  let calls = 0;
  try {
    acknowledge(f.q);
    await f.sync();
    await f.decide();
    eq(await f.assess(), "review");
    const scan = () =>
      reviewFormalPage(f.q, {
        inputs: f.source,
        limit: 1,
        timeoutMs: 2000,
        merge: {
          policy: {
            targetBranch: "stable",
            authority: () => Promise.resolve(null),
          },
          request: () => {
            throw Error("unexpected merge read");
          },
          locale: () => {
            calls++;
            throw Error("language unavailable");
          },
        },
      }, f.stop.signal);
    eq((await scan()).unchanged, 1);
    eq(calls, 0);
    f.source.pullState = () =>
      Promise.resolve({ ...target, complete: true, status: "merged" });
    eq((await scan()).pending, 1);
    eq(calls, 1);
    eq(f.q.get(issue)?.stage, "review");
    eq(f.q.dashboardJobs()[0].qaWait, "mergeLocale");
    const revision = f.q.revision(issue);
    eq(
      (await reviewFormalPage(f.q, {
        inputs: f.source,
        limit: 1,
        timeoutMs: 2000,
      }, f.stop.signal)).pending,
      1,
    );
    eq(f.q.dashboardJobs()[0].qaWait, "mergeSetup");
    f.source.pullState = () =>
      Promise.resolve({ ...target, complete: true, status: "clear" });
    eq((await scan()).unchanged, 1);
    eq(f.q.dashboardJobs()[0].qaWait, undefined);
    eq(f.q.revision(issue), revision);
  } finally {
    f.q.close();
  }
});

Deno.test("完了確認の待機理由は再起動後も同じ版だけ。古い巡回・停止前・別段階の理由は反映しない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const file = Deno.makeTempFileSync({ dir: ".test" });
  const f = setup(new Queue(file));
  let q = f.q;
  try {
    acknowledge(q);
    await f.sync();
    await f.decide();
    eq(await f.assess(), "review");
    const revision = q.revision(issue);
    const begin = () =>
      q.formalWaits.begin(issue, q.modeRevision(), revision, "review");
    const old = begin(), latest = begin();
    eq(latest("mergeLocale"), true);
    eq(old("mergeSetup"), false);
    eq(latest("schedule"), false);
    eq(q.dashboardJobs()[0].qaWait, "mergeLocale");
    const save = begin();
    q.requestMode("emergency");
    q.requestMode("running");
    eq(save("mergeSetup"), false);
    eq(q.revision(issue), revision);
    q.close();
    q = new Queue(file);
    eq(q.dashboardJobs()[0].qaWait, "mergeLocale");
    eq(begin()("mergeProof"), true);
    eq(q.dashboardJobs()[0].qaWait, "mergeProof");
    eq(q.revision(issue), revision);
    eq(q.observePullRequest(issue, target.pr, "new-observation"), true);
    eq(q.dashboardJobs()[0].qaWait === "mergeProof", false);
    eq(begin()("mergeLocale"), false);
  } finally {
    q.close();
    Deno.removeSync(file);
  }
});

Deno.test("QA計画の保存直前に停止が届いたら試行を固定しない", async () => {
  const f = setup();
  try {
    const save = f.q.expect.bind(f.q);
    f.q.expect = (...args) => {
      f.stop.abort();
      return save(...args);
    };
    const revision = f.q.revision(issue);
    eq(await f.sync(), "ignored");
    eq(f.q.revision(issue), revision);
    eq(f.q.get(issue)?.expected, null);
    f.q.expect = save;
    eq(
      await syncFormalPlan(f.q, issue, f.source, new AbortController().signal),
      "scheduled",
    );
  } finally {
    f.q.close();
  }
});
for (const fault of ["mode", "revision", "abort"]) {
  Deno.test(
    "必須 CI の複数の再試行を同じ観測で保存し、直前の変更で両方を見送る " +
      fault,
    async () => {
      const f = setup();
      try {
        acknowledge(f.q);
        eq(await f.sync(), "scheduled");
        const read = f.q.plan.bind(f.q);
        const run = f.q.get(issue)!.expected!;
        const before = JSON.stringify(read(issue, run));
        f.ci.build.attempt++;
        f.ci.test.attempt++;
        let once = false;
        f.q.plan = (...args) => {
          const value = read(...args);
          if (!once) {
            once = true;
            if (fault === "mode") {
              f.q.requestMode("emergency");
              f.q.requestMode("running");
            }
            if (fault === "revision") {
              eq(f.q.observePullRequest(issue, target.pr, "change"), true);
            }
            if (fault === "abort") {
              f.stop.abort();
            }
          }
          return value;
        };
        eq(await f.sync(), "ignored");
        eq(once, true);
        eq(JSON.stringify(read(issue, run)), before);
        f.q.plan = read;
        eq(
          await syncFormalPlan(
            f.q,
            issue,
            f.source,
            new AbortController().signal,
          ),
          "scheduled",
        );
        eq(read(issue, run).checkRuns.build.attempt, f.ci.build.attempt);
        eq(read(issue, run).checkRuns.test.attempt, f.ci.test.attempt);
      } finally {
        f.q.close();
      }
    },
  );
}
Deno.test("必須 CI の片方が既に別の試行なら、片方だけ保存せず履歴も維持する", async () => {
  const f = setup();
  try {
    eq(await f.sync(), "scheduled");
    const run = f.q.get(issue)!.expected!;
    const before = JSON.stringify(f.q.plan(issue, run)),
      rev = f.q.revision(issue);
    const build = {
      name: "build",
      prior: f.ci.build,
      next: { ...f.ci.build, attempt: 4 },
    };
    const test = {
      name: "test",
      prior: { ...f.ci.test, attempt: 2 },
      next: { ...f.ci.test, attempt: 3 },
    };
    for (const changes of [[build, test], [build, build], [test, build]]) {
      eq(f.q.advanceChecks(issue, run, sha, changes), false);
      eq(JSON.stringify(f.q.plan(issue, run)), before);
      eq(f.q.revision(issue), rev);
    }
  } finally {
    f.q.close();
  }
});

Deno.test("必須 CI の2件目の履歴保存に失敗したら計画・承認・通知を一括で戻し、再起動後に両方を更新", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let q = new Queue(path);
  const f = setup(q);
  const db = new DatabaseSync(path);
  try {
    acknowledge(q);
    eq(await f.sync(), "scheduled");
    await f.decide();
    eq(await f.assess(), "review");
    const run = q.get(issue)!.expected!;
    const saved = () =>
      JSON.stringify([
        q.revision(issue),
        q.plan(issue, run),
        q.reviewProof(issue),
        q.outbox.pending(),
      ]);
    const before = saved();
    f.ci.build.attempt++;
    f.ci.test.attempt++;
    db.exec(`CREATE TRIGGER stop_second BEFORE INSERT ON history
 WHEN NEW.event='check-rerun' AND json_extract(NEW.detail,'$.name')='test'
 BEGIN SELECT RAISE(ABORT,'fixture write failure');END`);
    eq(await f.sync(), "unavailable");
    eq(saved(), before);
    q.close();
    q = new Queue(path);
    eq(saved(), before);
    db.exec("DROP TRIGGER stop_second");
    eq(await syncFormalPlan(q, issue, f.source, f.stop.signal), "scheduled");
    eq(q.get(issue)?.stage, "qa");
    eq(q.reviewProof(issue), undefined);
    eq(
      q.outbox.pending().some((o) =>
        o.target === "discord" && o.event === "result"
      ),
      false,
    );
    eq(q.plan(issue, run).checkRuns.build.attempt, f.ci.build.attempt);
    eq(q.plan(issue, run).checkRuns.test.attempt, f.ci.test.attempt);
    eq(await syncFormalPlan(q, issue, f.source, f.stop.signal), "current");
    eq(q.history().filter((h) => h.event === "check-rerun").length, 2);
  } finally {
    db.close();
    q.close();
    Deno.removeSync(path);
  }
});

for (const change of ["repository", "head", "qa", "ci", "legacy", "removed"]) {
  Deno.test(
    "表示名が同じ GitHub の取得元変更でも承認を再利用しない " + change,
    async () => {
      const f = setup();
      const bindings = [f.definition.qa, ...f.definition.checks].map((
        origin,
        i,
      ) => ({
        ...origin,
        repo: REPO,
        issue,
        pr: target.pr,
        sha,
        revision: f.definition.revision,
        check: i ? f.definition.checks[i - 1].name : null,
        repositoryId: 7,
        workflowId: 101 + i,
        headRepositoryId: 9,
      }));
      const configure = (rows: typeof bindings) => {
        const inputs = githubFormalInputs({
          queue: f.q,
          request: () => {
            throw Error("unexpected network");
          },
          directory: ".test",
          maxBytes: 10,
          authority: { ...f.source, pullState: f.source.pullState! },
          bindings: rows,
        });
        // Only change the approved GitHub binding. Keep all synthetic evidence identical.
        f.source.workflowIdentity = inputs.workflowIdentity;
      };
      try {
        if (change !== "legacy") configure(bindings);
        eq(await f.sync(), "scheduled");
        await f.decide();
        eq(await f.assess(), "review");
        if (change !== "legacy") configure(bindings.toReversed());
        eq(await f.sync(), "current");
        eq(await sameFormalReview(f.q, issue, f.sources), true);
        configure(
          bindings.map((b, i) => ({
            ...b,
            repositoryId: change === "repository" ? 10 : b.repositoryId,
            headRepositoryId: change === "head" ? 11 : b.headRepositoryId,
            workflowId:
              (change === "qa" && i === 0 || change === "ci" && i === 2)
                ? 301
                : b.workflowId,
          })),
        );
        if (change === "removed") delete f.source.workflowIdentity;
        eq(await f.sync(), "unavailable");
        eq(f.q.reviewProof(issue), undefined);
        eq(f.q.get(issue)?.stage, "qa");
        f.qa.attempt++;
        eq(await f.sync(), "scheduled");
        eq(await f.assess(), "qa");
        await f.decide();
        eq(await f.assess(), "review");
      } finally {
        f.q.close();
      }
    },
  );
}

Deno.test("QA 設定・変更・実行履歴・結果・目録の期限切れは承認不可、次の巡回でのみ復帰", async () => {
  for (
    const field of ["definition", "change", "runs", "results", "index"] as const
  ) {
    const { q, source, stop, sync, decide } = setup();
    try {
      acknowledge(q);
      await sync();
      await decide();
      const original = source[field];
      let expired = true;
      Object.assign(source, {
        [field]: async (...args: unknown[]) => {
          const value = await Reflect.apply(original, source, args);
          return { ...value, validUntil: Date.now() + (expired ? -1 : 60000) };
        },
      });
      const run = () =>
        reviewFormalPage(
          q,
          { inputs: source, limit: 1, timeoutMs: 3000 },
          stop.signal,
        );
      const report = await run();
      if (report.review !== 0 || q.reviewProof(issue)) {
        throw Error("Expired proof accepted: " + field);
      }
      eq(q.get(issue)?.stage, "qa");
      expired = false;
      eq((await run()).review, 1);
      expired = true;
      eq((await run()).invalidated, 1);
      eq(q.get(issue)?.stage, "qa");
    } finally {
      q.close();
    }
  }
});

Deno.test("QA 目録の期限切れ後に新しい出所を固定せず、保存済み原本も読み出さない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const dir = Deno.makeTempDirSync({ dir: ".test" });
  const f = setup();
  const now = Date.now;
  const until = now() + 5000;
  let expire = false, calls = 0;
  const index = f.source.index;
  f.source.index = async (...args) => {
    const value = await index(...args);
    return value && { ...value, validUntil: until };
  };
  const run = {
    ...f.definition.qa,
    repo: REPO,
    issue,
    pr: target.pr,
    sha,
    revision: f.definition.revision,
    check: null,
    runId: 22,
    attempt: 2,
  };
  try {
    Deno.writeTextFileSync(dir + "/9.zip", "abc");
    const reader = artifactInputs(f, dir, () => {
      calls++;
      if (expire) Date.now = () => until;
      return false;
    });
    const signal = new AbortController().signal;
    Date.now = () => until;
    eq(await reader.index(run, signal), null);
    eq(calls, 0);
    Date.now = now;
    expire = true;
    eq(await reader.index(run, signal), null);
    eq(calls, 1);
    Date.now = now;
    expire = false;
    eq((await reader.index(run, signal))?.validUntil, until);
    eq((await reader.original(run, 9, signal))?.id, 9);
    Date.now = () => until;
    eq(await reader.original(run, 9, signal), null);
  } finally {
    Date.now = now;
    f.q.close();
    Deno.removeSync(dir + "/9.zip");
    Deno.removeSync(dir);
  }
});

Deno.test("正式 QA の単独巡回が承認・GitHub・原本を照合し、必須 CI の片側再実行後に旧レビューを復活させない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const directory = Deno.makeTempDirSync({ dir: ".test" }),
    path = directory + "/q.sqlite",
    file = directory + "/config.json";
  const f = setup(new Queue(path));
  const { q, definition, verify, review } = f;
  try {
    acknowledge(q);
    Deno.writeTextFileSync(directory + "/9.zip", "abc");
    const { repo, issue: ticket, ...d } = definition;
    const bindings = [d.qa, ...d.checks].map(({ authority, workflow }, i) => ({
      repo,
      issue: ticket,
      pr: target.pr,
      sha,
      authority,
      workflow,
      revision: d.revision,
      check: i ? d.checks[i - 1].name : null,
      repositoryId: 7,
      headRepositoryId: 9,
      workflowId: 101 + i,
    }));
    const providers = Object.fromEntries(
      ["plan", "actors", "verification", "review", "results", "index"].map(
        (authority) => [authority, {
          authority,
          origin: "https://" + authority + ".invalid",
        }],
      ),
    );
    const config = {
      directory,
      bindings,
      limit: 2,
      maxAgeMs: 60000,
      maxBytes: 3,
      maxPages: 2,
      readMs: 3000,
      timeoutMs: 10000,
      sources: providers,
    };
    Deno.writeTextFileSync(file, JSON.stringify(config));
    const root = "https://api.github.com/repos/" + REPO;
    const pins = [[22, 2], [31, 3], [49, 1]];
    let invalid = false, delay = false, split = false;
    const commit = "c".repeat(40), mergedAt = "2026-01-01T12:00:00Z";
    let merged = false, allowed = false, correctParents = false;
    const github: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      if (req.method !== "GET" || req.body || !req.url.startsWith(root + "/")) {
        invalid = true;
      }
      const reply = (value: unknown) => Promise.resolve(Response.json(value));
      if (req.url === root + "/git/commits/" + commit) {
        return await reply({
          sha: commit,
          parents: [{ sha: correctParents ? base : "d".repeat(40) }, { sha }],
        });
      }
      if (req.url === root + "/pulls/" + target.pr) {
        return await reply({
          number: target.pr,
          state: "closed",
          draft: false,
          merged: true,
          merged_by: { type: "User", id: 6 },
          merged_at: mergedAt,
          merge_commit_sha: commit,
          base: { ref: "stable", repo: { full_name: REPO } },
          head: { ref: "steward/" + issue, sha, repo: { full_name: REPO } },
        });
      }
      if (req.url === root + "/contents/" + regression + "?ref=" + sha) {
        return await reply({
          type: "file",
          name: "fixture.yaml",
          path: regression,
          encoding: "base64",
          content: "YWJj",
          size: 3,
        });
      }
      if (req.url === root + "/actions/runs/22/artifacts?per_page=100") {
        return await reply({
          total_count: 1,
          artifacts: [{
            id: 9,
            digest,
            size_in_bytes: 3,
            expired: false,
            workflow_run: {
              id: 22,
              head_sha: sha,
              repository_id: 7,
              head_repository_id: 9,
              workflow_id: 101,
              run_attempt: 2,
            },
          }],
        });
      }
      const i = bindings.findIndex((b) =>
        req.url ===
          root + "/actions/workflows/" + b.workflowId + "/runs?head_sha=" +
            sha + "&event=pull_request&per_page=100"
      );
      if (i < 0) throw Error("unexpected GitHub path");
      const [id, run_attempt] = pins[i];
      return await reply({
        total_count: 1,
        workflow_runs: [{
          id,
          run_attempt,
          workflow_id: 101 + i,
          event: "pull_request",
          head_sha: sha,
          status: "completed",
          conclusion: "success",
          repository: { id: 7, full_name: REPO },
          head_repository: { id: 9 },
          pull_requests: [{
            number: target.pr,
            head: { sha, repo: { id: 9 } },
            base: { repo: { id: 7 } },
          }],
        }],
      });
    };
    const nonces = new Set<string>();
    const request = (req: Request) => {
      const url = new URL(req.url), nonce = req.headers.get("X-Steward-Nonce");
      const [kind, first, second] = url.pathname.split("/").slice(4);
      const authority =
        ["change", "definition", "runs", "pull", "merge"].includes(kind)
          ? "plan"
          : kind;
      if (
        req.method !== "GET" || req.body || !nonce || nonces.has(nonce) ||
        url.origin !== providers[authority]?.origin ||
        !url.pathname.startsWith("/v1/qa/" + issue + "/")
      ) invalid = true;
      if (nonce) nonces.add(nonce);
      const observed = Date.now();
      const reply = (value: unknown) =>
        Promise.resolve(
          Response.json({
            repo,
            issue,
            authority,
            nonce,
            observed,
            expires: observed + 60000,
            value,
          }),
        );
      if (kind === "change") {
        return reply({
          pr: target.pr,
          sha,
          base,
          diffDigest: d.diffDigest,
          implementers: ["author"],
        });
      }
      if (kind === "definition") return reply(d);
      if (kind === "merge") {
        return reply({
          userId: 6,
          mergedAt,
          commit,
          pr: target.pr,
          sha,
          branch: "stable",
          allowed,
          reference: "verified-human",
        });
      }
      if (kind === "pull") {
        return reply({
          pr: target.pr,
          sha,
          complete: true,
          status: merged ? "merged" : "clear",
        });
      }
      if (kind === "actors") {
        return reply({
          revision: "one",
          bindings: [
            { role: "implementer", handle: "author", actor: "builder" },
            { role: "verification", handle: "verifier", actor: "qa" },
            { role: "review", handle: "reviewer", actor: "independent" },
          ],
        });
      }
      if (kind === "review") return reply(review);
      if (kind === "verification") return reply(verify);
      const i = kind === "runs" ? Number(first) - 101 : 0;
      const { issue: _issue, repo: _repo, ...ids } = bindings[i];
      const [runId, attempt] = pins[i];
      if (kind === "runs") {
        if (i === 1 && delay) return Promise.reject(Error("unavailable"));
        const page = Number(second);
        return reply({
          ...ids,
          batch: split && page === 2 ? "changed" : "one",
          complete: true,
          page,
          pages: 2,
          executions: [{
            runId,
            attempt: page === 1 ? 1 : attempt,
            status: "passed",
            mode: "enforce",
          }],
        });
      }
      const ref = { ...ids, runId, attempt };
      if (first !== "22" || second !== "2") invalid = true;
      if (kind === "index") {
        return reply({ ...ref, entries: [{ ...artifact, cases }] });
      }
      if (kind === "results") {
        return reply({
          ...ref,
          artifacts: cases.map((c) => ({
            ...artifact,
            ...c,
            runId,
            attempt,
            sha,
            status: "passed",
          })),
        });
      }
      throw Error("unexpected registry path");
    };
    const run = async () => {
      const stop = new AbortController();
      let state = "";
      await watchQueue(
        ["formal", path, "50", file],
        stop.signal,
        (r) => {
          state = r;
          stop.abort();
        },
        github,
        request,
      );
      return state;
    };
    const approve = async () => {
      const inputs = formalConfiguration(file, github, request)(q).inputs;
      const sources = formalSources(q, issue, inputs, f.stop.signal);
      const [change, qa, checks] = await Promise.all([
        sources.change(issue),
        sources.latestQA(issue),
        sources.requiredChecks(issue),
      ]);
      const context = await formalContext(q, issue, { change, qa, checks });
      if (!context) throw Error("missing context");
      verify.context = review.context = context.digest;
    };
    pins[2][1] = 2;
    eq(await run(), "waiting");
    await approve();
    eq(await run(), "processed");
    eq(q.get(issue)?.stage, "review");
    split = true;
    await run();
    eq(q.get(issue)?.stage, "qa");
    split = false;
    await run();
    eq(q.get(issue)?.stage, "review");
    delay = true;
    pins[1][1] = 4;
    await run();
    eq(q.get(issue)?.stage, "qa");
    delay = false;
    pins[1][1] = 3;
    await run();
    eq(q.get(issue)?.stage, "qa");
    pins[1][1] = 4;
    await run();
    eq(q.get(issue)?.stage, "qa");
    await approve();
    await run();
    eq(q.get(issue)?.stage, "review");
    const prior = providers.results.origin;
    providers.results.origin = "https://replacement.invalid";
    Deno.writeTextFileSync(file, JSON.stringify(config));
    await run();
    eq(q.get(issue)?.stage, "qa");
    providers.results.origin = prior;
    Deno.writeTextFileSync(file, JSON.stringify(config));
    await run();
    eq(q.get(issue)?.stage, "review");
    merged = true;
    await run();
    eq(q.get(issue)?.stage, "review");
    eq(q.dashboardJobs()[0].qaWait, "mergeSetup");
    const merge = {
      targetBranch: "stable",
      provider: providers.plan,
      locales: {},
    };
    Deno.writeTextFileSync(file, JSON.stringify({ ...config, merge }));
    await run();
    eq(q.dashboardJobs()[0].qaWait, "mergeLocale");
    merge.locales = { [issue]: "ja" };
    Deno.writeTextFileSync(file, JSON.stringify({ ...config, merge }));
    allowed = true;
    await run();
    eq(q.get(issue)?.stage, "review");
    correctParents = true;
    allowed = false;
    await run();
    eq(q.get(issue)?.stage, "review");
    allowed = true;
    await run();
    eq(q.get(issue)?.stage, "closed");
    await run();
    const closures = q.history().filter((row) => row.event === "closed");
    eq(closures.length, 1);
    const evidence = JSON.parse(String(closures[0].detail));
    eq(evidence.kind, "merged");
    eq(evidence.confirmation.commit, commit);
    eq(evidence.confirmation.authority, "verified-human");
    eq(invalid, false);
  } finally {
    q.close();
    Deno.removeSync(directory, { recursive: true });
  }
});
for (const rerun of [false, true]) {
  Deno.test(
    "承認台帳のページ間に到着したマージ確認と通常の完了を比較 再試行=" + rerun,
    async () => {
      Deno.mkdirSync(".test", { recursive: true });
      const path = Deno.makeTempFileSync({ dir: ".test" });
      const { q, sync, decide, assess } = setup(new Queue(path));
      const peer = new Queue(path);
      try {
        const key = {
          ...workflowBinding,
          issue,
          pr: target.pr,
          workflowId: 101,
          workflow: "synthetic-qa",
          authority: "qa-operator",
          revision: "policy-1",
        };
        eq(peer.observeWorkflowAttempts(key, new Map([[22, 2]])), true);
        eq(await sync(), "scheduled");
        await decide();
        eq(await assess(), "review");
        const confirmation = {
          revision: q.revision(issue),
          modeRevision: q.modeRevision(),
          pr: target.pr,
          run: "22/2",
          commit: "c".repeat(40),
          parents: [base, sha] as [string, string],
          mergedAt: "2026-12-10T00:00:00Z",
          authority: "human" as const,
        };
        if (!rerun) {
          eq(q.finish(issue, sha, "en", confirmation), true);
          eq(q.get(issue)?.stage, "closed");
          return;
        }
        let closed: boolean | undefined;
        const registry = interruptedRegistry(
          () => {
            closed = q.finish(issue, sha, "en", confirmation);
            throw Error("offline");
          },
          key,
          22,
        );
        const history = await githubWorkflowRuns(
          peer,
          () => Promise.reject(Error("offline")),
          [key],
          registry,
        )(key, new AbortController().signal);
        eq(history.complete, false);
        eq(closed, false);
        eq(q.get(issue)?.stage, "review");
        eq(q.dashboardJobs()[0].qaWait, "checks");
      } finally {
        peer.close();
        q.close();
        Deno.removeSync(path);
      }
    },
  );
}
Deno.test("後続の正式巡回が同じ承認を確認した後は古い PR 照会で差し戻し・撤回しない", async () => {
  for (const change of ["error", "conflict", "merged", "plan"] as const) {
    const f = setup(), { q, source, stop } = f;
    const run = (inputs = source) =>
      reviewFormalPage(q, { limit: 1, inputs, timeoutMs: 4000 }, stop.signal);
    const release = Promise.withResolvers<void>(),
      ready = Promise.withResolvers<void>();
    try {
      acknowledge(q);
      eq(await f.sync(), "scheduled");
      await f.decide();
      eq((await run()).review, 1);
      const revision = q.revision(issue);
      const pending = JSON.stringify(q.outbox.pending());
      let reads = 0;
      const old = run({
        ...source,
        async pullState(...args) {
          const state = await source.pullState!(...args);
          if (change === "plan") return state;
          reads++;
          if (change !== "conflict" || reads === 2) {
            ready.resolve();
            await release.promise;
          }
          if (change === "error") throw Error("stale read");
          return change === "merged"
            ? { ...target, complete: true as const, status: "merged" as const }
            : {
              ...target,
              complete: true as const,
              status: "conflict" as const,
              eventId: 98,
            };
        },
        async definition(...args) {
          const prior = await source.definition(...args);
          if (change !== "plan") return prior;
          ready.resolve();
          await release.promise;
          throw Error("stale definition");
        },
      });
      await Promise.race([
        ready.promise,
        old.then(() => {
          throw Error("Missing simulated delay");
        }),
      ]);
      eq((await run()).unchanged, 1);
      eq(q.revision(issue), revision);
      release.resolve();
      eq((await old).stale, 1);
      eq(q.get(issue)?.stage, "review");
      eq(q.revision(issue), revision);
      eq(JSON.stringify(q.outbox.pending()), pending);
    } finally {
      release.resolve();
      q.close();
    }
  }
});
