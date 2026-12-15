import {
  draftBinding,
  publicationTitle,
  validDraft,
} from "./github_branch_evidence.ts";
import { readIssue } from "./github_reader.ts";
import type {
  PublicationStore,
  PublishedDraft,
} from "./github_publication_store.ts";
import { timestamp } from "./github_intake.ts";
import {
  type AsyncAdapter,
  type Lookup,
  NotSent,
  type Operation,
} from "./outbox.ts";
import { REPO } from "./queue.ts";
import { bounded, githubJson as json } from "./github_http.ts";

const web = "https://github.com/" + REPO;
const owner = REPO.split("/")[0];

export type PublicationTarget = {
  repo: typeof REPO;
  issue: number;
  issueUpdatedAt: string;
  sha: string;
  base: string;
  previousReceipt: string | null;
  publicLinks?: {
    approved: true;
    site: string;
    jira: string;
    space: string;
    page: number;
  };
};
// The reviewer signs off on the rendered preview. The dispatch ledger
// retains its fingerprint even if the reviewer subsequently withdraws it.
export type Publication = PublicationTarget & { approvedDigest: string };

// A trusted provider must compare every field at the point of mutation,
// including the original body, and change only the body of that draft.
// A separate GET and ordinary REST PATCH do not implement this contract.
export type AtomicDraftUpdates = {
  guarantee: "compare-and-swap";
  replaceIfUnchanged(
    expected: Readonly<{
      repo: typeof REPO;
      number: number;
      botId: number;
      state: "open";
      draft: true;
      merged: false;
      base: string;
      head: string;
      sha: string;
      title: string;
      body: string;
    }>,
    replacement: string,
    signal: AbortSignal,
  ): Promise<
    | { kind: "updated"; pull: unknown }
    // A bound acknowledgement without a PR document. Require the live GET.
    | { kind: "readback" }
    // Both outcomes guarantee no write was issued or can subsequently commit.
    | { kind: "conflict" | "unsupported" }
  >;
};
type Options = {
  botId: number;
  publications: Pick<PublicationStore, "save" | "saved" | "pin">;
  request: (request: Request) => Promise<Response>;
  reviewed: (operationId: number) => Publication | null;
  // Check the live queue, ownership and withdrawal immediately before dispatch.
  canPublish: (op: Readonly<Operation>) => boolean;
  updates?: AtomicDraftUpdates;
};

function requireMatch(value: unknown): asserts value {
  if (!value) throw Error("GitHub publication not confirmed");
}
function record(value: unknown): asserts value is Record<string, unknown> {
  requireMatch(value && typeof value === "object" && !Array.isArray(value));
}
function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

// Only reviewed, single-line fields enter the public summary. Links are built
// from approved identifiers, never from a free-form URL in the operation.
function text(value: unknown) {
  requireMatch(
    typeof value === "string" && value.trim() && value.length <= 2048 &&
      !/[\p{Cc}`<>@]|:\/\/|www\./iu.test(value),
  );
  return "`" + value + "`";
}
function items(value: unknown) {
  requireMatch(Array.isArray(value) && value.length && value.length <= 64);
  return value.map((line, i) => (i + 1) + ". " + text(line)).join("\n");
}
function content(
  key: string,
  op: Readonly<Operation>,
  publication: PublicationTarget,
) {
  const { issue, id } = op;
  requireMatch(
    op.target === "github" && op.event === "qa" &&
      positive(issue) && positive(id) &&
      key === "Floorp/github/" + issue + "/" + id &&
      publication?.repo === REPO && publication.issue === issue,
  );
  const { base, sha, publicLinks, previousReceipt, issueUpdatedAt } =
    publication;
  const data: unknown = JSON.parse(op.payload);
  record(data);
  record(data.job);
  const s = data.summary;
  record(s);
  requireMatch(
    timestamp(issueUpdatedAt) &&
      (previousReceipt === null || typeof previousReceipt === "string") &&
      typeof sha === "string" && /^[0-9a-f]{40}$/.test(sha) &&
      data.job.sha === sha && typeof base === "string" &&
      /^[A-Za-z0-9_-]+(?:[./][A-Za-z0-9_-]+)*$/.test(base),
  );
  const head = "steward/" + issue;
  requireMatch(base !== head);
  const links = [
    "[Issue #" + issue + "](" + web + "/issues/" + issue + ")",
    "[Changes](" + web + "/compare/" + base + "..." + sha + ")",
  ];
  if (publicLinks) {
    const { approved, site, jira, space, page } = publicLinks;
    requireMatch(
      approved === true && typeof site === "string" &&
        /^[a-z0-9][a-z0-9-]{0,62}$/.test(site) &&
        typeof jira === "string" && /^[A-Z][A-Z0-9]*-[1-9]\d*$/.test(jira) &&
        typeof space === "string" && /^[a-zA-Z0-9_-]+$/.test(space) &&
        positive(page),
    );
    const origin = "https://" + site + ".atlassian.net";
    links.push(
      "[Jira](" + origin + "/browse/" + jira + ")",
      "[Confluence](" + origin + "/wiki/spaces/" + space + "/pages/" + page +
        ")",
    );
  }
  const title = publicationTitle(issue);
  const body = [
    "Floorp Steward (Bot) · " + links.join(" · "),
    "## Reproduction",
    "Platform " + text(s.os) + " · Version " + text(s.version),
    items(s.steps),
    "Observed " + text(s.actual) + "\n\nExpected " + text(s.expected),
    "## Proposed change",
    "Cause " + text(s.cause) + "\n\nFix " + text(s.fix),
    "## Acceptance criteria",
    items(s.criteria),
    "## Verification",
    "Before " + text(s.before) + "\n\nAfter " + text(s.after),
    "Regression " + text(s.regression) + "\n\nRisks " + text(s.risks),
    "<!-- " + key + " -->",
  ].join("\n\n");
  requireMatch(new TextEncoder().encode(body).length <= 60_000);
  return {
    issue,
    issueUpdatedAt,
    id,
    base,
    head,
    sha,
    title,
    body,
    links: Object.freeze(links),
    previousReceipt,
  };
}
type Draft = ReturnType<typeof content>;

async function fingerprint(draft: Draft) {
  return "sha256:" + await digest(JSON.stringify([REPO, draft]));
}

// Render only. An operator must independently approve and retain this digest.
export async function previewPublication(
  op: Readonly<Operation>,
  target: PublicationTarget,
) {
  const draft = content("Floorp/github/" + op.issue + "/" + op.id, op, target);
  return Object.freeze({
    title: draft.title,
    body: draft.body,
    links: draft.links,
    digest: await fingerprint(draft),
  });
}

async function approvedDraft(
  key: string,
  op: Operation,
  approval: Publication | null,
) {
  requireMatch(approval);
  const { approvedDigest } = approval;
  const draft = content(key, op, approval);
  requireMatch(approvedDigest === await fingerprint(draft));
  return { draft, approvedDigest };
}

type Expected = Pick<Draft, "head" | "sha" | "base" | "title">;
function pull(data: unknown, draft: Expected, botId: number, number?: number) {
  record(data);
  record(data.user);
  record(data.head);
  record(data.head.repo);
  record(data.base);
  record(data.base.repo);
  requireMatch(
    positive(data.number) && (number === undefined || data.number === number) &&
      data.html_url === web + "/pull/" + data.number &&
      data.state === "open" && data.draft === true && data.merged === false &&
      data.user.type === "Bot" && data.user.id === botId &&
      data.head.repo.full_name === REPO && data.base.repo.full_name === REPO &&
      data.head.ref === draft.head && data.head.sha === draft.sha &&
      data.base.ref === draft.base && data.title === draft.title &&
      typeof data.body === "string",
  );
  return { number: data.number, body: data.body };
}

async function find(
  request: Options["request"],
  draft: Expected,
  botId: number,
) {
  // Search all states and base branches. A closed PR or ambiguity needs a human.
  const query = new URLSearchParams({
    state: "all",
    head: owner + ":" + draft.head,
    per_page: "2",
  });
  const list = await json(request, "/pulls?" + query);
  requireMatch(Array.isArray(list) && list.length <= 1);
  if (!list.length) return null;
  const n = list[0]?.number;
  requireMatch(positive(n));
  return pull(await json(request, "/pulls/" + n), draft, botId, n);
}

async function digest(body: string) {
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(body),
  );
  return new Uint8Array(hash).toHex();
}
function receiptFor(
  op: Readonly<Operation>,
  draft: PublishedDraft,
  number: number,
) {
  const { issue, id, base, head, sha, digest } = draft;
  return JSON.stringify({
    repo: REPO,
    issue,
    id,
    number,
    base,
    head,
    sha,
    digest,
    draftBinding: draftBinding({ ...draft, number }, op.generation, op.tries),
  });
}
async function match(
  draft: Draft,
  found: Awaited<ReturnType<typeof find>>,
) {
  const { previousReceipt, issue, id, base, head, body } = draft;
  if (previousReceipt !== null) {
    const prior: unknown = JSON.parse(previousReceipt);
    record(prior);
    requireMatch(
      found && prior.repo === REPO && prior.issue === issue &&
        prior.number === found.number && prior.base === base &&
        prior.head === head &&
        positive(prior.id) && prior.id < id,
    );
    if (found.body !== body) {
      // Preserve manual edits. The new commit is prepared separately on this branch.
      requireMatch(
        found.body.endsWith(
          "<!-- Floorp/github/" + issue + "/" + prior.id + " -->",
        ) &&
          prior.digest === await digest(found.body),
      );
      return null;
    }
  } else if (found) {
    requireMatch(found.body === body);
  }
  if (!found) return null;
  return true;
}

// Route only public QA proposals here. No fallback transport, key or launcher.
export function githubPullRequests(
  options: Options,
  other?: AsyncAdapter,
): AsyncAdapter {
  const { botId, request, reviewed, canPublish, updates, publications } =
    options;
  requireMatch(positive(botId) && typeof request === "function");
  const proposal = (op: Operation) =>
    op.target === "github" && op.event === "qa";
  // Read-only recovery. A later approval cannot attest to the body that
  // crossed the boundary. An empty or ambiguous list never enables a retry.
  async function confirm(
    key: string,
    op: Readonly<Operation>,
    stored: PublishedDraft,
  ) {
    const { digest: expected, number } = stored;
    requireMatch(
      stored.botId === botId && stored.key === key &&
        validDraft(stored, op.id, op.issue, JSON.parse(op.payload)?.job?.sha),
    );
    const found = await find(request, stored, botId);
    requireMatch(
      found && (number === null || found.number === number) &&
        found.body.endsWith("<!-- " + key + " -->") &&
        await digest(found.body) === expected,
    );
    requireMatch(publications.pin(op, stored, found.number));
    return receiptFor(op, stored, found.number);
  }
  return {
    async lookup(key, op): Promise<Lookup> {
      if (!proposal(op)) {
        return other ? await other.lookup(key, op) : { kind: "unknown" };
      }
      try {
        const stored = publications.saved(op);
        if (stored) {
          return { kind: "confirmed", receipt: await confirm(key, op, stored) };
        }
      } catch {
        /* A missing or ambiguous result does not prove non-delivery. */
      }
      return { kind: "unknown" };
    },
    async apply(key, input, recheck) {
      if (!proposal(input)) {
        if (!other) throw new NotSent("Draft route required");
        return await other.apply(key, input, recheck);
      }
      const op = Object.freeze({ ...input });
      let dispatched = false;
      try {
        const stored = publications.saved(op);
        if (stored) {
          dispatched = true;
          return await confirm(key, op, stored);
        }
        const { draft, approvedDigest } = await approvedDraft(
          key,
          op,
          reviewed(op.id),
        );
        const allow = () => {
          requireMatch(
            canPublish(op) === true &&
              reviewed(op.id)?.approvedDigest === approvedDigest,
          );
        };
        const bodyDigest = await digest(draft.body);
        let recorded: PublishedDraft | undefined;
        const recordDraft = (number: number | null) => {
          allow();
          const { issue, id, head, base, sha, title } = draft;
          const intent = Object.freeze({
            key,
            botId,
            repo: REPO,
            issue,
            id,
            number,
            head,
            base,
            sha,
            title,
            digest: bodyDigest,
            approvedDigest,
          });
          // A racing dispatcher may already have crossed the boundary.
          // Leave failed reservations uncertain rather than authorizing replay.
          dispatched = true;
          requireMatch(publications.save(op, intent));
          // Waiting for the SQLite writer may outlive approval or a running mode.
          // Keep this durable claim lookup-only if either changed.
          allow();
          recorded = intent;
          return intent;
        };
        const guarded = (req: Request) => {
          if (req.method === "GET") allow();
          else recordDraft(null);
          return request(req);
        };
        const issue = await readIssue(
          draft.issue,
          new AbortController().signal,
          (input, init) => guarded(new Request(input, init)),
        );
        requireMatch(
          issue.state === "open" && !issue.assigned &&
            issue.updatedAt === draft.issueUpdatedAt,
        );
        const ref = await json(guarded, "/git/ref/heads/" + draft.head);
        record(ref);
        record(ref.object);
        requireMatch(
          ref.ref === "refs/heads/" + draft.head &&
            ref.object.type === "commit" && ref.object.sha === draft.sha,
        );
        const found = await find(guarded, draft, botId);
        if (await match(draft, found) && found) {
          // An exact existing draft needs no write. Keep its identity so a
          // lost queue acknowledgement can be reconciled without approval.
          return receiptFor(op, recordDraft(found.number), found.number);
        }
        if (recheck) await recheck();
        const { title, body, head, base } = draft;
        let savedNumber: number;
        if (found) {
          requireMatch(
            updates?.guarantee === "compare-and-swap" &&
              typeof updates.replaceIfUnchanged === "function",
          );
          const outcome = await bounded((signal) => {
            recordDraft(found.number);
            return updates.replaceIfUnchanged(
              Object.freeze(
                {
                  repo: REPO,
                  number: found.number,
                  botId,
                  state: "open",
                  draft: true,
                  merged: false,
                  base,
                  head,
                  sha: draft.sha,
                  title,
                  body: found.body,
                } as const,
              ),
              body,
              signal,
            );
          });
          if (outcome.kind === "conflict" || outcome.kind === "unsupported") {
            dispatched = false;
          }
          if (outcome.kind === "readback") savedNumber = found.number;
          else {
            requireMatch(outcome.kind === "updated");
            const saved = pull(outcome.pull, draft, botId, found.number);
            requireMatch(saved.body === body);
            savedNumber = saved.number;
          }
        } else {
          const result = await json(guarded, "/pulls", "POST", {
            title,
            body,
            head,
            base,
            draft: true,
          });
          const saved = pull(result, draft, botId);
          requireMatch(saved.body === body);
          savedNumber = saved.number;
        }
        const latest = pull(
          await json(guarded, "/pulls/" + savedNumber),
          draft,
          botId,
          savedNumber,
        );
        const confirmed = await match(draft, latest);
        requireMatch(
          confirmed && recorded && publications.pin(op, recorded, savedNumber),
        );
        return receiptFor(op, recorded, savedNumber);
      } catch {
        // Even a transport exception labelled NotSent is ambiguous after dispatch.
        if (!dispatched) throw new NotSent("GitHub publication withheld");
        throw Error("GitHub publication needs reconciliation");
      }
    },
  };
}
