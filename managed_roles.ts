import { DatabaseSync } from "node:sqlite";
import { ManagedSandbox } from "./managed_sandbox.ts";
import { channelExchange } from "./manager_channel.ts";
import { openReceiver } from "./receiver_store.ts";
import { monitorRoles } from "./role_monitor.ts";
import { Supervisor } from "./supervisor.ts";
import { type Binding, pin } from "./workspace_manager.ts";

// Stable sidecars on the supervisor's local filesystem. Never unlink them
// on shutdown: a contender could already have opened the same file.
// Recovery is independent and still requires generation-specific evidence.
function reserve(path: string) {
  const file = Deno.openSync(path + ".supervisor.lock", {
    write: true,
    create: true,
    mode: 0o600,
  });
  try {
    if (!file.tryLockSync(true)) throw Error("Supervisor already running");
    return file;
  } catch (error) {
    file.close();
    throw error;
  }
}

// Supervisor process only. The caller supplies trusted registration and
// providers. Never initialize a receiver, start a manager or adopt a job here.
export async function runManagedRoles(
  target: {
    queuePath: string;
    installation: number;
    channelPath: string;
    binding: Binding;
  },
  options: Parameters<typeof monitorRoles>[1],
) {
  const { queuePath, installation, channelPath } = target;
  const binding = pin(target.binding);
  const file = Deno.lstatSync(channelPath);
  if (
    !file.isFile || !file.size || !Number.isSafeInteger(installation) ||
    installation < 1
  ) {
    throw Error("Expected registered supervisor inputs");
  }
  const queue = Deno.lstatSync(queuePath);
  if (!queue.isFile || !queue.size) throw Error("Expected existing receiver");
  using _queueLock = reserve(queuePath);
  using _channelLock = reserve(channelPath);
  const transport = new DatabaseSync(channelPath);
  try {
    const host = new ManagedSandbox(
      binding,
      channelExchange(transport, binding),
    );
    const q = openReceiver(queuePath, installation);
    try {
      // First binding is committed by claim(), never on a passive observation.
      if (!q.readView(() => q.managerMatches(binding.lineage, true))) {
        throw Error("Unexpected queue manager");
      }
      await monitorRoles(new Supervisor(q, host), options);
    } finally {
      q.close();
    }
  } finally {
    transport.close();
  }
}
