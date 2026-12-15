import { discordId } from "./discord_id.ts";
import { timestamp } from "./github_intake.ts";
import type { DatabaseSync } from "node:sqlite";
import type { Queue } from "./queue.ts";
import type { DiscordTarget } from "./discord_delivery_store.ts";
import { restoredThread } from "./legacy_migration.ts";
import { readHandoff } from "./legacy_store.ts";
import { beforeDeadline } from "./service_deadline.ts";

// Only an operator-approved binding, never Issue text or a gateway payload.
export type ThreadPlan = Omit<DiscordTarget, "generation" | "threadId"> & {
  version: string;
  intakeRevision: number;
};
export type Creation = Readonly<
  ThreadPlan & { key: string; attempt: string; authority?: string }
>;
type Evidence =
  & Creation
  & ({ state: "available" } | { state: "created"; threadId: string } | {
    state: "fenced";
  });
export type ThreadAuthority = {
  // HTTP clients bind the origin to the durable attempt. Legacy in-process
  // providers have no origin and cannot settle an HTTP client's reservation.
  readonly authority?: string;
  guarantee: "exclusive-conditional-create";
  approved(issue: number): ThreadPlan | null;
  // A complete lookup across both owners. "fenced" permanently prevents
  // this attempt (including delayed writes) and certifies it never committed.
  inspect(intent: Creation, signal: AbortSignal): Promise<Evidence | null>;
  // Must atomically enforce unique key, current approval and legacy exclusion.
  createOnce(intent: Creation, signal: AbortSignal): Promise<void>;
  timeoutMs: number;
};
const identity = (issue: number) =>
  "Floorp-Projects/Floorp/issues/" + issue + "/discord";
const original = (p: ThreadPlan) =>
  JSON.stringify({
    channel: p.channel,
    thread: p.thread,
    reports: [],
    requests: [],
    replies: [],
  });
function valid(p: ThreadPlan) {
  const ids = [p.accountId, p.channelId, p.guildId];
  return !!restoredThread(p.issue, p.account, original(p)) &&
    timestamp(p.version) && Number.isSafeInteger(p.intakeRevision) &&
    p.intakeRevision > 0 && ids.every(discordId) && new Set(ids).size === 3;
}
function same(a: ThreadPlan, b: ThreadPlan) {
  return a.issue === b.issue && a.intakeRevision === b.intakeRevision &&
    a.version === b.version &&
    a.account === b.account && a.channel === b.channel &&
    a.thread === b.thread && a.accountId === b.accountId &&
    a.guildId === b.guildId && a.channelId === b.channelId;
}
function envelope(
  p: ThreadPlan,
  attempt: string,
  authority?: string,
): Creation {
  if (authority !== undefined) {
    const url = new URL(authority);
    if (url.protocol !== "https:" || url.origin !== authority) {
      throw Error("Invalid thread authority");
    }
  }
  const {
    issue,
    account,
    channel,
    thread,
    accountId,
    guildId,
    channelId,
    version,
    intakeRevision,
  } = p;
  return Object.freeze({
    issue,
    account,
    channel,
    thread,
    accountId,
    guildId,
    channelId,
    version,
    intakeRevision,
    key: identity(issue),
    attempt,
    ...(authority === undefined ? {} : { authority }),
  });
}
function validThreadId(p: ThreadPlan, id: unknown): id is string {
  return discordId(id) &&
    ![p.accountId, p.channelId, p.guildId].includes(id);
}
export class ThreadRegistry {
  constructor(private db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS discord_creations(
 issue INTEGER PRIMARY KEY, alias TEXT NOT NULL UNIQUE, attempt TEXT NOT NULL UNIQUE,
 intent TEXT NOT NULL, thread TEXT UNIQUE);
 CREATE TRIGGER IF NOT EXISTS discord_reserved BEFORE INSERT ON legacy
 WHEN EXISTS(SELECT 1 FROM discord_creations WHERE thread IS NULL
 AND (issue=NEW.issue OR alias=NEW.thread))
 BEGIN SELECT RAISE(IGNORE); END;`);
  }
  pending() {
    return !!this.db.prepare(
      "SELECT 1 FROM discord_creations WHERE thread IS NULL LIMIT 1",
    ).get();
  }
  private tx(current: () => boolean, fn: () => boolean) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (!current() || !fn()) return false;
      this.db.exec("COMMIT");
      return true;
    } finally {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
    }
  }
  private clear(p: ThreadPlan) {
    return !this.db.prepare(`SELECT 1 WHERE
 EXISTS(SELECT 1 FROM legacy WHERE issue=? OR thread=?) OR
 EXISTS(SELECT 1 FROM handoff_registrations WHERE issue=? OR thread=? OR account<>?) OR
 EXISTS(SELECT 1 FROM handoffs WHERE issue=? OR account<>?) OR
 EXISTS(SELECT 1 FROM discord_routes WHERE issue=? OR account<>?) OR
 EXISTS(SELECT 1 FROM objects WHERE ref=? OR ref=?) OR
 EXISTS(SELECT 1 FROM discord_posts WHERE issue=?) OR
 EXISTS(SELECT 1 FROM inherited WHERE issue=?) OR
 EXISTS(SELECT 1 FROM discord_creations WHERE issue<>? AND
  (alias=? OR json_extract(intent,'$.account')<>? OR json_extract(intent,'$.accountId')<>?))`)
      .get(
        p.issue,
        p.thread,
        p.issue,
        p.thread,
        p.account,
        p.issue,
        p.account,
        p.issue,
        p.accountId,
        "discord/" + p.issue,
        "discord/thread/" + p.thread,
        p.issue,
        p.issue,
        p.issue,
        p.thread,
        p.account,
        p.accountId,
      );
  }
  private bind(p: Creation, id: string, current: () => boolean) {
    return this.tx(current, () => {
      if (
        !this.db.prepare(
          "UPDATE discord_creations SET thread=? WHERE issue=? AND alias=? AND attempt=? AND intent=? AND thread IS NULL",
        ).run(id, p.issue, p.thread, p.attempt, JSON.stringify(p)).changes
      ) return false;
      if (
        !this.db.prepare(
          "INSERT INTO legacy(issue,thread,owner) VALUES(?,?,'steward')",
        ).run(p.issue, p.thread).changes
      ) return false;
      this.db.prepare(
        "INSERT INTO handoffs(issue,account,original,generation) VALUES(?,?,?,1)",
      ).run(p.issue, p.account, original(p));
      this.db.prepare("INSERT INTO discord_routes VALUES(?,?,?,?,?)").run(
        p.issue,
        p.accountId,
        p.guildId,
        p.channelId,
        id,
      );
      return readHandoff(this.db, p.issue)?.owner === "steward";
    });
  }
  // Targets remain subject to normal operation-level delivery review.
  target(issue: number): DiscordTarget | null {
    const row = this.db.prepare("SELECT * FROM discord_creations WHERE issue=?")
      .get(issue);
    if (!row?.thread) return null;
    const p = decodeCreation(row);
    const t = readHandoff(this.db, issue);
    if (
      !p || !t || t.owner !== "steward" ||
      !matchesCreation(this.db, p, row.thread)
    ) return null;
    return {
      issue,
      account: p.account,
      channel: p.channel,
      thread: p.thread,
      accountId: p.accountId,
      channelId: p.channelId,
      guildId: p.guildId,
      threadId: String(row.thread),
      generation: t.generation,
    };
  }
  async provision(
    q: Queue,
    issue: number,
    authority: ThreadAuthority,
    signal: AbortSignal,
  ): Promise<"ready" | "held" | "uncertain" | "fenced"> {
    let reserved = false;
    try {
      if (
        !Number.isSafeInteger(issue) || issue <= 0 || signal.aborted ||
        q.mode() !== "running" ||
        authority.guarantee !== "exclusive-conditional-create" ||
        !Number.isSafeInteger(authority.timeoutMs) || authority.timeoutMs < 1 ||
        authority.timeoutMs > 2147483647
      ) return "held";
      const mode = q.modeRevision(), revision = q.revision(issue);
      const expires = performance.now() + authority.timeoutMs;
      const row = this.db.prepare(
        "SELECT * FROM discord_creations WHERE issue=?",
      ).get(issue);
      if (row?.thread) return this.target(issue) ? "ready" : "held";
      reserved = !!row;
      const plan = authority.approved(issue);
      if (!plan || plan.issue !== issue || !valid(plan)) return "held";
      const origin = authority.authority;
      const intent = row
        ? decodeCreation(row)
        : envelope(plan, crypto.randomUUID(), origin);
      if (!intent || intent.authority !== origin) return "held";
      // A later approved Issue edit may allow a read-only recovery of the
      // earlier attempt. Never retarget or resend the original request.
      const latest = envelope(plan, intent.attempt, origin);
      if (
        latest.intakeRevision < intent.intakeRevision ||
        latest.version < intent.version ||
        (!same({
          ...intent,
          version: latest.version,
          intakeRevision: latest.intakeRevision,
        }, latest)) ||
        (latest.version !== intent.version &&
          latest.intakeRevision === intent.intakeRevision)
      ) return "held";
      const current = () => {
        if (
          signal.aborted || q.mode() !== "running" ||
          q.modeRevision() !== mode || performance.now() >= expires
        ) return false;
        const approval = authority.approved(issue);
        return !!approval && same(latest, approval) &&
          authority.guarantee === "exclusive-conditional-create" &&
          authority.authority === origin &&
          !signal.aborted && performance.now() < expires &&
          q.mode() === "running" && q.modeRevision() === mode &&
          q.revision(issue) === revision &&
          q.github.approvedVersion(issue) === latest.version &&
          q.outbox.pristineDiscordOpening(issue, latest.intakeRevision) &&
          q.get(issue)?.stage !== "closed" && this.clear(intent) &&
          !signal.aborted && performance.now() < expires;
      };
      const inspect = async () => {
        if (!current()) return null;
        const evidence = await beforeDeadline(
          expires,
          (s) => authority.inspect(intent, s),
          signal,
        );
        return evidence && same(intent, evidence) &&
            evidence.authority === origin && intent.key === evidence.key &&
            intent.attempt === evidence.attempt && current()
          ? evidence
          : null;
      };
      let proof = await inspect();
      if (!reserved) {
        if (
          proof?.state !== "available" || !current() ||
          !this.tx(current, () =>
            !!this.db.prepare(
              "INSERT OR IGNORE INTO discord_creations(issue,alias,attempt,intent) VALUES(?,?,?,?)",
            ).run(issue, intent.thread, intent.attempt, JSON.stringify(intent))
              .changes)
        ) return "held";
        reserved = true;
        if (!current()) return "uncertain";
        await beforeDeadline(
          expires,
          (s) => authority.createOnce(intent, s),
          signal,
        );
        proof = await inspect();
      }
      if (!current()) return "uncertain";
      if (proof?.state === "fenced") {
        return this.tx(current, () =>
            !!this.db.prepare(
              "DELETE FROM discord_creations WHERE issue=? AND alias=? AND attempt=? AND intent=? AND thread IS NULL",
            ).run(issue, intent.thread, intent.attempt, JSON.stringify(intent))
              .changes)
          ? "fenced"
          : "held";
      }
      return proof?.state === "created" &&
          validThreadId(intent, proof.threadId) &&
          this.bind(intent, proof.threadId, current)
        ? "ready"
        : "uncertain";
    } catch {
      return reserved ? "uncertain" : "held";
    }
  }
}
export function decodeCreation(row: Record<string, unknown>): Creation | null {
  try {
    const p = JSON.parse(String(row.intent));
    return p.issue === row.issue && p.thread === row.alias &&
        p.attempt === row.attempt && typeof p.attempt === "string" &&
        /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
          .test(p.attempt) &&
        typeof p.version === "string" && valid(p) &&
        JSON.stringify(envelope(p, p.attempt, p.authority)) === row.intent
      ? Object.freeze(p)
      : null;
  } catch {
    return null;
  }
}
export function matchesCreation(db: DatabaseSync, p: Creation, id: unknown) {
  return validThreadId(p, id) &&
    !!db.prepare(`SELECT 1 FROM discord_routes r JOIN handoffs h USING(issue)
 WHERE issue=? AND r.account=? AND guild=? AND channel=? AND thread=? AND h.account=? AND original=? AND generation>=1`)
      .get(
        p.issue,
        p.accountId,
        p.guildId,
        p.channelId,
        id,
        p.account,
        original(p),
      );
}
