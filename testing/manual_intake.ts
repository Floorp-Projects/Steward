import type { Queue } from "../queue.ts";

export function deferOpening(queue: Queue, issue: number) {
  const notice = {
    issue,
    delivery: "manual-" + issue,
    action: "opened",
    state: "open",
    assigned: false,
    updatedAt: "2026-12-01T00:00:00Z",
  } as const;
  queue.github.observe(notice);
  const claims = queue.github.openingClaims;
  const mode = queue.modeRevision();
  const subject = { ...notice, revision: 1, author: "User" as const };
  const token = claims.reserve(
    subject,
    "fixture-classifier",
    mode,
    Date.now() + 60000,
  );
  const ref = token && claims.begin(subject, token, mode);
  if (!ref || !claims.deferToOperator(ref)) {
    throw Error("Missing intake fixture");
  }
  return notice;
}
