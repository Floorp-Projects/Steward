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
