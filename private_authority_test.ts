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
Deno.test("非公開受領の専用監視は再起動後に次の未確認分から照合し、失敗分を次の巡回で再確認する", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let q: Queue | undefined = new Queue(path);
  try {
    for (const id of [1, 2, 3, 4]) {
      check(q.receive(opened(id), true, undefined, "security"));
    }
    const refs = q.github.referrals.pending();
    let fail = true;
    const calls: string[] = [];
    const api = privateAuthority({
      ...settings,
      request: (req) => {
        const ref = refs.find((r) => req.url.endsWith("/" + r.reference))!;
        calls.push(req.method + "-" + ref.issue);
        if (req.method === "POST" || fail && ref.issue === 1) {
          return Promise.resolve(new Response(null, { status: 202 }));
        }
        return Promise.resolve(
          Response.json({
            ...ref,
            authority: settings.authority,
            outcome: "accepted",
            recipient: 10,
            record: ref.issue,
          }),
        );
      },
    });
    for (const ref of refs.slice(0, 3)) {
      check(await api.submit(q, ref, signal) === "unconfirmed");
    }
    const states: string[] = [];
    const once = async (queue: Queue) => {
      const stop = new AbortController();
      await api.monitor(queue, {
        limit: 1,
        intervalMs: 10,
        record: (state) => {
          states.push(state);
          stop.abort();
        },
      }, stop.signal);
    };
    await once(q);
    q.close();
    q = undefined;
    q = new Queue(path);
    q.setMode("paused");
    await once(q);
    q.setMode("running");
    await once(q);
    fail = false;
    await once(q);
    await once(q);
    await once(q);
    check(
      states.join() === "waiting,suspended,processed,processed,processed,idle",
    );
    check(calls.join() === "POST-1,POST-2,POST-3,GET-1,GET-2,GET-3,GET-1");
    check(q.github.referrals.pending().map((r) => r.issue).join() === "4");
  } finally {
    q?.close();
    Deno.removeSync(path);
  }
});
Deno.test("非公開照会の遅着と停止・再開で別監視の保存位置を巻き戻さず、報告障害後も続ける", async () => {
  const q = new Queue();
  const slow = Promise.withResolvers<void>();
  let calls = 0;
  const lookup = async (r: Request) => {
    if (r.method === "GET" && ++calls === 1) await slow.promise;
    return new Response(null, { status: 202 });
  };
  const api = privateAuthority({ ...settings, request: lookup });
  const one = new AbortController(), two = new AbortController();
  try {
    for (const id of [1, 2, 3]) {
      check(q.receive(opened(id), true, undefined, "security"));
    }
    const ledger = q.github.referrals;
    for (const ref of ledger.pending()) {
      check(await api.submit(q, ref, signal) === "unconfirmed");
    }
    const position = () => ledger.cursor(settings.authority, settings.origin);
    const late = api.monitor(q, {
      intervalMs: 2,
      limit: 1,
      record: () => one.abort(),
    }, one.signal);
    let reports = 0;
    await api.monitor(q, {
      intervalMs: 2,
      limit: 1,
      record: () => {
        if (++reports === 1) throw Error("fixture sink unavailable");
        two.abort();
      },
    }, two.signal);
    check(position().position?.after === 2 && position().revision === 2);
    slow.resolve();
    await late;
    check(position().revision === 2 && position().position?.after === 2);
    const mode = q.modeRevision();
    q.setMode("emergency");
    q.setMode("running");
    check(!ledger.advance(settings.authority, settings.origin, mode, 2, null));
    check(position().revision === 2 && position().position?.after === 2);
  } finally {
    slow.resolve();
    one.abort();
    two.abort();
    q.close();
  }
});
Deno.test("非公開の巡回位置取得中に停止と再開が重なれば同じ巡回から照会しない", async () => {
  const q = new Queue();
  const stop = new AbortController();
  const methods: string[] = [];
  try {
    const ref = prepare(q);
    const api = privateAuthority({
      ...settings,
      request: (req) => {
        methods.push(req.method);
        return Promise.resolve(new Response(null, { status: 202 }));
      },
    });
    await api.submit(q, ref, signal);
    const ledger = q.github.referrals, read = ledger.cursor.bind(ledger);
    ledger.cursor = (...args) => {
      const result = read(...args);
      q.setMode("emergency");
      q.setMode("running");
      return result;
    };
    let outcome = "";
    await api.monitor(q, {
      intervalMs: 10,
      limit: 1,
      record: (s) => {
        outcome = s;
        stop.abort();
      },
    }, stop.signal);
    check(outcome === "suspended" && methods.join() === "POST");
  } finally {
    q.close();
  }
});
