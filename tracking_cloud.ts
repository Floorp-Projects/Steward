import { trackingEndpoint } from "./atlassian_route.ts";
import { exactFields, parseUniqueJson } from "./unique_json.ts";
import { beforeDeadline } from "./service_deadline.ts";
import { REPO } from "./queue.ts";
import type { Intent, RemoteVersion, Service } from "./tracking_ledger.ts";

export type CloudSite = {
  cloudId?: string;
  origin: string;
  accountId: string;
  projectId: string;
  issueTypeId: string;
  spaceId: string;
  parentId: string;
};
export type Transport = (request: Request) => Promise<Response>;
export type Write = {
  path: string;
  method: "POST" | "PUT";
  body: object;
  expected: string;
};

export function ensure(ok: unknown): asserts ok {
  if (!ok) throw Error("Tracking evidence unavailable");
}
export async function hash(text: string) {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return new Uint8Array(bytes).toHex();
}

const numeric = (value: unknown): value is string =>
  typeof value === "string" && /^[1-9][0-9]{0,29}$/.test(value);
const title = (issue: number) => REPO + " #" + issue;
export { title as trackingTitle };
export const scopeData = (site: CloudSite) =>
  JSON.stringify([
    site.origin,
    site.projectId,
    site.issueTypeId,
    site.spaceId,
    site.parentId,
    site.accountId,
    ...(site.cloudId ? [site.cloudId] : []),
  ]);
export const storageText = (text: string) =>
  text.replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const label = (issue: number) => "floorp-steward-" + issue;
const jira = "/rest/api/3/issue";
const wiki = "/wiki/api/v2/pages";
const document = (text: string, peer: string) => ({
  type: "doc",
  version: 1,
  content: [{
    type: "paragraph",
    content: [
      { type: "text", text },
      ...(peer
        ? [{
          type: "text",
          text: " · " + peer,
          marks: [{ type: "link", attrs: { href: peer } }],
        }]
        : []),
    ],
  }],
});
const expectedText = (text: string, peer: string) =>
  peer ? JSON.stringify([text, peer]) : text;

function adfText(value: unknown): string {
  const doc = value as ReturnType<typeof document>;
  const paragraph = doc?.content?.[0];
  const node = paragraph?.content?.[0];
  ensure(
    exactFields(doc, ["type", "version", "content"]) &&
      Array.isArray(doc.content) && doc.type === "doc" && doc.version === 1 &&
      doc.content.length === 1 &&
      exactFields(paragraph, ["type", "content"]) &&
      Array.isArray(paragraph.content) && paragraph.type === "paragraph" &&
      [1, 2].includes(paragraph.content.length) &&
      exactFields(node, ["type", "text"]) && node.type === "text" &&
      typeof node.text === "string",
  );
  if (paragraph.content.length === 1) return node.text;
  const link = paragraph.content[1];
  ensure(
    exactFields(link, ["type", "text", "marks"]) && link.type === "text" &&
      Array.isArray(link.marks) && link.marks.length === 1,
  );
  const mark = link.marks[0];
  ensure(
    exactFields(mark, ["type", "attrs"]) && exactFields(mark.attrs, ["href"]) &&
      mark.type === "link" && typeof mark.attrs?.href === "string" &&
      link.text === " · " + mark.attrs.href,
  );
  return expectedText(node.text, mark.attrs.href);
}

export class CloudTracking {
  constructor(
    private site: CloudSite,
    private send: Transport,
    private timeoutMs = 15000,
  ) {
    const url = new URL(site.origin);
    ensure(
      Number.isSafeInteger(timeoutMs) && timeoutMs > 0 &&
        url.protocol === "https:" && url.origin === site.origin &&
        site.accountId.trim() &&
        [site.projectId, site.issueTypeId, site.spaceId, site.parentId].every(
          numeric,
        ),
    );
  }

  // Authentication is owned by the injected transport. Never follow service links.
  private async json(path: string, method = "GET", body?: object) {
    return await beforeDeadline(
      performance.now() + this.timeoutMs,
      (signal) => this.read(path, method, body, signal),
    );
  }

  private async read(
    path: string,
    method: string,
    body: object | undefined,
    signal: AbortSignal,
  ) {
    const request = new Request(trackingEndpoint(this.site, path), {
      method,
      headers: {
        accept: "application/json",
        "content-type": "application/json",
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal,
      cache: "no-store",
      redirect: "error",
      credentials: "omit",
    });
    const res = await this.send(request);
    if (
      signal.aborted || res.redirected ||
      (path.startsWith(wiki + "?") && res.headers.has("link")) ||
      (res.url && res.url !== request.url) ||
      !(res.status === 200 || (method === "POST" && res.status === 201)) ||
      !/^application\/json(?:;|$)/i.test(
        res.headers.get("content-type") ?? "",
      ) ||
      !res.body
    ) {
      void res.body?.cancel().catch(() => {});
      throw Error("Tracking response rejected");
    }
    let size = 0;
    const stream = res.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          size += chunk.length;
          ensure(size <= 2 ** 20);
          controller.enqueue(chunk);
        },
      }),
      { signal: request.signal },
    );
    const value = parseUniqueJson(
      new Uint8Array(await new Response(stream).arrayBuffer()),
    );
    ensure(value && typeof value === "object" && !Array.isArray(value));
    return value;
  }

  // Search is only used to detect a collision or locate a lost creation
  // receipt. Missing search results never prove that a request did not commit.
  private async find(
    service: Service,
    target: number | string,
  ): Promise<string | undefined> {
    let rows;
    if (service === "jira") {
      ensure(typeof target === "number");
      const query = new URLSearchParams({
        jql: "project = " + this.site.projectId + ' AND labels = "' +
          label(target) + '"',
        fields: "id",
        maxResults: "2",
      });
      const r = await this.json("/rest/api/3/search/jql?" + query);
      ensure(
        r.isLast === true && r.nextPageToken == null &&
          (r.warningMessages === undefined ||
            (Array.isArray(r.warningMessages) &&
              r.warningMessages.length === 0)),
      );
      rows = r.issues;
    } else {
      const query = new URLSearchParams({
        "space-id": this.site.spaceId,
        status: "current",
        title: typeof target === "string" ? target : title(target),
        limit: "2",
      });
      const r = await this.json(wiki + "?" + query);
      ensure(
        r._links === undefined ||
          (r._links && typeof r._links === "object" &&
            !Array.isArray(r._links) && r._links.next == null),
      );
      rows = r.results;
    }
    ensure(Array.isArray(rows) && rows.length <= 1);
    if (!rows.length) return;
    ensure(numeric(rows[0]?.id));
    return rows[0].id;
  }

  private async task(issue: number, id: string) {
    ensure(numeric(id));
    const item = await this.json(
      jira + "/" + id +
        "?fields=project,issuetype,labels,summary,description,creator,updated",
    );
    const f = item.fields;
    ensure(
      item.id === id && typeof item.key === "string" &&
        /^[A-Z][A-Z0-9_]*-[1-9][0-9]*$/.test(item.key) &&
        f?.project?.id === this.site.projectId &&
        f.issuetype?.id === this.site.issueTypeId &&
        f.creator?.accountId === this.site.accountId &&
        f.summary === title(issue) &&
        Array.isArray(f.labels) && f.labels.includes(label(issue)) &&
        typeof f.updated === "string" && Number.isFinite(Date.parse(f.updated)),
    );
    return {
      id,
      key: String(item.key),
      version: Date.parse(f.updated),
      bodyHash: await hash(adfText(f.description)),
    };
  }

  private async page(pageTitle: string, id: string) {
    ensure(numeric(id));
    const p = await this.json(wiki + "/" + id + "?body-format=storage");
    const content = p.body?.storage?.value;
    ensure(
      p.id === id && p.spaceId === this.site.spaceId &&
        p.parentId === this.site.parentId && p.status === "current" &&
        p.title === pageTitle &&
        p.version?.authorId === this.site.accountId &&
        Number.isSafeInteger(p.version.number) && p.version.number > 0 &&
        typeof content === "string",
    );
    return { id, version: Number(p.version.number), content: String(content) };
  }

  async prepare(
    service: Service,
    issue: number,
    message: string,
    prior?: RemoteVersion,
    peer = "",
  ): Promise<Write> {
    if (service === "jira") {
      if (!prior) ensure(!await this.find(service, issue));
      if (prior) {
        const current = await this.task(issue, prior.id);
        ensure(
          current.version === prior.version && current.key === prior.key &&
            current.bodyHash === prior.bodyHash,
        );
        // Never replace a Jira description or a manual workflow transition.
        return {
          method: "POST",
          path: jira + "/" + prior.id + "/comment",
          body: { body: document(message, peer) },
          expected: expectedText(message, peer),
        };
      }
      return {
        method: "POST",
        path: jira,
        expected: expectedText(message, peer),
        body: {
          fields: {
            project: { id: this.site.projectId },
            issuetype: { id: this.site.issueTypeId },
            summary: title(issue),
            labels: [label(issue)],
            description: document(message, peer),
          },
        },
      };
    }
    // Peer URLs are constructed from the validated origin and ledger IDs.
    const link = peer ? ' · <a href="' + peer + '">' + peer + "</a>" : "";
    const entry = "<p>" + storageText(message) + link + "</p>";
    return this.preparePage(title(issue), entry, prior);
  }

  // Only internal renderers supply storage markup. Keep the previous version
  // intact and let the remote version check reject edits racing this read.
  async preparePage(
    pageTitle: string,
    entry: string,
    prior?: RemoteVersion,
  ): Promise<Write> {
    if (!prior) ensure(!await this.find("confluence", pageTitle));
    let prefix = "";
    if (prior) {
      const page = await this.page(pageTitle, prior.id);
      ensure(
        page.version === prior.version &&
          await hash(page.content) === prior.bodyHash,
      );
      prefix = page.content;
    }
    const expected = prefix + entry;
    ensure(new TextEncoder().encode(expected).length < 2 ** 20);
    const body = {
      title: pageTitle,
      status: "current",
      body: { representation: "storage", value: expected },
    };
    return prior
      ? {
        method: "PUT",
        path: wiki + "/" + prior.id,
        expected,
        body: { ...body, id: prior.id, version: { number: prior.version + 1 } },
      }
      : {
        method: "POST",
        path: wiki,
        expected,
        body: {
          ...body,
          spaceId: this.site.spaceId,
          parentId: this.site.parentId,
        },
      };
  }

  async write(write: Write): Promise<string> {
    const response = await this.json(write.path, write.method, write.body);
    ensure(numeric(response.id));
    return response.id;
  }

  // Later appends must preserve the original prefix. Never return the rest
  // of the page, even when the current revision belongs to this account.
  async readAppend(
    issue: number,
    prior: RemoteVersion,
    result: RemoteVersion,
    start: number,
    end: number,
  ) {
    ensure(
      prior.id === result.id && prior.version + 1 === result.version &&
        Number.isSafeInteger(start) && Number.isSafeInteger(end) &&
        start >= 0 && end > start,
    );
    const page = await this.page(title(issue), result.id);
    ensure(
      page.version >= result.version && page.content.length >= end &&
        (page.version > result.version || page.content.length === end) &&
        await hash(page.content.slice(0, start)) === prior.bodyHash &&
        await hash(page.content.slice(0, end)) === result.bodyHash,
    );
    return page.content.slice(start, end);
  }

  private async comment(id: string, expected: string, hint?: string) {
    const path = jira + "/" + id + "/comment";
    if (hint) {
      const comment = await this.json(path + "/" + hint);
      ensure(
        comment.id === hint &&
          comment.author?.accountId === this.site.accountId &&
          await hash(adfText(comment.body)) === expected,
      );
      return hint;
    }
    const seen = new Set<string>();
    let total: number | undefined, match: string | undefined;
    do {
      const list = await this.json(
        path + "?orderBy=-created&maxResults=100&startAt=" + seen.size,
      );
      ensure(
        list.startAt === seen.size && Array.isArray(list.comments) &&
          list.comments.length && Number.isSafeInteger(list.total) &&
          (total === undefined || list.total === total),
      );
      total = Number(list.total);
      ensure(seen.size + list.comments.length <= total);
      for (const c of list.comments) {
        ensure(numeric(c.id) && !seen.has(c.id));
        seen.add(c.id);
        if (
          c.author?.accountId === this.site.accountId &&
          await hash(adfText(c.body)) === expected
        ) {
          ensure(!match);
          match = c.id;
        }
      }
    } while (seen.size < total);
    ensure(match);
    return match;
  }

  async confirm(intent: Intent, hint?: string): Promise<RemoteVersion> {
    const { service, issue, prior, expectedBodyHash } = intent;
    if (service === "jira") {
      // A successful POST identifies a candidate but does not establish
      // uniqueness. A missing search result is also inconclusive.
      const id = prior?.id ?? await this.find(service, issue);
      ensure(numeric(id) && (prior || !hint || hint === id));
      const task = await this.task(issue, id);
      ensure(task.bodyHash === (prior?.bodyHash ?? expectedBodyHash));
      const ref = prior ? await this.comment(id, expectedBodyHash, hint) : id;
      return {
        ...task,
        receipt: "jira/" + id + "/" + (prior ? "comment/" : "issue/") + ref,
      };
    }
    return this.confirmPage(title(issue), prior, expectedBodyHash, hint);
  }

  async confirmPage(
    pageTitle: string,
    prior: RemoteVersion | undefined,
    expectedBodyHash: string,
    hint?: string,
  ): Promise<RemoteVersion> {
    const id = prior?.id ?? await this.find("confluence", pageTitle);
    ensure(numeric(id));
    const page = await this.page(pageTitle, id);
    ensure(
      (!hint || hint === page.id) &&
        page.version === (prior?.version ?? 0) + 1 &&
        await hash(page.content) === expectedBodyHash,
    );
    return {
      id,
      key: id,
      version: page.version,
      bodyHash: expectedBodyHash,
      receipt: "confluence/" + id + "/" + page.version,
    };
  }
}
