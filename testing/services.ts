import {
  floorpCloudId,
  floorpSite,
  trackingTransport,
} from "../atlassian_route.ts";
import { NotSent } from "../outbox.ts";
import type { TrackingOptions } from "../tracking.ts";
import type { Queue } from "../queue.ts";
import type { DiscordTarget } from "../discord_delivery_store.ts";
function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Unexpected fixture request");
}
export const site = {
  origin: "https://tracking.invalid",
  accountId: "synthetic-bot",
  projectId: "110",
  issueTypeId: "120",
  spaceId: "130",
  parentId: "140",
};
export const task = "/rest/api/3/issue", pages = "/wiki/api/v2/pages";
const author = { accountId: site.accountId };
export const comment = task + "/23/comment";
export const updated = "2026-01-01T00:00:00Z";

// Synthetic HTTP transport only. No credentials, external URLs or requests.
export class TrackingFixture {
  constructor(
    private issue = 88,
    private origin = site.origin,
    private jira = { id: "23", key: "DEMO-1" },
  ) {}
  writes: string[] = [];
  reads = 0;
  tasks: { id: string }[] = [];
  pageIds: { id: string }[] = [];
  description = {};
  fields: Record<string, unknown> = {};
  page = "";
  pageVersion = 0;
  comments: { id: string; body: unknown; author: { accountId: string } }[] = [];
  lose = false;
  conflict = false;
  allow = true;
  options(q: Queue): TrackingOptions {
    return {
      site: {
        ...site,
        origin: this.origin,
        ...(this.origin === floorpSite ? { cloudId: floorpCloudId } : {}),
      },
      outbox: q.outbox,
      stages: { queued: "受付", working: "作業中" },
      send: this.origin === floorpSite
        ? trackingTransport(
          floorpCloudId,
          "bot@example.invalid",
          "fixture",
          (r) => this.http(r),
        )
        : (r) => this.http(r),
      canWrite: () => this.allow,
    };
  }
  async http(req: Request) {
    const url = new URL(req.url);
    if (this.origin === floorpSite) {
      const product = url.pathname.includes("/wiki/") ? "confluence" : "jira";
      const base = "/ex/" + product + "/" + floorpCloudId;
      check(
        url.origin === "https://api.atlassian.com" &&
          url.pathname.startsWith(base + "/"),
      );
      check(
        req.headers.get("authorization") ===
          "Basic " + btoa("bot@example.invalid:fixture"),
      );
      url.pathname = url.pathname.slice(base.length);
    } else {
      check(url.origin === this.origin && !req.headers.has("authorization"));
    }
    const path = url.pathname;
    check(
      req.redirect === "error" &&
        req.credentials === "omit",
    );
    const comment = task + "/" + this.jira.id + "/comment";
    if (req.method === "GET") {
      this.reads++;
      if (path === "/rest/api/3/search/jql") {
        check(
          url.searchParams.get("jql")?.includes("floorp-steward-" + this.issue),
        );
        return Response.json({ isLast: true, issues: this.tasks });
      }
      if (path === pages) {
        check(url.searchParams.get("space-id") === site.spaceId);
        return Response.json({ results: this.pageIds });
      }
      if (path === task + "/" + this.jira.id) {
        return Response.json({
          ...this.jira,
          fields: {
            ...this.fields,
            description: this.description,
            creator: author,
          },
        });
      }
      if (path === comment) {
        const startAt = Number(url.searchParams.get("startAt"));
        return Response.json({
          comments: this.comments.slice(startAt, startAt + 1),
          total: this.comments.length,
          startAt,
        });
      }
      const receipt = this.comments.find((c) => path === comment + "/" + c.id);
      if (receipt) return Response.json(receipt);
      if (path === pages + "/25") {
        check(url.searchParams.get("body-format") === "storage");
        return Response.json({
          id: "25",
          title: "Floorp-Projects/Floorp #" + this.issue,
          parentId: site.parentId,
          spaceId: site.spaceId,
          status: "current",
          version: { number: this.pageVersion, authorId: site.accountId },
          body: { storage: { value: this.page } },
        });
      }
      return new Response(null, { status: 404 });
    }
    this.writes.push(req.method + " " + path);
    const body = await req.json();
    check(!JSON.stringify(body).includes("excluded-note"));
    let id: string;
    if (path === task && req.method === "POST") {
      check(
        body.fields.project.id === site.projectId &&
          body.fields.issuetype.id === site.issueTypeId,
      );
      this.fields = { ...body.fields, updated };
      this.description = body.fields.description;
      id = this.jira.id;
      this.tasks.push({ id });
    } else if (path === comment && req.method === "POST") {
      id = String(27 + this.comments.length);
      this.comments.push({ id, body: body.body, author });
    } else if (path === pages && req.method === "POST") {
      check(body.parentId === site.parentId && body.spaceId === site.spaceId);
      this.page = body.body.value;
      this.pageVersion = 1;
      id = "25";
      this.pageIds.push({ id });
    } else if (path === pages + "/25" && req.method === "PUT") {
      check(body.id === "25" && body.version.number === this.pageVersion + 1);
      if (this.conflict) {
        this.page += "<p>manual</p>";
        this.pageVersion++;
        return new Response(null, { status: 409 });
      }
      this.page = body.body.value;
      this.pageVersion++;
      id = "25";
    } else throw Error("Unexpected method");
    if (this.lose) throw new NotSent("synthetic transport lost response");
    return Response.json({ id }, { status: req.method === "POST" ? 201 : 200 });
  }
}

export const target: DiscordTarget = {
  issue: 900001,
  account: "bot-1",
  channel: "channel-1",
  thread: "thread-1",
  generation: 1,
  accountId: "11",
  guildId: "22",
  channelId: "33",
  threadId: "44",
};

const api = "https://discord.com/api/v10";
export const messages = api + "/channels/44/messages";

export class DiscordFixture {
  calls: Request[] = [];
  posts: {
    content: string;
    nonce: string;
    enforce_nonce: boolean;
    message_reference?: { message_id: string; fail_if_not_exists: boolean };
    allowed_mentions: unknown;
  }[] = [];
  rows: {
    id: string;
    content: string;
    channel_id: string;
    type: number;
    message_reference?: { message_id: string };
    author: { id: string; bot: boolean };
  }[] = [];
  bot = { id: target.accountId, bot: true };
  channel = {
    id: "44",
    parent_id: "33",
    guild_id: "22",
    type: 11,
    thread_metadata: { archived: false, locked: false },
  };
  loseReply = false;
  hideRecent = false;
  candidate?: string;
  duringChannel = () => {};
  duringPost = () => {};
  allowed = true;
  destination: DiscordTarget | null = target;
  async request(req: Request) {
    this.calls.push(req);
    if (req.method === "POST" && req.url === messages) {
      const body = await req.json();
      this.posts.push(body);
      this.duringPost();
      const row = {
        id: String(100 + this.rows.length),
        type: body.message_reference ? 19 : 0,
        message_reference: body.message_reference,
        content: body.content,
        channel_id: "44",
        author: this.bot,
      };
      this.rows.push(row);
      if (this.loseReply) throw new NotSent("lost response after commit");
      return Response.json({ ...row, nonce: body.nonce });
    }
    if (req.method === "GET") {
      if (req.url === api + "/users/@me") return Response.json(this.bot);
      if (req.url === api + "/channels/44") {
        this.duringChannel();
        return Response.json(this.channel);
      }
      if (req.url === messages + "?limit=100") {
        return Response.json(this.hideRecent ? [] : this.rows);
      }
      const row = this.rows.find((r) => req.url === messages + "/" + r.id);
      if (row) return Response.json(row);
    }
    return new Response(null, { status: 404 });
  }
}
