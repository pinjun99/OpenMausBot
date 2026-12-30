// The boxed Local VM's host-side stand-in: the mount a boxed engine starts, and what the engine's harness proxy
// reaches through it, against a stand-in MCP server in the child seat.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { harnessMcpTokenEnv } from "./harness-mcp-token.ts";
import { SPAWNED_PROXIES } from "./proxy-paths.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { forgetLocalVmComputers, localVmComputerTools, localVmComputerTurn } from "./local-vm-computer-rpc.ts";

const THREAD = "thread-vm-test";
const GENERATION = "gen-vm-test";
const TOKEN = "turn-capability-token";
const CONTROL = { url: "http://127.0.0.1:8799/api/internal/computer-control?botId=bot", token: TOKEN };
const HARNESS = "http://127.0.0.1:8799";

const FAKE_CHILD = [
  `const tag = process.argv[2] ?? "";`,
  `let buf = "";`,
  `const reply = (m) => process.stdout.write(JSON.stringify(m) + "\\n");`,
  `process.stdin.on("data", (c) => {`,
  `  buf += c; let i;`,
  `  while ((i = buf.indexOf("\\n")) !== -1) {`,
  `    const line = buf.slice(0, i); buf = buf.slice(i + 1);`,
  `    if (!line.trim()) continue;`,
  `    let f; try { f = JSON.parse(line); } catch { continue; }`,
  `    if (f.method === "initialize") reply({ jsonrpc: "2.0", id: f.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake-cua-" + tag, version: "1" } } });`,
  `    else if (f.method === "tools/list") reply({ jsonrpc: "2.0", id: f.id, result: { tools: [{ name: "screenshot-" + tag }] } });`,
  `    else if (f.method === "tools/call") reply({ jsonrpc: "2.0", id: f.id, result: { content: [{ type: "text", text: "did " + f.params.name + " on " + tag }] } });`,
  `  }`,
  `});`,
].join("\n");

describe("the boxed Local VM's host-side proxy", () => {
  let home = "";
  let harness: Server;
  let harnessUrl = "";
  let shim: ChildProcess | null = null;
  const relayed: Array<{ auth: string | null; body: { method?: string; params?: { name?: string } } }> = [];
  const gate = { held: false, blockedReason: "the person is holding the desktop right now" };
  let mountedThread = THREAD;
  let mountedGeneration = GENERATION;
  const waiting = new Map<number, (message: unknown) => void>();

  const call = (method: string, params: unknown = {}, id = 1): Promise<any> => new Promise((resolve, reject) => {
    const timer = setTimeout(() => { waiting.delete(id); reject(new Error(`no answer to ${method} #${id}`)); }, 20_000);
    timer.unref?.();
    waiting.set(id, (message) => { clearTimeout(timer); resolve(message); });
    shim!.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });

  const serve = (tag: string) =>
    localVmComputerTools(THREAD, GENERATION, CONTROL, HARNESS, {
      runtime: "docker", container: `omb-vm-${tag}`, command: process.execPath,
      args: [join(home, "fake-cua.mjs"), tag],
    });

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "omb-vm-rpc-"));
    writeFileSync(join(home, "fake-cua.mjs"), FAKE_CHILD);
    harness = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", async () => {
        const parsed = JSON.parse(body) as { method?: string; params?: { name?: string } };
        relayed.push({ auth: req.headers.authorization ?? null, body: parsed });
        await localVmComputerTurn({
          body: parsed, res,
          json: (_r, status, payload) => {
            if (res.writableEnded) throw new Error("the response was already ended");
            res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(payload));
          },
          threadId: mountedThread,
          generation: mountedGeneration,
          assertActive: () => {},
          takeSequence: () => 1,
          gate: async () => ({ held: gate.held, helpOpen: false, ...(gate.held ? { blockedReason: gate.blockedReason } : {}) }),
          personCame: () => gate.held,
        });
      });
    });
    await new Promise<void>((resolve) => harness.listen(0, "127.0.0.1", resolve));
    harnessUrl = `http://127.0.0.1:${(harness.address() as { port: number }).port}`;
    shim = spawn(process.execPath, ["--experimental-strip-types", SPAWNED_PROXIES.harnessMcp, "computer"], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", OMB_HARNESS_URL: harnessUrl, [harnessMcpTokenEnv("computer")]: TOKEN },
      stdio: ["pipe", "pipe", "ignore"],
    });
    let buffer = "";
    shim.stdout!.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      let newline: number;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (!line.trim()) continue;
        let message: { id?: unknown } | null = null;
        try { message = JSON.parse(line); } catch { continue; }
        if (message && typeof message.id === "number" && waiting.has(message.id)) waiting.get(message.id)!(message);
      }
    });
  });

  afterAll(async () => {
    await waitForExit(shim ?? undefined, { signal: "SIGKILL" });
    forgetLocalVmComputers();
    harness.closeAllConnections();
    await new Promise<void>((resolve) => harness.close(() => resolve()));
    removeTempDir(home);
  });

  beforeEach(() => {
    forgetLocalVmComputers();
    gate.held = false;
    mountedThread = THREAD;
    mountedGeneration = GENERATION;
    serve("a");
  });

  it("the boxed mount is the cloud computer's shim with the turn's capability, and registers the Local VM target", () => {
    const mount = serve("a");
    expect(mount.command).toBe(process.execPath);
    expect(mount.args).toEqual([expect.stringMatching(/harness-mcp-proxy\.(?:ts|js)$/), "computer"]);
    expect(mount.env.OMB_HARNESS_URL).toBe(HARNESS);
    expect(mount.env[harnessMcpTokenEnv("computer")]).toBe(TOKEN);
    expect(mount.platform).toBe("linux");
  });

  it("the engine's shim reaches the Local VM proxy's tools with the turn's capability", async () => {
    await expect(call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "engine", version: "1" } })).resolves.toMatchObject({ result: { serverInfo: { name: "openmausbot-computer" } } });
    await expect(call("tools/list", {}, 2)).resolves.toEqual({ jsonrpc: "2.0", id: 2, result: { tools: [{ name: "screenshot-a" }] } });
    await expect(call("tools/call", { name: "screenshot", arguments: {} }, 3)).resolves.toEqual({ jsonrpc: "2.0", id: 3, result: { content: [{ type: "text", text: "did screenshot on a" }] } });
    expect(relayed.at(-2)).toMatchObject({ auth: `Bearer ${TOKEN}`, body: { method: "tools/list" } });
    expect(relayed.at(-1)).toMatchObject({ auth: `Bearer ${TOKEN}`, body: { method: "tools/call", params: { name: "screenshot" } } });
  });

  it("a person holding the desktop refuses the call without it reaching the Local VM", async () => {
    gate.held = true;
    await expect(call("tools/call", { name: "screenshot" }, 12)).resolves.toMatchObject({
      jsonrpc: "2.0", id: 12, result: { isError: true },
    });
  });

  it("a turn of a thread with no Local VM answers 403", async () => {
    mountedThread = "other-thread";
    const response = await fetch(harnessUrl + "/api/internal/computer/mcp", { method: "POST", body: JSON.stringify({ method: "tools/list" }) });
    expect(response.status).toBe(403);
    await response.text();
  });

  it("a later generation of the same thread cannot use the previous turn's Local VM mount", async () => {
    mountedGeneration = "other-gen";
    const response = await fetch(harnessUrl + "/api/internal/computer/mcp", { method: "POST", body: JSON.stringify({ method: "tools/list" }) });
    expect(response.status).toBe(403);
    await response.text();
  });
});
