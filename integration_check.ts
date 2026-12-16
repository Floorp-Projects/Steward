import { discordId } from "./discord_id.ts";
import { providerJson, type Send } from "./provider_json.ts";
import type { CloudSite } from "./tracking_cloud.ts";
const discord = "https://discord.com/api/v10";
const site = "https://example-steward.atlassian.net";
function requireMatch(ok: unknown): asserts ok {
  if (!ok) throw Error("Integration identity mismatch");
}

// Preflight only. No redirects, credential forwarding or access to messages.
function reader(
  origin: string,
  authorization: string,
  signal: AbortSignal,
  send: Send,
) {
  return (path: string) =>
    providerJson(
      (req) => {
        requireMatch(
          req.method === "GET" && req.url === origin + path &&
            new URL(req.url).origin === new URL(origin).origin,
        );
        req.headers.set("Authorization", authorization);
        return send(req);
      },
      origin + path,
      signal,
    );
}

export async function checkDiscord(
  config: {
    accountId: string;
    guildId: string;
    channelId: string;
    emergencyId: string;
  },
  token: string,
  signal: AbortSignal,
  send: Send = fetch,
) {
  const { accountId, guildId, channelId, emergencyId } = config;
  requireMatch(
    [accountId, guildId, channelId, emergencyId].every(discordId) &&
      channelId !== emergencyId && token && !/\s/.test(token),
  );
  const get = reader(discord, "Bot " + token, signal, send);
  const me = await get("/users/@me");
  requireMatch(me.bot === true && me.id === accountId);
  for (const id of [channelId, emergencyId]) {
    const room = await get("/channels/" + id);
    requireMatch(
      room.id === id && room.guild_id === guildId &&
        (room.type === 0 || (id === channelId && room.type === 15)),
    );
  }
  return { bot: true, channels: 2 };
}

export async function checkTracking(
  config: Readonly<CloudSite & { cloudId?: string }>,
  email: string,
  token: string,
  signal: AbortSignal,
  send: Send = fetch,
) {
  const { origin, accountId, projectId, issueTypeId, spaceId, parentId } =
    config;
  requireMatch(
    origin === site && accountId &&
      [projectId, issueTypeId, spaceId, parentId].every((x) =>
        /^[1-9]\d{0,29}$/.test(x)
      ) && /^[^\s:]+@[^\s:]+$/.test(email) && token && !/\s/.test(token),
  );
  const auth = "Basic " +
    new TextEncoder().encode(email + ":" + token).toBase64();
  const { cloudId } = config;
  if (cloudId !== undefined) {
    requireMatch(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(cloudId));
  }
  const endpoint = (product: string) =>
    cloudId ? "https://api.atlassian.com/ex/" + product + "/" + cloudId : site;
  const get = reader(endpoint("jira"), auth, signal, send);
  const wiki = reader(endpoint("confluence"), auth, signal, send);
  const me = await get("/rest/api/3/myself");
  requireMatch(me.accountId === accountId && me.active === true);
  const project = await get(
    "/rest/api/3/project/" + projectId + "?expand=issueTypes",
  );
  requireMatch(
    project.id === projectId && Array.isArray(project.issueTypes) &&
      project.issueTypes.some((x) =>
        x?.id === issueTypeId && x.subtask === false
      ),
  );
  const permissions = await get(
    "/rest/api/3/mypermissions?projectId=" + projectId +
      "&permissions=BROWSE_PROJECTS,CREATE_ISSUES,ADD_COMMENTS",
  );
  const grants = permissions.permissions as Record<
    string,
    { havePermission: boolean }
  >;
  requireMatch(
    ["BROWSE_PROJECTS", "CREATE_ISSUES", "ADD_COMMENTS"].every((p) =>
      grants?.[p]?.havePermission === true
    ),
  );
  const parent = await wiki("/wiki/api/v2/pages/" + parentId);
  requireMatch(
    parent.id === parentId && parent.spaceId === spaceId &&
      parent.status === "current",
  );
  return { jira: true, parentReadable: true };
}
