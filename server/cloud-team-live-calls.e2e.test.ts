// A real Team Cloud whose operator lets Users hold a Live call (OMB_LIVE_MEMBERS=1): a User calls the bots they chat
// with, in the conversations they see, and knows of no call but their own. Off, or through another provider, calls stay
// an admin's.
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchCloudSendFixture, type CloudSendFixture, type CloudTeamFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { startFakeOpenAiLive, type FakeOpenAiLive } from "./testing/fake-openai-live.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { openSse } from "./testing/sse.ts";

const ADA = { email: "ada@acme.test", role: "member" as const };
const CLEO = { email: "cleo@acme.test", role: "member" as const };
const SDP = "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n";
const LACKS_ADMIN = { status: 403, body: { errorKey: "serverError.auth.lacksScope" } };
const MISSING = { status: 404, body: { error: "That bot or chat does not exist." } };

let fx: CloudSendFixture, team: CloudTeamFixture, live: FakeOpenAiLive;
let owner = "", ada = "", cleo = "";
let botId = "", threadId = "";

const start = (token: string, body: Record<string, unknown> = {}) => team.as(token, "POST", "/api/live/session", { botId, threadId, sdp: SDP, client: "web", ...body });
const end = (token: string, callId: string) => team.as(token, "POST", "/api/live/call/end", { callId });
const running = async (token: string) => (await team.as(token, "GET", "/api/live/call")).body.call;
/** What Ada may do with the bot; null hides it from her. */
const share = async (level: "chat" | "view" | null) =>
  expect((await team.as(owner, "PUT", `/api/bots/${botId}/access`, { everyone: "none", people: { ...(level ? { [ADA.email]: level } : {}), [CLEO.email]: "chat" } })).status).toBe(200);

beforeAll(async () => {
  live = await startFakeOpenAiLive();
  fx = await launchCloudSendFixture({ onePasswordToken: "ops_fake-team-live", team: { id: "team-acme-1", name: "Acme", alone: true,
    env: { OMB_OPENAI_LIVE_URL: live.url, OMB_OPENAI_LIVE_KEY: "sk-fake-team-live", OMB_LIVE_MEMBERS: "1" } } });
  team = fx.team!;
  owner = (await team.pair({ email: "olive@acme.test", role: "owner" })).token!;
  ada = (await team.pair(ADA)).token!;
  cleo = (await team.pair(CLEO)).token!;
  const made = await team.as(owner, "POST", "/api/bots", { name: "Plans" });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  ({ id: botId, threadId } = made.body.bot);
  await share("chat");
}, hostTimeout(180_000));

afterAll(async () => {
  await fx?.close();
  await live?.stop();
}, hostTimeout(60_000));

it("gives a User a call of their own, tells their app when the line is up, and lets them hang up", async () => {
  const stream = await openSse(`${team.base}/api/events`, { ...fx.edge, authorization: `Bearer ${ada}` });
  const other = await openSse(`${team.base}/api/events`, { ...fx.edge, authorization: `Bearer ${cleo}` });
  try {
    const started = await start(ada);
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    const { callId } = started.body.call;
    const session = live.sessions.at(-1)!;
    await live.waitForAttach(session.id);
    live.emit(session.id, { type: "session.started" });
    await stream.until((frame) => frame.kind === "live.call" && frame.call?.callId === callId && frame.call.status === "live");
    expect(await running(ada)).toMatchObject({ callId });

    // One line for the server: another User hears it is busy, not whose call it is, and cannot end it.
    const busy = await start(cleo);
    expect(busy).toMatchObject({ status: 409 });
    expect(busy.body).not.toHaveProperty("activeCall");
    expect(await running(cleo)).toBeNull();
    expect((await end(cleo, callId)).status).toBe(404);
    expect(await running(owner)).toMatchObject({ callId });

    expect(await end(ada, callId)).toMatchObject({ status: 200, body: { call: { status: "ended" } } });
    await stream.until((frame) => frame.kind === "live.call" && frame.call?.callId === callId && frame.call.status === "ended");
    expect(other.frames.filter((frame) => frame.kind === "live.call")).toEqual([]);
  } finally {
    stream.close();
    other.close();
  }
}, hostTimeout(60_000));

it("opens no session in another person's private conversation, or with a bot the User does not see or may only view", async () => {
  const before = live.sessions.length;
  const own = await team.as(cleo, "POST", `/api/bots/${botId}/tasks`, { title: "Mine" });
  expect(own.status, JSON.stringify(own.body)).toBe(201);
  const cleos = (own.body.task ?? own.body).threadId as string;
  expect(cleos).toMatch(/^[\w-]+$/);
  // A named conversation is refused as the body is read, before the route sees it.
  expect((await start(ada, { threadId: cleos })).status).toBe(400);
  for (const level of [null, "view"] as const) {
    await share(level);
    expect(await start(ada, { threadId: undefined })).toMatchObject(MISSING);
  }
  await share("chat");
  expect(live.sessions).toHaveLength(before);
}, hostTimeout(60_000));

it("sends nothing more to the bot once the User may no longer chat with it", async () => {
  const started = await start(ada);
  expect(started.status, JSON.stringify(started.body)).toBe(201);
  const session = live.sessions.at(-1)!;
  await live.waitForAttach(session.id);
  live.emit(session.id, { type: "session.started" });
  await share(null);
  live.emit(session.id, { type: "session.input_transcript.delta", delta: "what is planned", start_ms: 100, end_ms: 900 });
  live.emit(session.id, { type: "session.delegation.created", offset_ms: 950, delegation: { id: "del_1", target: "client", type: "delegation" } });
  await expect.poll(() => running(owner), { timeout: 15_000 }).toBeNull();
  const lines = await team.as(owner, "GET", `/api/threads/${threadId}/messages`);
  expect(JSON.stringify(lines.body)).not.toContain("what is planned");
  await share("chat");
}, hostTimeout(60_000));

it("leaves the call settings, and every provider but OpenAI, to an admin", async () => {
  expect(await team.as(ada, "PATCH", "/api/live/settings", { voice: "ash" })).toMatchObject(LACKS_ADMIN);
  expect(await team.as(ada, "POST", "/api/live/relay", {})).toMatchObject(LACKS_ADMIN);
  expect((await team.as(owner, "PATCH", "/api/live/settings", { provider: "gemini" })).status).toBe(200);
  expect(await start(ada)).toMatchObject({ status: 403, body: { error: expect.stringContaining("Gemini") } });
  expect((await team.as(owner, "PATCH", "/api/live/settings", { provider: "openai" })).status).toBe(200);
}, hostTimeout(60_000));

it("is off unless the operator turns it on", async () => {
  await team.relaunch({ OMB_LIVE_MEMBERS: "" });
  for (const [method, path] of [["POST", "/api/live/session"], ["POST", "/api/live/call/end"], ["GET", "/api/live/call"]] as const)
    expect(await team.as(ada, method, path, method === "POST" ? {} : undefined), path).toMatchObject(LACKS_ADMIN);
}, hostTimeout(120_000));
