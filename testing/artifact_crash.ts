import { collectArtifacts } from "../artifact_import.ts";

// Stop the synthetic producer only after its first chunk was written.
if (import.meta.main) {
  const [path, digest, directory] = Deno.args;
  await collectArtifacts(
    { path, digest },
    { repository: 1, run: 1001, attempt: 1, maxBytes: 6 },
    directory,
    (id) =>
      Promise.resolve(
        id === 8 ? new Response("abc").body! : new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(Uint8Array.of(97));
          },
          pull() {
            Deno.exit(79);
          },
        }, { highWaterMark: 0 }),
      ),
    new AbortController().signal,
  );
  throw Error("No interrupted write");
}
