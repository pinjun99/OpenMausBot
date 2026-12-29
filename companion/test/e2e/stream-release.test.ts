import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";

import { credentialHash, keyId, psk } from "../../src/e2e/credentials.ts";
import { generateKeyPair, TRANSPORT_DIRECT } from "../../src/e2e/noise.ts";
import { createE2EOrigin, type E2EOrigin } from "../../src/e2e/origin.ts";
import { E2ESession, type RecordTransport } from "../../src/e2e/session.ts";
import { waitFor } from "./wait.ts";

const FRAME = Buffer.alloc(256 * 1024, 7);
const STALL_MS = 200;

class MemoryTransport implements RecordTransport {
  deliver: ((message: Uint8Array) => void) | null = null;
  send(message: Uint8Array): void {
    queueMicrotask(() => this.deliver?.(message));
  }
  close(): void {}
  get bufferedAmount(): number {
    return 0;
  }
  onceDrained(listener: () => void): void {
    queueMicrotask(listener);
  }
}

let origin: E2EOrigin | null = null;
let phone: E2ESession<never> | null = null;
let computer: E2ESession<string> | null = null;

afterEach(() => {
  phone?.shutdown();
  computer?.shutdown();
  origin?.close();
  phone = computer = null;
  origin = null;
});

async function connected(answer: (req: IncomingMessage, res: ServerResponse) => void, stalledStreamMs = STALL_MS) {
  origin = createE2EOrigin(answer, () => {});
  const staticKey = generateKeyPair();
  const phonePsk = psk(credentialHash("fixture"), keyId(staticKey.publicKey));
  const toComputer = new MemoryTransport();
  const toPhone = new MemoryTransport();
  computer = E2ESession.computer({
    transport: toPhone,
    transportByte: TRANSPORT_DIRECT,
    staticKey,
    candidates: () => [{ id: "phone", psk: phonePsk }],
    connectOrigin: () => origin!.connect({ peer: { kind: "device", id: "phone" }, route: "wifi" }),
    stalledStreamMs,
  });
  phone = E2ESession.phone({
    transport: toComputer,
    transportByte: TRANSPORT_DIRECT,
    remoteStatic: staticKey.publicKey,
    psk: phonePsk,
    app: "test/1",
    stalledStreamMs,
  });
  toComputer.deliver = (message) => computer?.receive(message, true);
  toPhone.deliver = (message) => phone?.receive(message, true);
  await Promise.all([computer.ready, phone.ready]);
  return { phone, computer };
}

describe("an encrypted stream the phone lets go of", () => {
  it("still delivers a later event after the phone ends only its sending side", async () => {
    let reply!: ServerResponse;
    const session = await connected((_req, res) => {
      reply = res;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: 1\n\n");
    });
    const stream = session.phone.openStream();
    stream.on("error", () => {});
    let got = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => { got += chunk; });
    stream.end("GET /api/events HTTP/1.1\r\nHost: phone\r\n\r\n");
    await waitFor(() => got.includes("data: 1"));
    reply.write("data: 2\n\n");
    await waitFor(() => got.includes("data: 2"));
    expect(reply.destroyed).toBe(false);
  });

  it("releases the origin response when the phone cancels a blocked stream", async () => {
    let reply!: ServerResponse;
    const session = await connected((_req, res) => {
      reply = res;
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (let i = 0; i < 5; i++) res.write(FRAME);
    });
    const stream = session.phone.openStream();
    stream.on("error", () => {});
    stream.pause();
    stream.write("GET /api/events HTTP/1.1\r\nHost: phone\r\n\r\n");
    await waitFor(() => reply !== undefined);
    const closed = once(reply, "close");
    stream.destroy();
    await closed;
    expect(session.computer.activeStreams).toBe(0);
  });

  it("releases a stream that has unsent data and then makes no progress", async () => {
    let reply!: ServerResponse;
    const session = await connected((_req, res) => {
      reply = res;
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (let i = 0; i < 12; i++) res.write(FRAME);
    });
    const stream = session.phone.openStream();
    stream.on("error", () => {});
    stream.pause();
    stream.write("GET /api/events HTTP/1.1\r\nHost: phone\r\n\r\n");
    await waitFor(() => reply?.destroyed === true, 2_000);
    expect(session.computer.activeStreams).toBe(0);
  });

  it("keeps a quiet event stream, a slow reader, and a second stream on the same session", async () => {
    const replies: ServerResponse[] = [];
    const session = await connected((req, res) => {
      replies.push(res);
      if (req.url === "/api/health") return void res.end("ok");
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: 1\n\n");
    });
    const events = session.phone.openStream();
    events.on("error", () => {});
    let got = "";
    events.setEncoding("utf8");
    events.on("data", (chunk: string) => {
      got += chunk;
      events.pause();
      setTimeout(() => events.resume(), 20);
    });
    events.write("GET /api/events HTTP/1.1\r\nHost: phone\r\n\r\n");
    await waitFor(() => got.includes("data: 1"));
    await new Promise((resolve) => setTimeout(resolve, STALL_MS * 3));
    expect(replies[0]!.destroyed).toBe(false);
    replies[0]!.write("data: 2\n\n");
    await waitFor(() => got.includes("data: 2"));

    const health = session.phone.openStream();
    health.on("error", () => {});
    let healthBody = "";
    health.setEncoding("utf8");
    health.on("data", (chunk: string) => { healthBody += chunk; });
    health.end("GET /api/health HTTP/1.1\r\nHost: phone\r\n\r\n");
    await waitFor(() => healthBody.includes("ok"));
    expect(replies[0]!.destroyed).toBe(false);
  });
});
