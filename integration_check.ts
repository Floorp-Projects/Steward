import {
  atlassianEndpoint,
  floorpSite as site,
  productAuth,
  type ProductTokens,
} from "./atlassian_route.ts";
import { discordId } from "./discord_id.ts";
import { providerJson, type Send } from "./provider_json.ts";
import type { CloudSite } from "./tracking_cloud.ts";
const discord = "https://discord.com/api/v10";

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
  config: Readonly<CloudSite & { cloudId: string }>,
  email: string,
  token: ProductTokens,
  signal: AbortSignal,
  send: Send = fetch,
) {
  await checkJira(config, email, token, signal, send);
  await checkConfluence(config, email, token, signal, send);
  return { jira: true, parentReadable: true };
}
type Gateway = { origin: string; cloudId: string };
const numeric = (x: string) => /^[1-9]\d{0,29}$/.test(x);
export async function checkJira(
  config: Readonly<
    Gateway & Pick<CloudSite, "accountId" | "projectId" | "issueTypeId">
  >,
  email: string,
  token: ProductTokens,
  signal: AbortSignal,
  send: Send = fetch,
) {
  const { origin, accountId, projectId, issueTypeId } = config;
  requireMatch(
    origin === site && accountId && numeric(projectId) && numeric(issueTypeId),
  );
  const get = reader(
    atlassianEndpoint("jira", config.cloudId),
    productAuth(email, token, "jira"),
    signal,
    send,
  );
  const me = await get("/rest/api/3/myself");
  requireMatch(me.accountId === accountId && me.active === true);
  const project = await get("/rest/api/3/project/" + projectId);
  requireMatch(project.id === projectId);
  const metadata = await get(
    "/rest/api/3/issue/createmeta/" + projectId + "/issuetypes?maxResults=50",
  );
  const types = metadata.issueTypes ?? metadata.values;
  requireMatch(
    Array.isArray(types) &&
      types.some((t) => t?.id === issueTypeId && t.subtask === false),
  );
  const permissions = await get(
    "/rest/api/3/mypermissions?projectId=" + projectId +
      "&permissions=BROWSE_PROJECTS,CREATE_ISSUES,ADD_COMMENTS,DELETE_ISSUES",
  );
  const grants = permissions.permissions as Record<
    string,
    { havePermission: boolean }
  >;
  requireMatch(
    grants?.DELETE_ISSUES?.havePermission === false &&
      ["BROWSE_PROJECTS", "CREATE_ISSUES", "ADD_COMMENTS"].every((p) =>
        grants?.[p]?.havePermission === true
      ),
  );
}
export async function checkConfluence(
  config: Readonly<Gateway & Pick<CloudSite, "spaceId" | "parentId">>,
  email: string,
  token: ProductTokens,
  signal: AbortSignal,
  send: Send = fetch,
) {
  const { origin, spaceId, parentId } = config;
  requireMatch(origin === site && numeric(spaceId) && numeric(parentId));
  const wiki = reader(
    atlassianEndpoint("confluence", config.cloudId),
    productAuth(email, token, "confluence"),
    signal,
    send,
  );
  const parent = await wiki("/wiki/api/v2/pages/" + parentId);
  requireMatch(
    parent.id === parentId && parent.spaceId === spaceId &&
      parent.status === "current",
  );
}
