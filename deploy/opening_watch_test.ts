import { DatabaseSync } from "node:sqlite";
import { Queue, REPO } from "../queue.ts";
import { observe } from "./opening_watch.ts";
const at = "2026-12-16T07:24:00Z";
function check(v: unknown) {
  if (!v) throw Error("Unexpected observations");
}
function trial() {
  const db = new DatabaseSync(":memory:"),
    ledger = new DatabaseSync(":memory:"),
    q = new Queue(db);
  db.exec(`CREATE TABLE receiver_identity(repo TEXT,installation INTEGER);
 INSERT INTO receiver_identity VALUES('Floorp-Projects/Floorp',7);
 INSERT INTO github_intake(issue,revision,action,updatedAt,state,assigned,tracked,pending)
 VALUES(42,1,'opened','${at}','open',0,1,1);
 INSERT INTO deliveries VALUES('test',42);`);
  db.prepare("INSERT INTO webhook_receipts VALUES('test',?)").run(
    "a".repeat(64),
  );
  return {
    db,
    ledger,
    run: (request: typeof fetch, since = at) =>
      observe(db, ledger, 7, since, request, new AbortController().signal),
    [Symbol.dispose]() {
      ledger.close();
      q.close();
    },
  };
}
function reply(body = "private text") {
  return Promise.resolve(
    Response.json({
      number: 42,
      state: "open",
      repository_url: "https://api.github.com/repos/" + REPO,
      updated_at: at,
      user: { type: "User", id: 23 },
      assignees: [],
      title: "example",
      body,
    }),
  );
}
Deno.test("Automatic observations ignore old issues, deduplicate and invalidate upon closure", async () => {
  using t = trial();
  let reads = 0;
  const request = () => {
    reads++;
    return reply();
  };
  check(
    (await t.run(request, "2026-12-16T07:24:01Z")).review === 0 && reads === 0,
  );
  check((await t.run(request)).review === 1 && reads === 2);
  check((await t.run(request)).review === 0 && reads === 2);
  check(
    !JSON.stringify(t.ledger.prepare("SELECT * FROM observations").all())
      .includes("private text"),
  );
  t.db.exec("UPDATE github_intake SET state='closed'");
  check((await t.run(request)).superseded === 1 && reads === 2);
  check(!t.db.prepare("SELECT 1 FROM jobs").get());
});
Deno.test("Same-second edits, pause, changes during lookup and unavailable origin fail closed", async () => {
  using a = trial();
  let calls = 0;
  check((await a.run(() => reply(String(calls++)))).held === 1);
  using b = trial();
  b.db.exec("UPDATE settings SET mode='emergency'");
  check(
    (await b.run(() => {
      throw Error();
    })).failed === 0,
  );
  using c = trial();
  check(
    (await c.run(() => {
      c.db.exec("UPDATE github_intake SET assigned=1");
      return reply();
    })).review === 0,
  );
  using d = trial();
  check(
    (await d.run(() => Promise.resolve(new Response(null, { status: 503 }))))
      .failed === 1,
  );
  check((await d.run(() => reply())).review === 0);
  d.ledger.exec("UPDATE attempts SET retry=0");
  check((await d.run(() => reply())).review === 1);
});
