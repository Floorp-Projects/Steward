import { contractProvider } from "./contract_provider.ts";
import { ContractQuota } from "./contract_quota.ts";
import { Queue } from "./queue.ts";
function check(v: unknown): asserts v {
  if (!v) throw Error("Unexpected contract response");
}
const settings = {
  contract: "synthetic-id",
  unit: "synthetic-unit",
  maxAgeMs: 30000,
  timeoutMs: 1500,
  origin: "https://quota.example.invalid",
};
const signal = new AbortController().signal;
function entry(req: Request) {
  const asOf = Date.now();
  return {
    contract: settings.contract,
    unit: settings.unit,
    nonce: req.headers.get("X-Steward-Nonce"),
    asOf,
    expires: asOf + 60000,
    active: true,
    paidFallback: false,
    remaining: 1,
  };
}
Deno.test("契約照会は読み取り専用で毎回別の照合値を送り、応答の再利用と未承認の追加課金を拒否", async () => {
  const seen: string[] = [];
  const q = new Queue();
  let mode = "ok";
  const provider = contractProvider({
    ...settings,
    request: (req) => {
      check(
        req.method === "GET" &&
          req.url === settings.origin + "/v1/entitlement" && !req.body &&
          req.redirect === "error" && req.cache === "no-store" &&
          req.credentials === "omit",
      );
      check(
        [...req.headers.keys()].sort().join() ===
          "accept,accept-encoding,x-steward-nonce",
      );
      const e = entry(req);
      check(e.nonce && !seen.includes(e.nonce));
      seen.push(e.nonce);
      return Promise.resolve(
        Response.json({
          ...e,
          nonce: mode === "replay" ? seen[0] : e.nonce,
          paidFallback: mode === "paid",
        }),
      );
    },
  });
  try {
    const gate = new ContractQuota(provider, q.contracts);
    check(await gate.refresh(signal) && gate.available());
    mode = "replay";
    check(!await gate.refresh(signal) && !gate.available());
    mode = "paid";
    check(!await gate.refresh(signal) && !gate.available());
    check(
      q.contracts.report(settings)?.outcome === "paid" && seen.length === 3,
    );
  } finally {
    q.close();
  }
});
Deno.test("契約不一致、応答項目の過不足、不正な残量、転送、本文上限を確認して利用を拒否", async () => {
  const cases: ((req: Request) => Response)[] = [
    ...[
      { contract: "different" },
      { unit: "other" },
      { active: 1 },
      { paidFallback: undefined },
      { nonce: "other" },
      { remaining: "1" },
      { remaining: null },
      { asOf: null },
      { expires: 1.5 },
      { extra: 1 },
    ].map((p) => (req: Request) => Response.json({ ...entry(req), ...p })),
    () =>
      new Response(null, {
        status: 307,
        headers: { location: "https://elsewhere.invalid" },
      }),
    (req) =>
      new Response(" ".repeat(8192) + JSON.stringify(entry(req)), {
        headers: { "content-type": "application/json" },
      }),
  ];
  for (const invalid of cases) {
    const p = contractProvider({
      ...settings,
      request: (req) => Promise.resolve(invalid(req)),
    });
    check(await p.read(crypto.randomUUID(), signal) === null);
  }
});
Deno.test("契約元が応答しなくても期限で保留し、遅着分を破棄して次の照会で再確認", async () => {
  for (const headers of [false, true]) {
    const delayed = Promise.withResolvers<Response>();
    let cancelled = false, first = true;
    const body = new Response(
      new ReadableStream({
        cancel() {
          cancelled = true;
        },
      }),
      { headers: { "content-type": "application/json" } },
    );
    const gate = new ContractQuota(
      contractProvider({
        ...settings,
        timeoutMs: 120,
        request: (req) => {
          if (!first) return Promise.resolve(Response.json(entry(req)));
          first = false;
          return headers ? Promise.resolve(body) : delayed.promise;
        },
      }),
    );
    check(!await gate.refresh(signal) && !gate.available());
    if (!headers) delayed.resolve(body);
    await new Promise((resolve) => setTimeout(resolve, 0));
    check(cancelled && await gate.refresh(signal));
  }
});
Deno.test("先行照会で届いた同時刻以降の枠切れと短い期限は採用し、古い失効では現在の許可を取り消さない", async () => {
  for (const mode of ["older", "same", "newer", "shorter", "longer"]) {
    const q = new Queue();
    try {
      const at = Date.now() - 1000;
      const first = Promise.withResolvers<Response>();
      let delayed!: Request, reads = 0;
      const gate = new ContractQuota(
        contractProvider({
          ...settings,
          request: (req) => {
            if (++reads === 1) {
              delayed = req;
              return first.promise;
            }
            return Promise.resolve(
              Response.json({ ...entry(req), asOf: at, expires: at + 12000 }),
            );
          },
        }),
        q.contracts,
      );
      const pending = gate.refresh(signal);
      check(await gate.refresh(signal));
      const shortened = mode === "shorter";
      first.resolve(
        Response.json({
          ...entry(delayed),
          asOf: at + (mode === "older" ? -1 : mode === "newer" ? 1 : 0),
          remaining: shortened || mode === "longer" ? 1 : 0,
          expires: at + (shortened ? 4000 : 18000),
        }),
      );
      check(!await pending);
      check(
        gate.available() ===
          (mode === "older" || shortened || mode === "longer"),
      );
      const report = q.contracts.report(settings);
      if (mode === "same" || mode === "newer") {
        check(report?.outcome === "exhausted" && !await gate.refresh(signal));
      } else check(report?.expires === at + (shortened ? 4000 : 12000));
    } finally {
      q.close();
    }
  }
});
Deno.test("照会中断と照会失敗を最終観測から分離し、遅い旧応答で警告を消さない", async () => {
  const q = new Queue();
  const status = () => q.contracts.readStatus(settings)?.state;
  const hung = new ContractQuota({
    ...settings,
    read: () => new Promise(() => {}),
  }, q.contracts);
  const ac = new AbortController();
  try {
    const interrupted = hung.refresh(ac.signal);
    check(status() === "pending" && !q.contracts.report(settings));
    ac.abort();
    check(!await interrupted && status() === "failed");
    const delay = Promise.withResolvers<void>();
    const gate = (slow = false) =>
      new ContractQuota(
        contractProvider({
          ...settings,
          request: async (req) => {
            if (slow) await delay.promise;
            return Response.json(entry(req));
          },
        }),
        q.contracts,
      );
    check(await gate().refresh(signal) && !status());
    const older = gate(true).refresh(signal);
    const bad = new ContractQuota({
      ...settings,
      read: () => Promise.reject(Error("synthetic")),
    }, q.contracts);
    check(!await bad.refresh(signal) && status() === "failed");
    check(!q.contracts.readStatus({ ...settings, unit: "other" }));
    delay.resolve();
    await older;
    check(
      status() === "failed" &&
        q.contracts.report(settings)?.outcome === "positive",
    );
    check(await gate().refresh(signal) && !status());
  } finally {
    q.close();
  }
});
Deno.test("同じ観測時刻の枠切れを再確認した場合は照会障害として扱わない", async () => {
  const q = new Queue();
  const asOf = Date.now() - 20;
  try {
    const gate = new ContractQuota(
      contractProvider({
        ...settings,
        request: (req) =>
          Promise.resolve(Response.json({ ...entry(req), asOf, remaining: 0 })),
      }),
      q.contracts,
    );
    for (let i = 0; i < 2; i++) {
      check(!await gate.refresh(signal));
      check(
        !q.contracts.readStatus(settings) &&
          q.contracts.report(settings)?.outcome === "exhausted",
      );
    }
  } finally {
    q.close();
  }
});

Deno.test("別接続の最新照会失敗後は旧許可も遅着した残量も使わず、再照会中と復旧後に復活させない", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const a = new Queue(path), b = new Queue(path);
  const at = Date.now() - 500;
  const gate = (
    q: Queue,
    delay?: Promise<void>,
    contract = settings.contract,
  ) =>
    new ContractQuota({
      ...settings,
      contract,
      read: async (nonce) => {
        await delay;
        return {
          nonce,
          unit: settings.unit,
          contract,
          active: true,
          paidFallback: false,
          remaining: 1,
          asOf: at,
          expires: at + 30000,
        };
      },
    }, q.contracts);
  try {
    const live = gate(a),
      dormant = gate(a),
      other = gate(a, undefined, "other");
    check(await dormant.refresh(signal));
    check(await live.refresh(signal) && await other.refresh(signal));
    const wait = Promise.withResolvers<void>(), old = gate(a, wait.promise);
    const pending = old.refresh(signal);
    const fail = new ContractQuota({
      ...settings,
      read: () => Promise.resolve(null),
    }, b.contracts);
    check(!await fail.refresh(signal));
    wait.resolve();
    check(!await pending && !old.available());
    check(!live.available() && other.available());
    check(a.contracts.readStatus(settings)?.state === "failed");
    const next = Promise.withResolvers<void>(), fresh = gate(b, next.promise);
    const recovery = fresh.refresh(signal);
    check(!live.available() && !old.available());
    next.resolve();
    check(await recovery && fresh.available());
    check(!dormant.available());
    check(!live.available() && !old.available() && other.available());
    check(await live.refresh(signal));
  } finally {
    a.close();
    b.close();
    Deno.removeSync(path);
  }
});
