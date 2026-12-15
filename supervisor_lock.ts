// Stable sidecars on the supervisor's local filesystem. Never unlink them
// on shutdown: a contender could already have opened the same file.
// Both supervisor and mutating recovery must acquire in the same order.
function reserve(path: string) {
  const file = Deno.openSync(path + ".supervisor.lock", {
    write: true,
    create: true,
    mode: 0o600,
  });
  try {
    if (file.tryLockSync(true)) return file;
  } catch (error) {
    file.close();
    throw error;
  }
  file.close();
  return null;
}

export function reserveSupervisor(queuePath: string, channelPath: string) {
  const queue = reserve(queuePath);
  if (!queue) return null;
  let channel: Deno.FsFile | null = null;
  try {
    channel = reserve(channelPath);
    if (!channel) return null;
    return {
      [Symbol.dispose]() {
        try {
          channel?.close();
        } finally {
          queue.close();
        }
      },
    };
  } finally {
    if (!channel) queue.close();
  }
}
