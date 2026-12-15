import { DatabaseSync } from "node:sqlite";
import { inspectSnapshot, snapshotDigest } from "./snapshot.ts";
import { Queue } from "./queue.ts";
import { opened } from "./demo.ts";
import { privateAuthority } from "./private_authority.ts";

const settings = {
  origin: "https://private.example.invalid",
  authority: "fixture",
  timeoutMs: 1000,
};
const signal = new AbortController().signal;
function check(v: unknown): asserts v {
  if (!v) throw Error("Private delivery mismatch");
}
function prepare(q: Queue) {
  check(q.receive(opened(101), true, undefined, "security"));
  return q.github.referrals.pending()[0];
}
Deno.test("非公開窓口で受理後に応答が消失しても、再起動後は同じ窓口への照合だけを行う", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let q = new Queue(path);
  try {
    const ref = prepare(q);
    const methods: string[] = [];
    let validated = false;
    const request = async (req: Request) => {
      methods.push(req.method);
      check(
        req.redirect === "error" && req.credentials === "omit" &&
          req.cache === "no-store",
      );
      check(req.url === settings.origin + "/v1/referrals/" + ref.reference);
      if (req.method === "POST") {
        const body = await req.json();
        check(
          Object.keys(body).sort().join() === "authority,id,issue,reference" &&
            body.issue === ref.issue && body.reference === ref.reference &&
            body.authority === settings.authority && body.id === ref.id,
        );
        validated = true;
        throw Error("lost");
      }
      return Response.json({
        ...ref,
        authority: settings.authority,
        outcome: "accepted",
        record: 22,
        recipient: 43,
      });
    };
    const api = privateAuthority({ ...settings, request });
    check(await api.submit(q, ref, signal) === "unconfirmed");
    check(validated);
    q.close();
    q = new Queue(path);
    for (
      const change of [{ authority: "different" }, {
        origin: "https://other.example.invalid",
      }]
    ) {
      check(
        await privateAuthority({ ...settings, ...change, request }).submit(
          q,
          ref,
          signal,
        ) === "held",
      );
    }
    check(
      !q.github.referrals.reconcile(ref.id, {
        authority: "other",
        lookup: () => ({
          ...ref,
          authority: "other",
          outcome: "accepted",
          record: 22,
          recipient: 43,
        }),
      }),
    );
    check(await api.submit(q, ref, signal) === "accepted");
    check(await api.submit(q, ref, signal) === "held");
    check(
      methods.join() === "POST,GET" && q.get(101)?.hold === "security" &&
        q.github.referrals.receipt(101)?.record === 22,
    );
  } finally {
    q.close();
    Deno.removeSync(path);
  }
});
Deno.test("未送信や隔離番号の不一致は照会せず、不確かな受領や緊急停止中の応答は保留", async () => {
  const q = new Queue();
  try {
    const ref = prepare(q);
    const accepted = {
      ...ref,
      authority: settings.authority,
      outcome: "accepted",
      record: 3,
      recipient: 4,
    };
    let response: unknown = null;
    let stop = false;
    const calls: string[] = [];
    const api = privateAuthority({
      ...settings,
      request: (req) => {
        calls.push(req.method);
        if (stop) {
          q.setMode("emergency");
          q.setMode("running");
        }
        return Promise.resolve(Response.json(response));
      },
    });
    check(await api.lookup(q, ref, signal) === "held");
    for (
      const invalid of [{ id: ref.id + 1 }, { issue: 123 }, {
        reference: "0".repeat(32),
      }, { reference: "../other" }]
    ) {
      check(await api.submit(q, { ...ref, ...invalid }, signal) === "held");
    }
    q.setMode("paused");
    check(await api.submit(q, ref, signal) === "held");
    q.setMode("running");
    check(await api.submit(q, ref, AbortSignal.abort()) === "held");
    check(!calls.length);
    check(
      await api.submit(
        q,
        { ...ref, extra: "fixture" } as typeof ref,
        signal,
      ) === "unconfirmed",
    );
    for (
      const change of [
        { record: 0 },
        { recipient: 0 },
        { issue: 102 },
        { authority: "other" },
        { reference: "0".repeat(32) },
        { outcome: "pending" },
        { extra: true },
      ]
    ) {
      response = { ...accepted, ...change };
      check(await api.lookup(q, ref, signal) === "unconfirmed");
    }
    response = accepted;
    stop = true;
    check(
      await api.lookup(q, ref, signal) === "unconfirmed" &&
        !q.github.referrals.receipt(101),
    );
    stop = false;
    check(await api.lookup(q, ref, signal) === "accepted");
    check(calls.join() === "POST" + ",GET".repeat(9));
  } finally {
    q.close();
  }
});
Deno.test("二つのプロセス相当の送信競合は一度だけ書き込み、遅い応答で確定済みの受領者を変更しない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const q = new Queue(path), other = new Queue(path);
  try {
    const ref = prepare(q);
    const wait = Promise.withResolvers<void>();
    const calls: string[] = [];
    const api = privateAuthority({
      ...settings,
      request: async (req) => {
        calls.push(req.method);
        if (req.method === "POST") await wait.promise;
        return Response.json({
          ...ref,
          authority: settings.authority,
          outcome: "accepted",
          record: 3,
          recipient: req.method === "GET" ? 5 : 6,
        });
      },
    });
    const slow = api.submit(q, ref, signal);
    check(await api.submit(other, ref, signal) === "accepted");
    wait.resolve();
    check(
      await slow === "unconfirmed" && calls.join() === "POST,GET" &&
        q.github.referrals.receipt(101)?.recipient === 5,
    );
  } finally {
    q.close();
    other.close();
    Deno.removeSync(path);
  }
});
Deno.test("非公開の受領巡回は送信済みの宛先ごとに分け、先頭の障害と停止後も未確認分だけ照合する", async () => {
  const q = new Queue();
  try {
    for (let i = 1; i <= 6; i++) {
      check(q.receive(opened(i), true, undefined, "security"));
    }
    const refs = q.github.referrals.pending();
    const calls: number[] = [];
    let fail = true, stop = false;
    const request = (r: Request) => {
      if (r.method !== "GET") {
        return Promise.resolve(new Response(null, { status: 202 }));
      }
      const ref = refs.find((x) => r.url.endsWith("/" + x.reference))!;
      calls.push(ref.issue);
      if (fail && ref.issue === 1) throw Error("lost");
      if (stop) q.setMode("emergency");
      return Promise.resolve(
        Response.json({
          ...ref,
          authority: settings.authority,
          outcome: "accepted",
          record: ref.issue,
          recipient: 43,
        }),
      );
    };
    const api = privateAuthority({ ...settings, request });
    const other = privateAuthority({
      ...settings,
      origin: "https://other.example.invalid",
      request,
    });
    for (const ref of refs.slice(0, 5)) {
      await (ref.issue === 2 ? other : api).submit(q, ref, signal);
    }
    const page = await api.review(q, signal, 2);
    check(
      page.accepted === 1 && page.unconfirmed === 1 &&
        page.next?.after === refs[2].id && page.next.through === refs[4].id &&
        calls.join() === "1,3",
    );
    await api.submit(q, refs[5], signal);
    stop = true;
    const paused = await api.review(q, signal, 2, page.next);
    check(
      paused.stopped && paused.next?.after === page.next.after &&
        paused.next.through === page.next.through && calls.join() === "1,3,4",
    );
    stop = false;
    q.setMode("running");
    const resumed = await api.review(q, signal, 3, paused.next);
    check(!resumed.stopped && resumed.next === null && resumed.accepted === 2);
    fail = false;
    check((await api.review(q, signal, 10)).accepted === 2);
    check(
      calls.join() === "1,3,4,4,5,1,6" &&
        q.github.referrals.pending().map((x) => x.issue).join() === "2",
    );
  } finally {
    q.close();
  }
});
for (
  const fault of [
    "DELETE FROM private_dispatches",
    "UPDATE private_dispatches SET origin='https://other.example.invalid'",
    "UPDATE private_referrals SET target=NULL",
  ]
) {
  Deno.test(
    "非公開窓口の保存先に片側欠落・不一致があれば隔離コピーを拒否して再送しない " +
      fault,
    async () => {
      Deno.mkdirSync(".test", { recursive: true });
      const path = Deno.makeTempFileSync({ dir: ".test" });
      let q: Queue | undefined = new Queue(path);
      let calls = 0;
      try {
        const ref = prepare(q);
        const request = () => {
          calls++;
          return Promise.resolve(new Response(null, { status: 202 }));
        };
        const api = privateAuthority({ ...settings, request });
        check(await api.submit(q, ref, signal) === "unconfirmed");
        q.close();
        q = undefined;
        check(inspectSnapshot(path, snapshotDigest(path)));
        const db = new DatabaseSync(path);
        try {
          db.exec(fault);
        } finally {
          db.close();
        }
        check(!inspectSnapshot(path, snapshotDigest(path)));
        q = new Queue(path);
        check(await api.submit(q, ref, signal) === "held");
        const other = privateAuthority({
          ...settings,
          origin: "https://other.example.invalid",
          request,
        });
        check(await other.submit(q, ref, signal) === "held" && calls === 1);
      } finally {
        q?.close();
        Deno.removeSync(path);
      }
    },
  );
}
Deno.test("旧版の予約を初回移行で固定し、現行版の再起動では消失した控えを自動補完しない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let q: Queue | undefined = new Queue(path);
  try {
    const ref = prepare(q);
    const methods: string[] = [];
    const api = privateAuthority({
      ...settings,
      request: (r) => {
        methods.push(r.method);
        return Promise.resolve(new Response(null, { status: 202 }));
      },
    });
    check(await api.submit(q, ref, signal) === "unconfirmed");
    q.close();
    q = undefined;
    const db = new DatabaseSync(path);
    try {
      db.exec(
        "DROP TRIGGER private_dispatch_target; ALTER TABLE private_referrals DROP COLUMN target",
      );
    } finally {
      db.close();
    }
    check(!inspectSnapshot(path, snapshotDigest(path)));
    q = new Queue(path);
    check(
      await api.submit(q, ref, signal) === "unconfirmed" &&
        methods.join() === "POST,GET",
    );
    q.close();
    q = undefined;
    check(inspectSnapshot(path, snapshotDigest(path)));
  } finally {
    q?.close();
    Deno.removeSync(path);
  }
});
