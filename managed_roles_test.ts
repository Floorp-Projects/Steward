import { DatabaseSync } from "node:sqlite";
import { initializeReceiver } from "./receiver_store.ts";
import { initializeChannel } from "./manager_channel.ts";
import { runManagedRoles } from "./managed_roles.ts";
import { profile } from "./testing/manager_process.ts";
import { roleOptions } from "./testing/managed_roles.ts";
import { eq } from "./testing/signed_case.ts";

Deno.test("監視中は受信先・通信先の片方だけの重複でも拒否し、競合解消後は再開できる", async () => {
  Deno.mkdirSync(".test", { recursive: true });
  const dir = Deno.makeTempDirSync({ dir: ".test" });
  const queuePath = dir + "/queue", channelPath = dir + "/channel";
  const binding = { profile, lineage: crypto.randomUUID() };
  const target = { queuePath, channelPath, binding, installation: 7 };
  const stop = new AbortController();
  const ready = Promise.withResolvers<void>();
  let observed = 0;
  const options = {
    ...roleOptions(1, stop.signal, () => {}),
    observe() {
      observed++;
      ready.resolve();
      return new Promise<never>(() => {});
    },
    prepare: () => Promise.reject(Error("Unexpected worker")),
    record: () => {},
  };
  try {
    for (const path of [queuePath, queuePath + "2"]) {
      initializeReceiver(path, 7);
    }
    for (const path of [channelPath, channelPath + "2"]) {
      const db = new DatabaseSync(path);
      try {
        initializeChannel(db, binding);
      } finally {
        db.close();
      }
    }
    const owner = runManagedRoles(target, options);
    const probe = (other: typeof target) =>
      runManagedRoles(other, { ...options, signal: AbortSignal.abort() });
    try {
      await Promise.race([
        ready.promise,
        owner.then(() => {
          throw Error("Early exit");
        }),
      ]);
      for (
        const other of [target, { ...target, channelPath: channelPath + "2" }, {
          ...target,
          queuePath: queuePath + "2",
        }]
      ) {
        const reason = await probe(other).then(() => null, (e) => e.message);
        eq(reason, "Supervisor already running");
      }
      // A failed second reservation must not retain the first.
      await probe({
        ...target,
        channelPath: channelPath + "2",
        queuePath: queuePath + "2",
      });
    } finally {
      stop.abort();
      await owner;
    }
    await probe(target);
    eq(observed, 1);
  } finally {
    for (const file of Deno.readDirSync(dir)) {
      if (file.isFile) Deno.removeSync(dir + "/" + file.name);
    }
    Deno.removeSync(dir);
  }
});
