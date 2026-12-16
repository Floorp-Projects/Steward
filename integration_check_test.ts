import {
  floorpCloudId,
  trackingEndpoint,
  trackingTransport,
} from "./atlassian_route.ts";
import { CloudTracking } from "./tracking_cloud.ts";
import {
  checkConfluence,
  checkDiscord,
  checkTracking,
} from "./integration_check.ts";
const signal = new AbortController().signal;
const chat = {
  accountId: "32",
  guildId: "24",
  channelId: "43",
  emergencyId: "44",
};
const tracker = {
  cloudId: floorpCloudId,
  origin: "https://example-steward.atlassian.net",
  accountId: "operator",
  projectId: "1",
  issueTypeId: "2",
  spaceId: "3",
  parentId: "4",
};
async function rejects(run: () => Promise<unknown>) {
  try {
    await run();
  } catch (e) {
    if (!String(e).includes("fixture")) return;
  }
  throw Error("Expected safe failure");
}
function replies(expected: string, values: unknown[]) {
  return (req: Request) => {
    if (
      req.method !== "GET" || req.credentials !== "omit" ||
      req.redirect !== "error" ||
      !req.headers.get("authorization")?.startsWith(expected) ||
      req.url.includes("fixture")
    ) throw Error("fixture");
    return Promise.resolve(Response.json(values.shift()));
  };
}
Deno.test("Discord preflight binds bot and both channels without reading conversation history", async () => {
  const bot = { id: "32", bot: true },
    room = { id: "43", guild_id: "24", type: 15 },
    em = { id: "44", guild_id: "24", type: 0 };
  const run = (items: unknown[]) =>
    checkDiscord(chat, "fixture", signal, replies("Bot ", items));
  await run([bot, room, em]);
  await rejects(() => run([{ ...bot, bot: false }, room, em]));
  await rejects(() => run([bot, room, { ...em, guild_id: "25" }]));
  await rejects(() => run([bot, room, { ...em, type: 15 }]));
});
Deno.test("Atlassian preflight rejects unapproved sites, wrong parents and missing permissions", async () => {
  const me = { active: true, accountId: "operator" },
    project = { id: "1" },
    metadata = { issueTypes: [{ id: "2", subtask: false }] };
  const yes = { havePermission: true };
  const rights = {
    permissions: {
      BROWSE_PROJECTS: yes,
      CREATE_ISSUES: yes,
      ADD_COMMENTS: yes,
      DELETE_ISSUES: { havePermission: false },
    },
  };
  const parent = { id: "4", spaceId: "3", status: "current" };
  const run = (items: unknown[], config = tracker) =>
    checkTracking(
      config,
      "bot@example.com",
      "fixture",
      signal,
      replies("Basic ", items),
    );
  await run([me, project, metadata, rights, parent]);
  await rejects(() =>
    run([me, { ...project, ...metadata }, { issueTypes: [] }, rights, parent])
  );
  await rejects(() =>
    run([me, project, { values: [{ id: "2", subtask: true }] }, rights, parent])
  );
  for (const deletion of [yes, undefined]) {
    await rejects(() =>
      run([me, project, metadata, {
        permissions: { ...rights.permissions, DELETE_ISSUES: deletion },
      }, parent])
    );
  }
  await rejects(() =>
    run([me, project, metadata, rights, parent], {
      ...tracker,
      origin: "https://other.atlassian.net",
    })
  );
  await rejects(() => run([me, project, metadata, {}, parent]));
  await rejects(() =>
    run([me, project, metadata, rights, { ...parent, spaceId: "7" }])
  );
  await rejects(() =>
    run([{ ...me, active: false }, project, metadata, rights, parent])
  );
});
Deno.test("No retries or downstream calls after an ambiguous integration response", async () => {
  let count = 0;
  await rejects(() =>
    checkDiscord(chat, "fixture", signal, () => {
      count++;
      return Promise.resolve(new Response(null, { status: 302 }));
    })
  );
  if (count !== 1) throw Error();
});

Deno.test("Scoped credentials select the two product gateways without trying an alternate site", async () => {
  const cloudId = floorpCloudId;
  const yes = { havePermission: true };
  const send = replies("Basic ", [{ active: true, accountId: "operator" }, {
    id: "1",
  }, {
    values: [{ id: "2", subtask: false }],
  }, {
    permissions: {
      BROWSE_PROJECTS: yes,
      CREATE_ISSUES: yes,
      ADD_COMMENTS: yes,
      DELETE_ISSUES: { havePermission: false },
    },
  }, { id: "4", spaceId: "3", status: "current" }]);
  await checkTracking(
    { ...tracker, cloudId },
    "bot@example.com",
    { jira: "j", confluence: "c" },
    signal,
    (req) => {
      const product = req.url.includes("/wiki/") ? "confluence" : "jira";
      if (
        req.headers.get("authorization") !==
          "Basic " +
            btoa("bot@example.com:" + (product === "jira" ? "j" : "c")) ||
        !req.url.startsWith(
          "https://api.atlassian.com/ex/" + product + "/" + cloudId + "/",
        )
      ) throw Error();
      return send(req);
    },
  );
});
Deno.test("Production tracking only forwards approved operations to the corresponding gateway", async () => {
  const seen: string[] = [];
  const token = { jira: "j", confluence: "c" };
  const send = trackingTransport(
    tracker.cloudId,
    "bot@example.com",
    token,
    async (req) => {
      const product = req.url.includes("/wiki/") ? "confluence" : "jira";
      if (
        req.headers.get("authorization") !==
          "Basic " + btoa("bot@example.com:" + token[product])
      ) throw Error("fixture");
      if (req.body) await req.json();
      seen.push(req.method + " " + req.url);
      return Response.json({ id: "34" });
    },
  );
  const cloud = new CloudTracking(tracker, send);
  for (
    const [method, path] of [
      ["POST", "/rest/api/3/issue"],
      ["POST", "/rest/api/3/issue/12/comment"],
      ["POST", "/wiki/api/v2/pages"],
      ["PUT", "/wiki/api/v2/pages/34"],
      ["GET", "/rest/api/3/search/jql?maxResults=1"],
      ["GET", "/wiki/api/v2/pages/34?body-format=storage"],
    ] as const
  ) {
    if (method === "GET") {
      await send(
        new Request(trackingEndpoint(tracker, path), {
          redirect: "error",
          credentials: "omit",
        }),
      );
    } else if (
      await cloud.write({ method, path, body: {}, expected: "" }) !== "34"
    ) throw Error();
    const product = path.startsWith("/wiki") ? "confluence" : "jira";
    if (
      seen.shift() !==
        method + " https://api.atlassian.com/ex/" + product + "/" +
          tracker.cloudId + path
    ) throw Error();
  }
  for (
    const cloudId of [
      undefined,
      "direct",
      "../invalid",
      "22222222-2222-3333-4444-555555555555",
    ]
  ) {
    await rejects(() =>
      new CloudTracking({ ...tracker, cloudId }, send).write({
        method: "POST",
        path: "/rest/api/3/issue",
        body: {},
        expected: "",
      })
    );
  }
  for (
    const path of [
      "/rest/api/3/user",
      "/wiki/api/v2/pages/34",
      "/rest/api/3/issue/12/comment?override=true",
      "/rest/api/3/../../../issue",
    ]
  ) {
    await rejects(() =>
      cloud.write({ method: "POST", path, body: {}, expected: "" })
    );
  }
  if (seen.length) throw Error();
});
Deno.test("Jira 401 does not retry against the tenant", async () => {
  const seen: string[] = [];
  await rejects(() =>
    checkTracking(tracker, "bot@example.com", "fixture", signal, (req) => {
      seen.push(req.url);
      return Promise.resolve(new Response(null, { status: 401 }));
    })
  );
  if (
    seen.length !== 1 ||
    seen[0] !==
      "https://api.atlassian.com/ex/jira/" + tracker.cloudId +
        "/rest/api/3/myself"
  ) throw Error();
});
Deno.test("Confluence parent can be verified separately with no Jira calls", async () => {
  const visited: string[] = [];
  await checkConfluence(
    tracker,
    "bot@example.com",
    "fixture",
    signal,
    (req) => {
      visited.push(req.url);
      return replies("Basic ", [{
        id: tracker.parentId,
        spaceId: tracker.spaceId,
        status: "current",
      }])(req);
    },
  );
  if (
    visited.length !== 1 ||
    visited[0] !==
      "https://api.atlassian.com/ex/confluence/" + floorpCloudId +
        "/wiki/api/v2/pages/" + tracker.parentId
  ) throw Error();
});
