import { openReceiver } from "./receiver_store.ts";
import { snapshotDigest } from "./snapshot_digest.ts";
import config from "./deno.json" with { type: "json" };
import { DatabaseSync } from "node:sqlite";
import { REPO } from "./queue.ts";

// Exercise the release entry point in a fresh directory. Never inherit live
// settings or issue HTTP requests before this child confirms its own bind.
let url = "";
const issue = 900001;
function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Unexpected receiver state");
}
async function prepare(
  dir: string,
  mode: "new" | "adopt" | "status" | "checkpoint",
  success: boolean,
  deliveries?: number,
) {
  const args = config
    .tasks[
      mode === "status" || mode === "checkpoint"
        ? `receiver-${mode}` as const
        : "receiver-init"
    ].split(" ");
  if (mode === "status" || mode === "checkpoint") check(args.pop() === mode);
  check(args.shift() === "deno" && args.pop() === "receiver_store.ts");
  const result = await new Deno.Command("deno", {
    cwd: dir,
    clearEnv: true,
    stdin: "null",
    args: [...args, import.meta.resolve("./receiver_store.ts"), mode],
    env: { DENO_NO_UPDATE_CHECK: "1", STEWARD_INSTALLATION_ID: "7" },
  }).output();
  check(result.success === success);
  if (success && mode === "checkpoint") {
    const digest = new TextDecoder().decode(result.stdout).trim();
    check(/^sha256:[a-f0-9]{64}$/.test(digest));
    return digest;
  }
  if (success && mode === "status") {
    const actual = new TextDecoder().decode(result.stdout).trim();
    check(
      actual ===
        JSON.stringify({
          deliveries,
          pending: deliveries ? 1 : 0,
          jobs: 0,
          operations: 0,
        }),
    );
  }
}
async function readOnlyReport(
  dir: string,
  mode: "audit" | "verify-inventory" | "compare-inventory" | "verify-reviewed",
  text: string,
  checkpoint?: string,
) {
  const args = config.tasks[`receiver-${mode}` as const].split(" ");
  check(
    args.shift() === "deno" && args.pop() === mode &&
      args.pop() === "receiver_store.ts",
  );
  check(
    args.includes("--deny-net") &&
      args.includes("--allow-env=STEWARD_INSTALLATION_ID") &&
      !args.some((x) => x.startsWith("--allow-write")),
  );
  const child = new Deno.Command("deno", {
    cwd: dir,
    clearEnv: true,
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
    args: [
      ...args,
      import.meta.resolve("./receiver_store.ts"),
      mode,
      ...(checkpoint ? [checkpoint] : []),
    ],
    env: { DENO_NO_UPDATE_CHECK: "1", STEWARD_INSTALLATION_ID: "7" },
  }).spawn();
  const writer = child.stdin.getWriter();
  if (text) await writer.write(new TextEncoder().encode(text));
  await writer.close();
  return await child.output();
}
async function audit(dir: string, digest: string, code: 0 | 1 | 2) {
  const r = await readOnlyReport(
    dir,
    "audit",
    JSON.stringify({
      repo: REPO,
      installation: 7,
      expected: code === 1 ? [] : [{
        delivery: "synthetic-2",
        issue,
        digest: code === 2 ? null : digest,
      }],
    }),
  );
  check(
    r.code === code &&
      new TextDecoder().decode(r.stdout).trim() ===
        (code === 1 ? "" : JSON.stringify({
          matched: code === 0 ? 1 : 0,
          idOnly: code === 2 ? [1] : [],
          missing: [],
          conflict: [],
        })),
  );
}
async function launch(
  dir: string,
  secret: string,
  exercise: (() => Promise<void>) | null,
  installation = "7",
  restore?: string,
  inventory?: string,
  reviewed = false,
) {
  const task = reviewed
    ? "receiver-restore-reviewed"
    : inventory !== undefined
    ? "receiver-restore-inventory"
    : restore === undefined
    ? "receive"
    : "receiver-restore";
  const args = config.tasks[task].split(" ");
  const extra = restore ? [restore] : [];
  if (restore !== undefined) {
    const flag = reviewed
      ? "--restore-reviewed"
      : inventory === undefined
      ? "--restore"
      : "--restore-inventory";
    check(args.pop() === flag);
    extra.unshift(flag);
  }
  check(args.shift() === "deno" && args.pop() === "github.ts");
  const index = args.indexOf("--allow-net=127.0.0.1:8788");
  check(index >= 0);
  args[index] = "--allow-net=127.0.0.1:0";
  const child = new Deno.Command("deno", {
    args: [
      ...args,
      import.meta.resolve("./github.ts"),
      ...extra,
      "--ephemeral-port",
    ],
    cwd: dir,
    clearEnv: true,
    env: {
      // Windows needs the system directory for the loopback provider.
      ...(Deno.build.os === "windows"
        ? { SystemRoot: Deno.env.get("SystemRoot")! }
        : {}),
      DENO_NO_UPDATE_CHECK: "1",
      STEWARD_INSTALLATION_ID: installation,
      STEWARD_WEBHOOK_SECRET: secret,
    },
    stdin: inventory === undefined ? "null" : "piped",
    stdout: "piped",
    stderr: exercise ? "inherit" : "null",
  }).spawn();
  const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
  let exited = false;
  const finished = child.status.then(() => {
    exited = true;
  });
  function stop() {
    if (!exited) {
      try {
        child.kill("SIGKILL");
      } catch { /* already stopped */ }
    }
  }
  const timer = setTimeout(stop, 15000);
  try {
    if (inventory !== undefined) {
      const writer = child.stdin.getWriter();
      await writer.write(new TextEncoder().encode(inventory));
      await writer.close();
    }
    let text = "";
    while (!text.includes("\n")) {
      const r = await reader.read();
      if (r.done) {
        if (!exercise && (await child.status).code === 1 && !text) return;
        throw Error("Receiver did not start; check local port availability");
      }
      text += r.value;
    }
    const port =
      /^Steward receiver listening on 127[.]0[.]0[.]1:([1-9][0-9]{0,4})$/.exec(
        text.trim(),
      )?.[1];
    check(port && Number(port) <= 65535);
    url = "http://127.0.0.1:" + port;
    check(exercise);
    await exercise();
    check(!exited);
  } finally {
    clearTimeout(timer);
    stop();
    await finished;
    await reader.cancel();
  }
}
async function send(path: string, status: number, init?: RequestInit) {
  const r = await fetch(url + path, {
    ...init,
    redirect: "error",
    credentials: "omit",
    signal: AbortSignal.timeout(6000),
  });
  await r.body?.cancel();
  if (r.status !== status) {
    throw Error("Expected " + status + " got " + r.status);
  }
}
function inspect(path: string, revision: number) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    check(db.prepare("PRAGMA integrity_check").get()?.integrity_check === "ok");
    if (revision === 2) {
      check(
        db.prepare(
          "SELECT 1 FROM intake_observation WHERE id=1 AND conflicted IS NOT NULL AND conflicted<=rejected",
        ).get(),
      );
    }
    const rows = db.prepare("SELECT issue,revision,pending FROM github_intake")
      .all();
    check(
      rows.length === 1 && rows[0].issue === issue &&
        rows[0].revision === revision && rows[0].pending === 1,
    );
    check(
      !db.prepare(
        "SELECT 1 FROM jobs UNION ALL SELECT 1 FROM operations LIMIT 1",
      ).get(),
    );
  } finally {
    db.close();
  }
}
// The signed delivery is intact but its outstanding classification is
// gone. Even a matching copy digest must not start a second receiver.
async function missingOpening(path: string, secret: string, delivery: string) {
  const dir = Deno.makeTempDirSync({ dir: ".test" });
  const copy = dir + "/steward.sqlite";
  try {
    Deno.copyFileSync(path, copy);
    const earlier = snapshotDigest(copy);
    let evidence = "";
    const q = openReceiver(copy, 7);
    try {
      const opening = q.github.openings(1)[0];
      check(opening?.issue === issue);
      const claims = q.github.openingClaims, mode = q.modeRevision();
      const id = claims.reserve(
        opening,
        "synthetic-review",
        mode,
        Date.now() + 60000,
      );
      check(id);
      const ref = claims.begin({ ...opening, author: "User" }, id, mode);
      check(ref);
      evidence = [
        JSON.stringify({ repo: REPO, installation: 7, holds: 1 }),
        JSON.stringify({
          issue,
          revision: opening.revision,
          author: "User",
          updatedAt: opening.updatedAt,
          assigned: opening.assigned,
          ...ref,
          phase: "checking",
          authority: "synthetic-review",
        }),
        delivery,
      ].join("\n");
    } finally {
      q.close();
    }
    await prepare(dir, "status", true, 1);
    // The original receiver is stopped at the same delivery, before the
    // classification. This is a genuine older image, not a damaged one.
    const older = Deno.makeTempDirSync({ dir: ".test" });
    const prior = older + "/steward.sqlite";
    try {
      Deno.copyFileSync(path, prior);
      check(snapshotDigest(prior) === earlier);
      const empty = JSON.stringify({ repo: REPO, installation: 7, holds: 0 }) +
        "\n" + delivery;
      check(
        (await readOnlyReport(older, "verify-reviewed", empty, earlier))
          .success,
      );
      await launch(older, secret, null, "7", earlier, evidence, true);
      check(snapshotDigest(prior) === earlier);
    } finally {
      cleanup(prior, older);
    }
    const saved = snapshotDigest(copy);
    const ok = await readOnlyReport(dir, "verify-reviewed", evidence, saved);
    check(
      ok.success &&
        new TextDecoder().decode(ok.stdout).trim() ===
          "Receiver deliveries and opening holds verified",
    );
    await launch(dir, secret, null, "7", saved, delivery, true);
    await launch(
      dir,
      secret,
      async () => await send("/readyz", 204),
      "7",
      saved,
      evidence,
      true,
    );
    const db = new DatabaseSync(copy);
    try {
      check(
        db.prepare("DELETE FROM github_opening_claims").run().changes === 1,
      );
    } finally {
      db.close();
    }
    const hash = snapshotDigest(copy);
    await prepare(dir, "status", false);
    await launch(dir, secret, null);
    await launch(dir, secret, null, "7", hash);
    check(snapshotDigest(copy) === hash);
    const damage = new DatabaseSync(copy);
    try {
      check(
        damage.prepare("DELETE FROM github_opening_guards").run().changes === 1,
      );
    } finally {
      damage.close();
    }
    const stale = snapshotDigest(copy);
    check(
      (await readOnlyReport(dir, "verify-inventory", delivery, stale)).success,
    );
    const denied = await readOnlyReport(
      dir,
      "verify-reviewed",
      evidence,
      stale,
    );
    check(
      denied.code === 1 && !denied.stdout.length &&
        !new TextDecoder().decode(denied.stderr).includes("synthetic"),
    );
    await launch(dir, secret, null, "7", stale, evidence, true);
    check(snapshotDigest(copy) === stale);
  } finally {
    cleanup(copy, dir);
  }
}
async function smoke() {
  Deno.mkdirSync(".test", { recursive: true });
  const dir = Deno.makeTempDirSync({ dir: ".test" }),
    path = dir + "/steward.sqlite";
  const secret = crypto.randomUUID();
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  let expectedDigest = "";
  const receipts: { delivery: string; issue: number; digest: string }[] = [];
  const post = async (action: string, second: number, status: number) => {
    const body = new TextEncoder().encode(
      JSON.stringify({
        action,
        installation: { id: 7 },
        repository: { full_name: REPO },
        issue: {
          number: issue,
          state: "open",
          updated_at: "2026-12-10T12:00:0" + second + "Z",
          assignees: [],
        },
      }),
    );
    if (status === 202 || status === 503) {
      const prefix = new TextEncoder().encode("issues\0");
      expectedDigest = new Uint8Array(
        await crypto.subtle.digest(
          "SHA-256",
          new Uint8Array([...prefix, ...body]),
        ),
      ).toHex();
      const prior = receipts.find((r) => r.delivery === "synthetic-" + second);
      if (prior) check(prior.digest === expectedDigest);
      else {receipts.push({
          delivery: "synthetic-" + second,
          issue,
          digest: expectedDigest,
        });}
    }
    const signature = new Uint8Array(
      await crypto.subtle.sign("HMAC", key, body),
    ).toHex();
    await send("/hooks/github", status, {
      method: "POST",
      body,
      headers: {
        "content-type": "application/json",
        "x-github-event": "issues",
        "x-github-delivery": "synthetic-" + second,
        "x-hub-signature-256": "sha256=" + signature,
      },
    });
  };
  try {
    await launch(dir, secret, null);
    check([...Deno.readDirSync(dir)].length === 0);
    await prepare(dir, "new", true);
    await prepare(dir, "status", true, 0);
    const stale = await prepare(dir, "checkpoint", true);
    check(stale);
    await launch(dir, secret, null, "8");
    await launch(dir, secret, async () => {
      await send("/healthz", 204);
      await send("/readyz", 204);
      await post("opened", 1, 202);
    });
    inspect(path, 1);
    await missingOpening(
      path,
      secret,
      [{ repo: REPO, installation: 7, count: 1 }, receipts[0]].map((r) =>
        JSON.stringify(r)
      ).join("\n"),
    );
    await prepare(dir, "new", false);
    await prepare(dir, "adopt", false);
    inspect(path, 1);
    await launch(dir, secret, async () => {
      await send("/readyz", 204);
      await post("edited", 1, 409);
      await post("opened", 1, 204);
      await prepare(dir, "status", true, 1);
      const peer = new DatabaseSync(path);
      try {
        peer.exec("BEGIN IMMEDIATE");
        await send("/healthz", 204);
        await send("/readyz", 503);
        await post("edited", 2, 503);
        check(
          peer.prepare("SELECT revision FROM github_intake").get()?.revision ===
            1,
        );
      } finally {
        if (peer.isTransaction) peer.exec("ROLLBACK");
        peer.close();
      }
      await send("/readyz", 204);
    });
    inspect(path, 1);
    const inventory = (items: typeof receipts) =>
      [{ repo: REPO, installation: 7, count: items.length }, ...items].map(
        (x) => JSON.stringify(x),
      ).join("\n");
    const incomplete = await prepare(dir, "checkpoint", true);
    check(incomplete);
    const outstanding = inventory(receipts);
    const backup = Deno.makeTempDirSync({ dir: ".test" });
    const copy = backup + "/steward.sqlite";
    try {
      Deno.copyFileSync(path, copy);
      const gap = await readOnlyReport(
        backup,
        "compare-inventory",
        outstanding,
        incomplete,
      );
      check(
        gap.code === 2 &&
          new TextDecoder().decode(gap.stdout).trim() === JSON.stringify({
              matched: 1,
              senderOnly: 1,
              receiverOnly: 0,
              conflict: 0,
              firstSenderOnly: 2,
              firstReceiverOnly: null,
              firstConflict: null,
            }),
      );
      await launch(backup, secret, null, "7", incomplete, outstanding);
      check(await prepare(dir, "checkpoint", true) === incomplete);
      // Simulate independent sender redelivery after confirming the 503.
      // The failed restore and offline comparison must never trigger delivery.
      await launch(dir, secret, async () => {
        await send("/readyz", 204);
        await post("edited", 2, 202);
        await post("edited", 2, 204);
      });
      await launch(backup, secret, null, "7", incomplete, outstanding);
      check(await prepare(backup, "checkpoint", true) === incomplete);
      inspect(copy, 1);
    } finally {
      cleanup(copy, backup);
    }
    inspect(path, 2);
    const current = await prepare(dir, "checkpoint", true);
    check(current && stale !== current);
    for (const bad of ["", "bad", stale]) {
      await launch(dir, secret, null, "7", bad);
    }
    const valid = inventory(receipts);
    check(valid === outstanding);
    const complete = await readOnlyReport(
      dir,
      "compare-inventory",
      valid,
      current,
    );
    check(
      complete.success &&
        JSON.parse(new TextDecoder().decode(complete.stdout)).matched === 2,
    );
    const verified = await readOnlyReport(
      dir,
      "verify-inventory",
      valid,
      current,
    );
    check(
      verified.success &&
        new TextDecoder().decode(verified.stdout).trim() ===
          "Receiver inventory verified",
    );
    for (
      const invalid of [
        "",
        "invalid-synthetic-record",
        inventory(receipts.slice(0, 1)),
        inventory([receipts[0], { ...receipts[1], digest: "0".repeat(64) }]),
      ]
    ) {
      const denied = await readOnlyReport(
        dir,
        "verify-inventory",
        invalid,
        current,
      );
      check(
        denied.code === 1 && !denied.stdout.length &&
          new TextDecoder().decode(denied.stderr).trim() ===
            "Receiver database check failed. Check installation, mode and database before retrying.",
      );
      await launch(dir, secret, null, "7", current, invalid);
    }
    check(await prepare(dir, "checkpoint", true) === current);
    await launch(
      dir,
      secret,
      async () => {
        await send("/readyz", 204);
        await post("opened", 2, 409);
        await post("edited", 2, 204);
      },
      "7",
      current,
      valid,
    );
    inspect(path, 2);
    const refreshed = await prepare(dir, "checkpoint", true);
    check(refreshed);
    await launch(
      dir,
      secret,
      async () => {
        await send("/readyz", 204);
        await post("edited", 2, 204);
      },
      "7",
      refreshed,
    );
    inspect(path, 2);
    await prepare(dir, "status", true, 2);
    for (const code of [0, 1, 2] as const) {
      await audit(dir, expectedDigest, code);
    }
    console.log(
      "Receiver entry point OK: signed intake, crash restart, verified restore with complete inventory, delivery conflict, receipt audit, deduplication, writer timeout, offline gap detection, stale or missing classification refused, redelivery, pending only",
    );
  } finally {
    cleanup(path, dir);
  }
}
function cleanup(path: string, dir: string) {
  for (const suffix of ["-wal", "-shm", "-journal", ""]) {
    try {
      Deno.removeSync(path + suffix);
    } catch (e) {
      if (!(e instanceof Deno.errors.NotFound)) throw e;
    }
  }
  Deno.removeSync(dir);
}
if (import.meta.main) await smoke();
