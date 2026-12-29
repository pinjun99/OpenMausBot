import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";

import { createE2EOrigin, type E2EOrigin } from "../../src/e2e/origin.ts";
import { waitFor } from "./wait.ts";

let origin: E2EOrigin | null = null;
afterEach(() => origin?.close());

async function request(answer: (res: ServerResponse) => void) {
  let arrived!: (request: { req: IncomingMessage; res: ServerResponse }) => void;
  const request = new Promise<{ req: IncomingMessage; res: ServerResponse }>((resolve) => { arrived = resolve; });
  origin = createE2EOrigin((req, res) => {
    answer(res);
    arrived({ req, res });
  }, () => {});
  const stream = await origin.connect({ peer: { kind: "device", id: "fixture" }, route: "relay" });
  stream.write("GET /api/events HTTP/1.1\r\nHost: phone\r\n\r\n");
  return { stream, ...(await request) };
}

describe("a stream the phone cancels", () => {
  it("closes an event stream that is waiting for the next event", async () => {
    const { stream, res } = await request((reply) => {
      reply.writeHead(200, { "content-type": "text/event-stream" });
      reply.write("data: 1\n\n");
    });
    const closed = once(res, "close");
    stream.destroy();
    await closed;
    expect(res.writableFinished).toBe(false);
  }, 2_000);

  it("closes a response held back by a phone that stopped reading", async () => {
    const { stream, req, res } = await request((reply) => {
      reply.writeHead(200, { "content-type": "text/event-stream" });
      for (let i = 0; i < 5; i++) reply.write(Buffer.alloc(256 * 1024));
    });
    const closed = once(res, "close");
    stream.destroy();
    await closed;
    expect(req.socket.destroyed).toBe(true);
  }, 2_000);
});

describe("a stream the phone only half-closes", () => {
  it("still delivers a later event after the phone ends its sending side", async () => {
    let reply!: ServerResponse;
    const { stream } = await request((res) => {
      reply = res;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: 1\n\n");
    });
    let got = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => { got += chunk; });
    stream.end();
    await once(stream, "data");
    reply.write("data: 2\n\n");
    await waitFor(() => got.includes("data: 2"));
    expect(got).toContain("data: 1");
    expect(reply.destroyed).toBe(false);
  }, 2_000);

  it("still finishes a response after the phone ends its sending side and then reads", async () => {
    const body = Buffer.alloc(5 * 256 * 1024, 7);
    const { stream } = await request((res) => {
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": body.length });
      res.end(body);
    });
    stream.pause();
    stream.end();
    const chunks: Buffer[] = [];
    stream.on("data", (chunk: Buffer) => { chunks.push(chunk); });
    stream.resume();
    await once(stream, "end");
    expect(Buffer.concat(chunks).includes(body)).toBe(true);
  }, 2_000);

  it("still closes the response when the phone cancels after ending its sending side", async () => {
    const { stream, res } = await request((reply) => {
      reply.writeHead(200, { "content-type": "text/event-stream" });
      for (let i = 0; i < 5; i++) reply.write(Buffer.alloc(256 * 1024));
    });
    stream.pause();
    stream.end();
    const closed = once(res, "close");
    stream.destroy();
    await closed;
    expect(res.writableFinished).toBe(false);
  }, 2_000);
});
