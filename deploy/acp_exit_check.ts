import { devin } from "../acp.ts";

// Use a local child that does not implement ACP. No live agent or home.
const home = await Deno.makeTempDir({ dir: Deno.cwd() + "/.test" });
try {
  const transport = devin(home, home, Deno.execPath());
  await transport.input.close();
  await transport.output.pipeTo(new WritableStream());
  await transport.stop();
  await transport.stop();
  console.log("Already exited ACP child: stop is idempotent");
} finally {
  await Deno.remove(home, { recursive: true });
}
