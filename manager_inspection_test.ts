import { DatabaseSync } from "node:sqlite";
import { inspectManager } from "./manager_inspection.ts";
import { initializeManager, WorkspaceManager } from "./workspace_manager.ts";
import { channelReceiver, initializeChannel } from "./manager_channel.ts";
import { profile } from "./testing/manager_process.ts";
import { snapshotDigest } from "./snapshot_digest.ts";

Deno.test("管理側の読み取り確認は通信側から引き継いだ保留と未終了世代を識別し、解除しない", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const paths = Array.from(
    { length: 3 },
    () => Deno.makeTempFileSync({ dir: ".test" }),
  );
  const [host, wire, registration] = paths;
  const db = new DatabaseSync(host), channel = new DatabaseSync(wire);
  try {
    const binding = initializeManager(db, profile);
    initializeChannel(channel, binding);
    Deno.writeTextFileSync(registration, JSON.stringify(binding));
    const expect = (state: ReturnType<typeof inspectManager>) => {
      const before = paths.map(snapshotDigest);
      if (
        inspectManager(paths) !== state ||
        paths.some((p, i) => snapshotDigest(p) !== before[i])
      ) throw Error("Expected read-only " + state);
    };
    expect("mismatch");
    const unexpected = () => {
      throw Error("Unexpected runtime access");
    };
    const poll = channelReceiver(
      channel,
      new WorkspaceManager(db, {
        list: unexpected,
        create: unexpected,
        retire: unexpected,
        measure: unexpected,
        revokeLostOwner: unexpected,
      }, binding),
    );
    expect("no-pending-record");
    db.exec(
      `UPDATE manager_identity SET profile='{"uid":9999,'||substr(profile,2)`,
    );
    expect("mismatch");
    let rejected = false;
    try {
      new WorkspaceManager(db, {
        list: unexpected,
        create: unexpected,
        retire: unexpected,
        measure: unexpected,
        revokeLostOwner: unexpected,
      }, binding);
    } catch {
      rejected = true;
    }
    if (!rejected) throw Error("Ambiguous profile accepted");
    db.prepare("UPDATE manager_identity SET profile=?").run(
      JSON.stringify(profile),
    );
    Deno.writeTextFileSync(
      registration,
      JSON.stringify({
        ...binding,
        profile: { ...profile, uid: profile.uid + 1 },
      }),
    );
    expect("mismatch");
    Deno.writeTextFileSync(registration, JSON.stringify(binding));
    db.exec(
      "INSERT INTO manager_slots(generation,phase) VALUES('8/1','creating')",
    );
    expect("slot-pending");
    db.exec("UPDATE manager_slots SET phase='retired'");
    expect("mismatch");
    db.exec("UPDATE manager_slots SET outcome='never-started'");
    expect("no-pending-record");
    db.exec("UPDATE manager_slots SET contradiction=1");
    expect("mismatch");
    db.exec("UPDATE manager_slots SET contradiction=0");
    channel.exec(
      "INSERT INTO channel_frame VALUES(1,'synthetic',1,x'01','answered',x'02')",
    );
    expect("channel-pending");
    channel.prepare("INSERT INTO channel_inventory_hold VALUES(1,?)").run(
      binding.lineage,
    );
    expect("inventory-held");
    channel.exec("DELETE FROM channel_frame");
    if (
      poll() || channel.prepare("SELECT 1 FROM channel_inventory_hold").get()
    ) throw Error("Hold not transferred");
    expect("inventory-held");
    channel.prepare("UPDATE channel_identity SET lineage=?").run(
      crypto.randomUUID(),
    );
    expect("mismatch");
  } finally {
    db.close();
    channel.close();
    for (const path of paths) Deno.removeSync(path);
  }
});
