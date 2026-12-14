import {
  type KnowledgeApproval,
  type KnowledgeOptions,
  previewKnowledge,
} from "../knowledge_delivery.ts";
import { NotSent, type Operation } from "../outbox.ts";
import { pages, site } from "./services.ts";

type Page = {
  id: string;
  title: string;
  value: string;
  version: number;
  authorId: string;
};
function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Unexpected knowledge request");
}

// Synthetic pages keyed by remote identifier. One space can have many features.
export class KnowledgeFixture {
  approvals = new Map<number, KnowledgeApproval>();
  pages = new Map<string, Page>();
  writes: string[] = [];
  reads = 0;
  lose = false;
  hidden = false;
  duringRead = () => {};
  duringWrite = () => {};
  async review(op: Operation) {
    const { feature, source, knowledgeId } = JSON.parse(op.payload);
    const projection = {
      feature,
      source,
      summary: "審査文 <&> " + knowledgeId,
      reviewer: "掲載担当",
    };
    const preview = await previewKnowledge(op, site, projection);
    this.approvals.set(op.id, {
      ...projection,
      approvedDigest: preview.digest,
    });
    return preview;
  }
  options(): KnowledgeOptions {
    return {
      site: { ...site },
      send: (req) => this.http(req),
      reviewed: (id) => this.approvals.get(id) ?? null,
      canWrite: () => true,
      canRetain: () => true,
    };
  }
  async http(req: Request) {
    const url = new URL(req.url), path = url.pathname;
    check(
      url.origin === site.origin && req.redirect === "error" &&
        req.credentials === "omit" && !req.headers.has("authorization"),
    );
    if (req.method === "GET") {
      this.reads++;
      this.duringRead();
      if (path === pages) {
        check(
          url.searchParams.get("space-id") === site.spaceId &&
            url.searchParams.get("status") === "current",
        );
        const title = url.searchParams.get("title");
        const results = [...this.pages.values()].filter((p) =>
          p.title === title
        ).map((p) => ({ id: p.id }));
        return Response.json({ results: this.hidden ? [] : results });
      }
      const p = this.pages.get(path.slice(pages.length + 1));
      if (!p || this.hidden) return new Response(null, { status: 404 });
      check(
        path === pages + "/" + p.id &&
          url.searchParams.get("body-format") === "storage",
      );
      return Response.json({
        id: p.id,
        title: p.title,
        status: "current",
        spaceId: site.spaceId,
        parentId: site.parentId,
        version: { number: p.version, authorId: p.authorId },
        body: { storage: { value: p.value } },
      });
    }
    this.writes.push(req.method + " " + path);
    this.duringWrite();
    const body = await req.json();
    check(body.status === "current" && body.body.representation === "storage");
    const title = body.title;
    let id: string, version: number;
    if (req.method === "POST") {
      check(
        path === pages && body.spaceId === site.spaceId &&
          body.parentId === site.parentId,
      );
      check(![...this.pages.values()].some((p) => p.title === title));
      id = String(100 + this.pages.size);
      version = 1;
    } else {
      id = body.id;
      const page = this.pages.get(id);
      check(
        req.method === "PUT" && path === pages + "/" + id && page &&
          page.title === title,
      );
      version = body.version.number;
      if (version !== page.version + 1) {
        return new Response(null, { status: 409 });
      }
    }
    this.pages.set(id, {
      id,
      title,
      version,
      authorId: site.accountId,
      value: body.body.value,
    });
    if (this.lose) throw new NotSent("synthetic response lost");
    return Response.json({ id }, { status: req.method === "POST" ? 201 : 200 });
  }
}
