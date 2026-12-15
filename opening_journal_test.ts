import { DatabaseSync } from "node:sqlite";
import { Queue, REPO } from "./queue.ts";
import { reviewOpenings } from "./github_openings.ts";
import { openingJournal } from "./opening_journal.ts";

const updatedAt = "2026-12-15T15:12:03Z";
const subject = {
  repo: REPO,
  issue: 42,
  revision: 1,
  state: "open",
  assigned: false,
  author: "User",
  updatedAt,
} as const;
const ref = { reservation: crypto.randomUUID(), step: 1 };
const signal = new AbortController().signal;
function fixture(body = "synthetic") {
  return Response.json({
    number: 42,
    repository_url: "https://api.github.com/repos/" + REPO,
    state: "open",
    updated_at: updatedAt,
    user: { type: "User", id: 54 },
    assignees: [],
    title: "fixture",
    body,
  });
}
function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Classification mismatch");
}
Deno.test("Opening journal binds two independent reads to the same record and queues exactly once", async () => {
  const db = new DatabaseSync(":memory:"), q = new Queue();
  try {
    let reads = 0;
    const reviewer = openingJournal(db, "test", () => {
      reads++;
      return Promise.resolve(fixture());
    }, () => Promise.resolve("normal"));
    const options = {
      ...reviewer,
      request: () => Promise.resolve(fixture()),
      limit: 1,
      timeoutMs: 3000,
    };
    q.github.observe({ ...subject, action: "opened", delivery: "fixture-42" });
    check((await reviewOpenings(q, options, signal)).queued === 1);
    check((await reviewOpenings(q, options, signal)).queued === 0);
    check(q.claimCandidate()?.issue === 42 && reads === 2);
  } finally {
    q.close();
    db.close();
  }
});
Deno.test("Restart can recover only original decision despite same-second edit or reused reference", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    const first = openingJournal(
      db,
      "test",
      () => Promise.resolve(fixture()),
      () => Promise.resolve("normal"),
    );
    const result = await first.classify(subject, signal, ref);
    check(result?.verdict === "normal");
    const second = openingJournal(
      db,
      "test",
      () => Promise.resolve(fixture("changed")),
      () => Promise.resolve("normal"),
    );
    let conflict = false;
    try {
      await second.classify(subject, signal, ref);
    } catch {
      conflict = true;
    }
    check(conflict);
    const read = await second.lookup!(subject, signal, ref);
    check(
      read?.state === "decided" && read.decision.record === result.record &&
        read.decision.contentDigest === result.contentDigest,
    );
    check(
      await second.lookup!({ ...subject, issue: 43 }, signal, ref) === null,
    );
    check(await second.lookup!(subject, signal, { ...ref, step: 2 }) === null);
  } finally {
    db.close();
  }
});
Deno.test("Unmatched current report or aborted review creates no receipt", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    const stop = new AbortController();
    const journal = openingJournal(
      db,
      "test",
      () => Promise.resolve(fixture()),
      () => {
        stop.abort();
        return Promise.resolve("normal");
      },
    );
    check(
      await journal.classify({ ...subject, assigned: true }, signal, ref) ===
        null,
    );
    check(
      await journal.classify(
        { ...subject, updatedAt: "2026-12-15T15:12:04Z" },
        signal,
        ref,
      ) === null,
    );
    try {
      await journal.classify(subject, stop.signal, ref);
    } catch {
      check(stop.signal.aborted);
    }
    check(
      stop.signal.aborted &&
        await journal.lookup!(subject, signal, ref) === null,
    );
  } finally {
    db.close();
  }
});
