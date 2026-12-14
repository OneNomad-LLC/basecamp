import { z } from "zod";
import { notificationSettingsSchema, updateNotificationSettingsInputSchema, channelListSchema, channelSchema, channelTestSchema, createChannelInputSchema, deliveryListSchema, smtpRemovedSchema, smtpStateSchema, smtpTestInputSchema, smtpTestSchema, updateChannelInputSchema, updateSmtpInputSchema } from "../entities/notification.ts";
import { idPrefixes } from "../ids.ts";
import { access, defineRoute, deleted } from "./define.ts";
import { projectParams } from "./projects.ts";

export const channelParams = z.object({ channel: z.string().min(1).max(100).describe("The channel's id (`ntf_...`) or name.") });
export const projectChannelParams = projectParams.extend(channelParams.shape);

const project = "/v1/projects/{project}/notifications";
const server = "/v1/notifications";

// A project's channels: its admins manage them (the role floor is admin, as for domains).
export const list = defineRoute({
  operationId: "notificationsList", method: "GET", path: `${project}/channels`, access: access.scope("deploy"), params: projectParams, response: channelListSchema,
  summary: "List a project's notification channels (webhooks and email) with the events each hears about. A webhook's address is shown masked. Needs a project admin.",
});
export const create = defineRoute({
  operationId: "notificationsCreate", method: "POST", path: `${project}/channels`, access: access.scope("deploy"), params: projectParams, body: createChannelInputSchema, successStatus: 201, response: channelSchema, errors: ["conflict"],
  summary: "Add a channel to a project: a webhook (Slack, Discord or plain JSON) or an email list (needs the owner's SMTP settings). It hears about deploy failures, apps going down and recovering, cron failures and backup failures of the project; each can be turned off. Needs a project admin.",
});
export const update = defineRoute({
  operationId: "notificationsUpdate", method: "PATCH", path: `${project}/channels/{channel}`, access: access.scope("deploy"), params: projectChannelParams, body: updateChannelInputSchema, response: channelSchema, errors: ["conflict"],
  summary: "Change a channel's name, address, format, recipients or the events it hears about. Fields left out are kept. Needs a project admin.",
});
export const remove = defineRoute({
  operationId: "notificationsDelete", method: "DELETE", path: `${project}/channels/{channel}`, access: access.scope("deploy"), params: projectChannelParams, response: deleted(idPrefixes.notificationTarget, "DeletedNotificationChannel"),
  summary: "Delete a channel and its delivery history. Needs a project admin.",
});
export const test = defineRoute({
  operationId: "notificationsTest", method: "POST", path: `${project}/channels/{channel}/test`, access: access.scope("deploy"), params: projectChannelParams, response: channelTestSchema,
  summary: "Send a test message to a channel now and say whether it arrived. Needs a project admin.",
});
export const deliveries = defineRoute({
  operationId: "notificationsDeliveries", method: "GET", path: `${project}/deliveries`, access: access.scope("deploy"), params: projectParams, response: deliveryListSchema,
  summary: "The project's most recent notification deliveries: which event went to which channel, whether it arrived, how many tries it took and why it failed. Needs a project admin.",
});

// The server's channels: the owner's, for the server's own events (a platform backup failure) and every project's.
export const serverList = defineRoute({
  operationId: "notificationsServerList", method: "GET", path: `${server}/channels`, access: access.scope("deploy"), response: channelListSchema,
  summary: "List the server's notification channels. They hear the server's own events (such as a platform backup failure) and every project's. Owner only.",
});
export const serverCreate = defineRoute({
  operationId: "notificationsServerCreate", method: "POST", path: `${server}/channels`, access: access.scope("deploy"), body: createChannelInputSchema, successStatus: 201, response: channelSchema, errors: ["conflict"],
  summary: "Add a server channel: a webhook or an email list that hears the server's own events and every project's (one channel with `app.down` covers every app, present and future). Owner only.",
});
export const serverUpdate = defineRoute({
  operationId: "notificationsServerUpdate", method: "PATCH", path: `${server}/channels/{channel}`, access: access.scope("deploy"), params: channelParams, body: updateChannelInputSchema, response: channelSchema, errors: ["conflict"],
  summary: "Change a server channel. Owner only.",
});
export const serverRemove = defineRoute({
  operationId: "notificationsServerDelete", method: "DELETE", path: `${server}/channels/{channel}`, access: access.scope("deploy"), params: channelParams, response: deleted(idPrefixes.notificationTarget, "DeletedServerNotificationChannel"),
  summary: "Delete a server channel and its delivery history. Owner only.",
});
export const serverTest = defineRoute({
  operationId: "notificationsServerTest", method: "POST", path: `${server}/channels/{channel}/test`, access: access.scope("deploy"), params: channelParams, response: channelTestSchema,
  summary: "Send a test message to a server channel now. Owner only.",
});
export const serverDeliveries = defineRoute({
  operationId: "notificationsServerDeliveries", method: "GET", path: `${server}/deliveries`, access: access.scope("deploy"), response: deliveryListSchema,
  summary: "The most recent deliveries of the server's channels. Owner only.",
});

export const settingsGet = defineRoute({
  operationId: "notificationsSettingsGet", method: "GET", path: `${server}/settings`, access: access.scope("deploy"), response: notificationSettingsSchema,
  summary: "The owner's notification switches: whether webhooks may go to private network addresses. Owner only.",
});
export const settingsUpdate = defineRoute({
  operationId: "notificationsSettingsUpdate", method: "PATCH", path: `${server}/settings`, access: access.scope("deploy"), body: updateNotificationSettingsInputSchema, response: notificationSettingsSchema,
  summary: "Allow or refuse webhooks to private, loopback and link-local addresses (default refuse). Turn it on only for a receiver on your own network. Owner only.",
});

export const smtpGet = defineRoute({
  operationId: "notificationsSmtpGet", method: "GET", path: `${server}/smtp`, access: access.scope("deploy"), response: smtpStateSchema,
  summary: "The SMTP settings email channels send through (the password is never shown). Owner only.",
});
export const smtpUpdate = defineRoute({
  operationId: "notificationsSmtpUpdate", method: "PATCH", path: `${server}/smtp`, access: access.scope("deploy"), body: updateSmtpInputSchema, response: smtpStateSchema,
  summary: "Set the SMTP settings: host, port, TLS mode, user, password and the sender address. Leave the password out to keep the saved one. Owner only.",
});
export const smtpRemove = defineRoute({
  operationId: "notificationsSmtpDelete", method: "DELETE", path: `${server}/smtp`, access: access.scope("deploy"), response: smtpRemovedSchema,
  summary: "Remove the SMTP settings. Email channels stay but cannot send until settings are saved again. Owner only.",
});
export const smtpTest = defineRoute({
  operationId: "notificationsSmtpTest", method: "POST", path: `${server}/smtp/test`, access: access.scope("deploy"), body: smtpTestInputSchema, response: smtpTestSchema,
  summary: "Send a test email through the saved SMTP settings, to the given address or the caller's own. Owner only.",
});
