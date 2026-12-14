const maxBytes = 2 ** 20;
const json = /^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i;

// Return the exact bytes covered by the webhook signature. Parsing comes later.
export async function readWebhookBody(
  req: Request,
  timeoutMs = 10000,
): Promise<Uint8Array<ArrayBuffer> | 400 | 408 | 413 | 415> {
  return await readBoundedBody(req, maxBytes, timeoutMs, json);
}
export async function readBoundedBody(
  req: Request,
  maxBytes: number,
  timeoutMs: number,
  contentType: RegExp,
): Promise<Uint8Array<ArrayBuffer> | 400 | 408 | 413 | 415> {
  const { body, headers, signal } = req;
  if (!body || req.bodyUsed || body.locked) return 400;
  const reader = body.getReader();
  let interrupted = false, complete = false;
  const cancel = () => {
    // End a pending read without waiting for the source's cleanup promise.
    interrupted = true;
    void reader.cancel().catch(() => {});
  };
  const deadline = performance.now() + timeoutMs;
  const timer = setTimeout(cancel, timeoutMs);
  signal.addEventListener("abort", cancel, { once: true });
  try {
    if (signal.aborted || !(timeoutMs > 0)) return 408;
    const encoding = headers.get("content-encoding");
    const type = headers.get("content-type");
    if (encoding !== null && encoding.toLowerCase() !== "identity") return 415;
    if (type !== null && !contentType.test(type)) return 415;
    const length = headers.get("content-length");
    if (length !== null && !/^\d+$/.test(length)) return 400;
    const expected = length === null ? undefined : Number(length);
    if (expected !== undefined && expected > maxBytes) return 413;
    if (expected === 0) return 400;

    let bytes = new Uint8Array(), size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (interrupted || performance.now() >= deadline) return 408;
      if (done) break;
      if (!(value instanceof Uint8Array)) return 400;
      const end = size + value.byteLength;
      if (end > maxBytes) return 413;
      if (expected !== undefined && end > expected) return 400;
      // Grow with observed data, keeping memory bounded even for tiny chunks.
      if (end > bytes.length) {
        const grown = new Uint8Array(
          Math.min(maxBytes, Math.max(end, 2 * bytes.length)),
        );
        grown.set(bytes);
        bytes = grown;
      }
      bytes.set(value, size);
      size = end;
    }
    complete = true;
    if (!size || (expected !== undefined && size !== expected)) return 400;
    return bytes.length === size ? bytes : bytes.slice(0, size);
  } catch {
    return interrupted ? 408 : 400;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
    if (!complete && !interrupted) cancel();
    reader.releaseLock();
  }
}
