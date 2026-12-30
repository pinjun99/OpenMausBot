// A Local VM computer's proxy process, kept on the host: a boxed engine cannot reach the Docker socket (mounting it
// would be root-equivalent), so the engine gets the cloud computer's mount instead — the harness MCP proxy it starts
// dials the harness gate, and POST /api/internal/computer/mcp serves this proxy's tools for a turn whose capability
// names no Boat. The child speaks the same stdio MCP the engine would have spawned.
import { spawn, type ChildProcess } from "node:child_process";
import type { ServerResponse } from "node:http";

import { CUA_SOCKET, type LocalVmTarget, type Runtime } from "./container-computer.ts";
import { CONTROL_CALL_STOPPED, CONTROL_CALL_STOPPED_BY_PERSON, controlRefusal, type ControlState } from "./control-client.ts";
import { COMPUTER_PROXY_TIMEOUT_MS } from "./harness-budget.ts";
import { harnessMcpTokenEnv } from "./harness-mcp-token.ts";
import { augmentedPath } from "./env-path.ts";
import { createLineSplitter } from "./mcp-bridge.ts";
import { WATCH_EVERY_MS } from "./mcp-call-watch.ts";
import { AGENTS_NODE_FLAG, SPAWNED_PROXIES } from "./proxy-paths.ts";

/** An idle child is dropped; the next call starts a new one. */
const CHILD_IDLE_MS = 10 * 60_000;
/** A child that has not finished its MCP handshake in this long is dead enough (runtime down, container gone). */
const CHILD_START_MS = 30_000;
/** A child whose input was closed cancels its call and ends by itself; one still there after this long is killed. */
const CHILD_END_MS = 2_000;
const CONNECTION_LOST = "The Local VM's connection was interrupted. Take a fresh screenshot before repeating anything whose result is uncertain.";

interface LocalVmHostTarget {
  runtime: Runtime;
  container: string;
  generation: string;
  control: { url: string; token: string };
  journal?: "desk";
  discovery?: string;
  command?: string;
  args?: readonly string[];
}

interface Pending {
  resolve(value: Record<string, unknown>): void;
  reject(error: Error): void;
}

interface Child {
  proc: ChildProcess;
  ready: Promise<void>;
  rpc(method: string, params: unknown, cancel?: AbortSignal): Promise<Record<string, unknown>>;
  end(): void;
  runtime: Runtime;
  container: string;
  generation: string;
}

const targets = new Map<string, LocalVmHostTarget>();
const children = new Map<string, Child>();
/** Per thread: the desktop's calls in arrival order; one entry each, replaced by the next call. */
const queues = new Map<string, Promise<unknown>>();

/** Test seam: forget every target and child. */
export function forgetLocalVmComputers(): void {
  for (const threadId of children.keys()) dropChild(threadId);
  targets.clear();
  queues.clear();
}

/** True only when this thread's host bridge was mounted for this turn, and for the container the capability names. */
export function localVmComputerServes(threadId: string, generation: string, container?: string): boolean {
  const target = targets.get(threadId);
  return Boolean(target && target.generation === generation && (container === undefined || target.container === container));
}

export function noteLocalVmDiscovery(threadId: string, discovery: string): void {
  const target = targets.get(threadId);
  if (target) target.discovery = discovery;
}

/** The turn's thread serves its Local VM computer's tools from here: remembers the target and drops a child that
 * points at another one. Returns the mount a boxed engine starts instead of the stdio proxy. */
export function localVmComputerTools(
  threadId: string,
  generation: string,
  control: { url: string; token: string },
  harnessUrl: string,
  target: Omit<LocalVmHostTarget, "generation" | "control">,
): { command: string; args: string[]; env: Record<string, string>; platform: "linux" } {
  targets.set(threadId, { ...target, generation, control });
  const child = children.get(threadId);
  if (child && (child.container !== target.container || child.runtime !== target.runtime || child.generation !== generation)) dropChild(threadId);
  return {
    command: process.execPath,
    args: [SPAWNED_PROXIES.harnessMcp, "computer"],
    env: { ...AGENTS_NODE_FLAG, OMB_HARNESS_URL: harnessUrl, [harnessMcpTokenEnv("computer")]: control.token },
    platform: "linux",
  };
}

const failedResult = (text: string) => ({ content: [{ type: "text", text }], isError: true });
const failure = (error: unknown) => failedResult(error instanceof Error ? error.message : String(error));
const wasStopped = (result: Record<string, unknown>) => (result.content as { text?: unknown }[] | undefined)?.[0]?.text === CONTROL_CALL_STOPPED;
const unanswered = (text: string) => Object.assign(new Error(text), { unanswered: true });

/** Serves the internal computer calls of a boxed Local VM turn from the host's proxy, and always ends the response:
 * 403 when that thread has none mounted for this generation. A tools/call passes `gate` when its turn comes in the thread's queue. */
export async function localVmComputerTurn(turn: {
  body: { method?: unknown; params?: unknown };
  res: ServerResponse;
  json(res: ServerResponse, status: number, payload: unknown): void;
  threadId: string;
  generation: string;
  vmContainer?: string;
  assertActive(): void;
  takeSequence(): number;
  gate(since: number): Promise<ControlState>;
  personCame(since: number): boolean;
  signal?: AbortSignal;
}): Promise<void> {
  const method = turn.body.method;
  if ((method !== "tools/list" && method !== "tools/call") || !localVmComputerServes(turn.threadId, turn.generation, turn.vmContainer)) {
    turn.json(turn.res, 403, { error: "this turn has no Local VM" });
    return;
  }
  turn.assertActive();
  const arrivedAt = turn.takeSequence();
  const timeout = AbortSignal.timeout(COMPUTER_PROXY_TIMEOUT_MS - 5_000);
  const signal = turn.signal ? AbortSignal.any([timeout, turn.signal]) : timeout;
  let sent = false;
  const interrupted = () => new Error(timeout.aborted
    ? (sent ? "The Local VM did not answer in time. Its result was not confirmed." : "The Local VM request timed out before it reached the desktop.")
    : (sent ? "The turn ended while the Local VM was working, so the result was not confirmed." : "The turn ended before this call reached the Local VM, so nothing was run."));
  const previous = queues.get(turn.threadId) ?? Promise.resolve();
  const queued = previous.then(async (): Promise<Record<string, unknown>> => {
    if (signal.aborted) throw interrupted();
    const child = await childFor(turn.threadId, targets.get(turn.threadId)!);
    if (method === "tools/call") {
      const state = await turn.gate(arrivedAt);
      if (state.held) return failedResult(controlRefusal(state));
      turn.assertActive();
    }
    try {
      if (signal.aborted) throw interrupted();
      sent = true;
      const retire = () => { if (children.get(turn.threadId) === child) dropChild(turn.threadId); };
      timeout.addEventListener("abort", retire, { once: true });
      const taken = new AbortController();
      const watch = method === "tools/call" ? setInterval(() => { if (turn.personCame(arrivedAt)) taken.abort(); }, WATCH_EVERY_MS) : undefined;
      try {
        const result = await child.rpc(method, turn.body.params ?? {}, method === "tools/call" ? AbortSignal.any([signal, taken.signal]) : undefined);
        return taken.signal.aborted && wasStopped(result) ? failedResult(CONTROL_CALL_STOPPED_BY_PERSON) : result;
      } finally {
        clearInterval(watch);
        timeout.removeEventListener("abort", retire);
      }
    } catch (error) {
      if (method === "tools/list") throw error;
      if ((error as { unanswered?: true }).unanswered && children.get(turn.threadId) === child) dropChild(turn.threadId);
      return failure(error);
    }
  });
  const nextQueue = queued.then(() => undefined, () => undefined);
  queues.set(turn.threadId, nextQueue);
  void nextQueue.finally(() => { if (queues.get(turn.threadId) === nextQueue) queues.delete(turn.threadId); });
  let onAbort: () => void = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(interrupted());
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    turn.json(turn.res, 200, { result: await Promise.race([queued, aborted]) });
  } catch (error) {
    if (method === "tools/list") throw error;
    turn.json(turn.res, 200, { result: failure(error) });
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

function dropChild(threadId: string): void {
  const child = children.get(threadId);
  if (!child) return;
  children.delete(threadId);
  child.end();
}

function childFor(threadId: string, target: LocalVmHostTarget): Promise<Child> {
  const known = children.get(threadId);
  if (known && known.container === target.container && known.runtime === target.runtime && known.generation === target.generation) return Promise.resolve(known);
  if (known) dropChild(threadId);
  const child = openChild(threadId, target);
  children.set(threadId, child);
  const start = Promise.race([
    child.ready,
    new Promise<never>((_, reject) => {
      const timer = setTimeout(() => reject(new Error("The Local VM's proxy did not start. Check the Local VM in Settings.")), CHILD_START_MS);
      timer.unref?.();
    }),
  ]);
  return start.then(() => child, (error) => { dropChild(threadId); throw error instanceof Error ? error : new Error(String(error)); });
}

function openChild(threadId: string, target: LocalVmHostTarget): Child {
  const command = target.command ?? process.execPath;
  const args = [...(target.args ?? [SPAWNED_PROXIES.containerMcp, target.runtime, target.container, CUA_SOCKET])];
  const proc = spawn(command, args, {
    shell: false,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      PATH: augmentedPath(),
      ...AGENTS_NODE_FLAG,
      OMB_CONTROL_URL: target.control.url,
      OMB_CONTROL_TOKEN: target.control.token,
      ...(target.journal ? { OMB_COMPUTER_JOURNAL: target.journal } : {}),
      ...(target.discovery ? { OMB_VM_DISCOVERY: target.discovery } : {}),
    },
  });
  proc.stdin?.on("error", () => {});
  proc.stderr?.on("data", (chunk: Buffer) => process.stderr.write(`local VM computer: ${chunk}`));
  const pending = new Map<string, Pending>();
  let sequence = 0;
  let idle: NodeJS.Timeout | null = null;
  let handshakeDone = false;
  const touch = () => {
    if (idle) clearTimeout(idle);
    idle = setTimeout(() => { if (children.get(threadId)?.proc === proc) dropChild(threadId); }, CHILD_IDLE_MS);
    idle.unref?.();
  };
  const stop = () => {
    if (idle) clearTimeout(idle);
    if (children.get(threadId) === self) children.delete(threadId);
    const text = handshakeDone ? CONNECTION_LOST : "The Local VM's proxy stopped before it connected. Check the Local VM in Settings.";
    for (const wait of pending.values()) wait.reject(handshakeDone ? unanswered(text) : new Error(text));
    pending.clear();
  };
  proc.on("close", stop);
  proc.on("error", stop);
  const takeLine = (line: string) => {
    if (!line.trim()) return;
    let frame: { id?: unknown; result?: unknown; error?: { message?: unknown } } | null = null;
    try { frame = JSON.parse(line); } catch { return; }
    if (typeof frame?.id !== "string" || !pending.has(frame.id)) return;
    const wait = pending.get(frame.id)!;
    pending.delete(frame.id);
    touch();
    if (frame.error) wait.reject(new Error(typeof frame.error.message === "string" ? frame.error.message : CONNECTION_LOST));
    else if (frame.result && typeof frame.result === "object") wait.resolve(frame.result as Record<string, unknown>);
    else wait.reject(new Error(CONNECTION_LOST));
  };
  const outbound = createLineSplitter(takeLine);
  proc.stdout?.on("data", (chunk: Buffer) => outbound.push(chunk));
  proc.stdout?.on("end", () => outbound.flush());
  const rpc = (method: string, params: unknown, cancel?: AbortSignal) => new Promise<Record<string, unknown>>((resolve, reject) => {
    if (proc.exitCode !== null || proc.signalCode !== null) return reject(new Error(CONNECTION_LOST));
    touch();
    const id = `omb-vm-${++sequence}`;
    const onCancel = () => { if (pending.has(id)) proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id } })}\n`); };
    const settled = () => cancel?.removeEventListener("abort", onCancel);
    pending.set(id, { resolve: (value) => { settled(); resolve(value); }, reject: (error) => { settled(); reject(error); } });
    proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    cancel?.addEventListener("abort", onCancel, { once: true });
  });
  const ready = rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "openmausbot-local-vm", version: "1" } })
    .then(() => {
      handshakeDone = true;
      try { proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`); } catch {}
    });
  const end = () => {
    stop();
    proc.stdin?.end();
    setTimeout(() => proc.kill("SIGKILL"), CHILD_END_MS).unref();
  };
  const self: Child = { proc, ready, rpc, end, runtime: target.runtime, container: target.container, generation: target.generation };
  return self;
}

export function localVmHostTarget(runtime: Runtime, target: LocalVmTarget, journal = false, discovery?: string): Omit<LocalVmHostTarget, "generation" | "control"> {
  return { runtime, container: target.containerName, ...(journal ? { journal: "desk" as const } : {}), ...(discovery ? { discovery } : {}) };
}
