// Stop only the child created by this check. A crash must not finalize
// observation state through a normal shutdown handler.
export async function interruptMonitor(
  args: string[],
  expected: string[],
  observe: (state: string, line: string) => void,
  env: Record<string, string> = {},
) {
  const child = new Deno.Command("deno", {
    args,
    stdout: "piped",
    stdin: "null",
    clearEnv: true,
    env: { ...env, DENO_NO_UPDATE_CHECK: "1" },
  }).spawn();
  let exited = false;
  const done = child.status.then(() => {
    exited = true;
  });
  const kill = () => {
    if (!exited) {
      try {
        child.kill("SIGKILL");
      } catch { /* May have already exited. */ }
    }
  };
  const timer = setTimeout(kill, 7000);
  const reader = child.stdout.pipeThrough(new TextDecoderStream())
    .getReader();
  let text = "";
  try {
    for (const state of expected) {
      while (!text.includes("\n")) {
        const chunk = await reader.read();
        if (chunk.done) throw Error("Monitor exited early");
        text += chunk.value;
      }
      const end = text.indexOf("\n");
      observe(state, text.slice(0, end).trim());
      text = text.slice(end + 1);
    }
  } finally {
    clearTimeout(timer);
    kill();
    await done;
    await reader.cancel();
  }
}
