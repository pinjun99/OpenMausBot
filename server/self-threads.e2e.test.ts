// Who may open a job on itself (start_thread), end to end on the scripted engine. Only a person's own request may: a
// teammate's hand-off and a job the bot opened on itself finish their own work, so a chain can't grow outside the depth,
// budget and stop of the request it serves. The tool's description says so; the server enforces it again here.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import { request } from "../scripts/mcp-server.ts";

const SETTLED = "Your downstream room requests have settled.";

it("opens threads on a bot only for a person's own request, never from a hand-off or a job it opened itself", async () => {
  const session = await launchVerificationServer(process.env, undefined, undefined, undefined, undefined, { scripted: true });
  const cli = (...args: string[]) => runControlOmb(args, { env: { OPENMAUSBOT_URL: session.info.url } }) as Promise<any>;
  const api = (path: string, body?: unknown, method = "POST") =>
    request(path, body === undefined ? {} : { method, body: JSON.stringify(body) }, session.info.url) as Promise<any>;
  try {
    const asker = (await cli("new-bot", "--name", "Asker")).bot;
    const books = (await cli("new-bot", "--name", "Books")).bot;
    const planPath = join(session.info.dataDir, "room-plan.json");
    const open = (title: string, message: string, expectError: boolean) => ({ tool: "start_thread", arguments: { title, message }, expectError });
    // The fixture runs the first unused entry that matches, and a follow-up's text still holds its parent's marker (a
    // resumed turn quotes the request; an opened thread names its source thread, titled by "J2-JOB: …"). The parent's
    // evidence is written only when its turn ends, which can be after the follow-up starts, so each follow-up comes first.
    writeFileSync(planPath, JSON.stringify({
      [asker.id]: { script: [
        { key: "J1-DONE", match: [SETTLED, "J1-JOB"], reply: "J1-DONE: Books checked the ledgers." },
        { key: "J1", match: ["J1-JOB"], steps: [{ arguments: { bot_ids: [books.id], message: "J1-ASK: check each ledger, one thread per ledger" } }], reply: "J1: asked Books." },
      ] },
      [books.id]: { script: [
        { key: "J1-ASK", match: ["J1-ASK"], steps: [open("Ledger 1", "J1-SELF: check ledger 1", true)], reply: "J1-ASK: checked both ledgers here." },
        { key: "J2-SELF", match: ["J2-SELF"], steps: [open("Sub-ledger", "J2-DEEPER: check the sub-ledger", true)], reply: "J2-SELF: ledger A balances." },
        { key: "J2", match: ["J2-JOB"], steps: [open("Ledger A", "J2-SELF: check ledger A", false)], reply: "J2: opened Ledger A." },
      ] },
    }));
    const evidence = (): any[] => existsSync(`${planPath}.evidence.jsonl`)
      ? readFileSync(`${planPath}.evidence.jsonl`, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
    const result = (key: string) => evidence().find((turn) => turn.planKey === key)?.evidence.find((entry: any) => entry.step?.tool === "start_thread")?.response.result;
    const titles = async () => ((await api("/api/bots")).bots.find((bot: any) => bot.id === books.id).tasks as any[]).map((task) => task.title);

    // A teammate's hand-off: the work is done in the hand-off's thread.
    await cli("send", "--bot", asker.id, "--task", asker.activeTaskId, "--text", "J1-JOB: have Books check the ledgers");
    await expect.poll(() => evidence().some((turn) => turn.planKey === "J1-DONE"), { timeout: 20_000 }).toBe(true);
    expect(result("J1-ASK").isError).toBe(true);
    expect(JSON.stringify(result("J1-ASK"))).toContain("Only a person's own request can open separate threads on yourself");

    // The person's own request opens a job; that job opens no more.
    await cli("send", "--bot", books.id, "--task", books.activeTaskId, "--text", "J2-JOB: open one thread per ledger");
    await expect.poll(() => ["J2", "J2-SELF"].every((key) => evidence().some((turn) => turn.planKey === key)), { timeout: 20_000 }).toBe(true);
    expect(result("J2").isError).toBeFalsy();
    expect(result("J2-SELF").isError).toBe(true);
    expect(await titles()).toContain("Ledger A");
    expect(await titles()).not.toContain("Ledger 1");
    expect(await titles()).not.toContain("Sub-ledger");
    expect(evidence().some((turn) => turn.planKey === undefined)).toBe(false);
  } finally {
    await session.close();
  }
}, 90_000);

it("opens a thread for a person's request steered into a hand-off result turn, and still refuses a bot-only request then", async () => {
  const session = await launchVerificationServer(process.env, undefined, undefined, undefined, undefined, { scripted: true });
  const cli = (...args: string[]) => runControlOmb(args, { env: { OPENMAUSBOT_URL: session.info.url } }) as Promise<any>;
  const api = (path: string, body?: unknown, method = "POST") =>
    request(path, body === undefined ? {} : { method, body: JSON.stringify(body) }, session.info.url) as Promise<any>;
  try {
    const asker = (await cli("new-bot", "--name", "Asker")).bot;
    const books = (await cli("new-bot", "--name", "Books")).bot;
    const planPath = join(session.info.dataDir, "room-plan.json");
    const midGate = join(session.info.dataDir, "mid-turn.gate");
    const open = (title: string, message: string, expectError: boolean, gateFile?: string) =>
      ({ ...(gateFile ? { gateFile } : {}), tool: "start_thread", arguments: { title, message }, expectError });
    writeFileSync(planPath, JSON.stringify({
      [asker.id]: { script: [
        { key: "MID-OPENED", match: ["MID-OPEN"], reply: "MID-OPENED: continuing in Successor." },
        { key: "MID-DONE", match: [SETTLED, "MID-JOB"], steps: [open("Successor", "MID-OPEN: continue in a fresh conversation", false, midGate)], reply: "MID-DONE: opened Successor." },
        { key: "MID", match: ["MID-JOB"], steps: [{ arguments: { bot_ids: [books.id], message: "MID-ASK: check the ledgers" } }], reply: "MID: asked Books." },
        { key: "BOT-DONE", match: [SETTLED, "BOT-JOB"], steps: [open("Bot chain", "BOT-OPEN: open another thread", true)], reply: "BOT-DONE: stayed here." },
        { key: "BOT", match: ["BOT-JOB"], steps: [{ arguments: { bot_ids: [books.id], message: "BOT-ASK: check the ledgers" } }], reply: "BOT: asked Books." },
        { key: "IDLE-OPENED", match: ["IDLE-OPEN"], reply: "IDLE-OPENED: continuing in After idle." },
        { key: "IDLE-OPEN", match: ["IDLE-PERSON"], steps: [open("After idle", "IDLE-OPEN: continue in a fresh conversation", false)], reply: "IDLE-OPEN: opened After idle." },
        { key: "IDLE-DONE", match: [SETTLED, "IDLE-JOB"], steps: [open("Idle chain", "IDLE-BOT: open another thread", true)], reply: "IDLE-DONE: recorded the result." },
        { key: "IDLE", match: ["IDLE-JOB"], steps: [{ arguments: { bot_ids: [books.id], message: "IDLE-TEAM: check the ledgers" } }], reply: "IDLE: asked Books." },
      ] },
      [books.id]: { script: [
        { key: "MID-ASK", match: ["MID-ASK"], reply: "MID-ASK: ledgers check out." },
        { key: "BOT-ASK", match: ["BOT-ASK"], reply: "BOT-ASK: ledgers check out." },
        { key: "IDLE-TEAM", match: ["IDLE-TEAM"], reply: "IDLE-TEAM: ledgers check out." },
      ] },
    }));
    const evidence = (): any[] => existsSync(`${planPath}.evidence.jsonl`)
      ? readFileSync(`${planPath}.evidence.jsonl`, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
    const result = (key: string) => evidence().find((turn) => turn.planKey === key)?.evidence.find((entry: any) => entry.step?.tool === "start_thread")?.response.result;
    const titles = async (botId: string) => ((await api("/api/bots")).bots.find((bot: any) => bot.id === botId).tasks as any[]).map((task) => task.title);
    const busy = async (botId: string) => (await api("/api/bots")).bots.find((bot: any) => bot.id === botId).busy;
    const messages = async (threadId: string) => (await api(`/api/threads/${threadId}/messages`)).messages as any[];

    await cli("send", "--bot", asker.id, "--task", asker.activeTaskId, "--text", "MID-JOB: have Books check the ledgers");
    await expect.poll(() => evidence().some((turn) => turn.planKey === "MID"), { timeout: 20_000 }).toBe(true);
    await expect.poll(() => busy(asker.id), { timeout: 20_000 }).toBe(true);
    const steered = await api(`/api/bots/${asker.id}/messages`, { text: "MID-STEER: open a new conversation and continue there", threadId: asker.activeTaskId });
    expect(steered.steered).toBe(true);
    expect(steered.message).toMatchObject({ role: "user", kind: "text", steered: true });
    expect(steered.message.peerAsk).toBeUndefined();
    writeFileSync(midGate, "steer recorded");
    await expect.poll(() => evidence().some((turn) => turn.planKey === "MID-DONE"), { timeout: 20_000 }).toBe(true);
    expect(result("MID-DONE").isError).toBeFalsy();
    expect(await titles(asker.id)).toContain("Successor");
    expect((await messages(asker.activeTaskId)).some((line) => line.role === "user" && line.steered && line.text?.includes("MID-STEER"))).toBe(true);
    await expect.poll(() => busy(asker.id), { timeout: 20_000 }).toBe(false);

    await cli("send", "--bot", asker.id, "--task", asker.activeTaskId, "--text", "BOT-JOB: have Books check the ledgers");
    await expect.poll(() => evidence().some((turn) => turn.planKey === "BOT-DONE"), { timeout: 20_000 }).toBe(true);
    expect(result("BOT-DONE").isError).toBe(true);
    expect(JSON.stringify(result("BOT-DONE"))).toContain("Only a person's own request can open separate threads on yourself");
    expect(await titles(asker.id)).not.toContain("Bot chain");
    await expect.poll(() => busy(asker.id), { timeout: 20_000 }).toBe(false);

    await cli("send", "--bot", asker.id, "--task", asker.activeTaskId, "--text", "IDLE-JOB: have Books check the ledgers");
    await expect.poll(() => evidence().some((turn) => turn.planKey === "IDLE-DONE"), { timeout: 20_000 }).toBe(true);
    expect(result("IDLE-DONE").isError).toBe(true);
    expect(await titles(asker.id)).not.toContain("Idle chain");
    expect(await titles(asker.id)).not.toContain("After idle");
    await expect.poll(() => busy(asker.id), { timeout: 20_000 }).toBe(false);
    await cli("send", "--bot", asker.id, "--task", asker.activeTaskId, "--text", "IDLE-PERSON: open a new conversation and continue there");
    await expect.poll(() => evidence().some((turn) => turn.planKey === "IDLE-OPEN"), { timeout: 20_000 }).toBe(true);
    expect(result("IDLE-OPEN").isError).toBeFalsy();
    expect(await titles(asker.id)).toContain("After idle");
    expect(evidence().some((turn) => turn.planKey === undefined)).toBe(false);
  } finally {
    await session.close();
  }
}, 120_000);
