import { createServer, type IncomingMessage, type Server as HttpServer } from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import { connect, type AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { afterEach, describe, expect, it } from "vitest";

import { makeTestTls, TEST_TLS_HOST } from "../testing/test-tls.ts";
import { CalDavError, createCalDavClient } from "./caldav.ts";
import { calendarFetch } from "./fetch.ts";
import { type Answer, close, found, icloud, LOGIN, multistatus, storing, type Seen } from "./testing/fake-caldav.ts";

const dirs: string[] = [];
const servers: Array<HttpServer | HttpsServer> = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await closeServer(server);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const tlsDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "icloud-calendar-tls-"));
  dirs.push(dir);
  return dir;
};

const lookup = async (hostname: string) => hostname === TEST_TLS_HOST || hostname === "other.proxy-fixture.test"
  ? [{ address: "127.0.0.1", family: 4 as const }]
  : [{ address: "203.0.113.9", family: 4 as const }];
const onlyThisTestServer = { lookup, allowed: (address: string) => address === "127.0.0.1" };

function trust(cert: string): () => void {
  const before = getCACertificates("default");
  setDefaultCACertificates([...before, cert]);
  return () => setDefaultCACertificates(before);
}

const closeServer = (server: HttpServer | HttpsServer) => {
  server.closeAllConnections();
  return close(server);
};

async function httpsCaldav(answer: (seen: Seen) => Answer, tls: { key: string; cert: string }) {
  const seen: Seen[] = [];
  const server = createHttpsServer({ key: tls.key, cert: tls.cert }, async (request: IncomingMessage, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const headers = Object.fromEntries(Object.entries(request.headers).map(([name, value]) => [name, Array.isArray(value) ? value.join(", ") : value]));
    const one: Seen = { method: request.method ?? "", path: request.url ?? "", depth: request.headers.depth as string | undefined, authorization: request.headers.authorization, headers, body };
    seen.push(one);
    const reply = answer(one);
    response.writeHead(reply.status, { "content-type": "application/xml", ...(reply.location ? { location: reply.location } : {}) }).end(reply.body);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return { server, origin: `https://${TEST_TLS_HOST}:${port}`, port, seen };
}

async function connectProxy(targetPort: number) {
  const tunnels: string[] = [];
  const sockets = new Set<Duplex>();
  const proxy = createServer((_req, res) => res.writeHead(405).end());
  proxy.on("connect", (req, client, head) => {
    tunnels.push(req.url ?? "");
    sockets.add(client);
    const upstream = connect(targetPort, "127.0.0.1", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    sockets.add(upstream);
    upstream.on("error", () => client.destroy());
    client.on("error", () => upstream.destroy());
  });
  servers.push(proxy);
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const closeProxy = async () => {
    for (const socket of sockets) socket.destroy();
    await closeServer(proxy);
  };
  return { url: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`, tunnels, closeProxy };
}

const sendThrough = (origin: string, extra: Record<string, unknown> = {}) => ({
  origin,
  trusted: (url: URL) => url.protocol === "https:" && url.hostname === TEST_TLS_HOST,
  send: (request: { url: string; method: string; headers: Record<string, string>; body: string; signal: AbortSignal }, redirects: { redirectRefusal(next: URL): string | null }) =>
    calendarFetch(request, { maxBytes: 8 * 1024 * 1024, ...onlyThisTestServer, ...extra, ...redirects }),
});

const tlsProbe = tlsDir();
const tlsReady = Boolean(makeTestTls(tlsProbe));

describe.skipIf(!tlsReady)("iCloud Calendar fetch", () => {
  it("lists calendars on the direct path when no HTTPS proxy is set", async () => {
    const tls = makeTestTls(tlsDir())!;
    const restore = trust(tls.cert);
    let origin = "";
    const caldav = await httpsCaldav(icloud(() => origin), tls);
    origin = caldav.origin;
    try {
      const client = createCalDavClient(LOGIN, sendThrough(origin, { env: {} }));
      const home = await client.homeOf();
      expect((await client.listCalendars(home)).map((calendar) => calendar.name)).toEqual(["Home", "Work & side"]);
      expect(caldav.seen.map((one) => one.method)).toEqual(["PROPFIND", "PROPFIND", "PROPFIND"]);
    } finally {
      restore();
    }
  });

  it("lists calendars and reads a bounded REPORT through the process HTTPS proxy", async () => {
    const tls = makeTestTls(tlsDir())!;
    const restore = trust(tls.cert);
    const event = ["BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:a", "SUMMARY:Dentist", "DTSTART:20261215T100000Z", "DTEND:20261215T103000Z", "END:VEVENT", "END:VCALENDAR"].join("\r\n");
    let origin = "";
    const caldav = await httpsCaldav(icloud(() => origin, found("/1234/calendars/home/a.ics", `<d:getetag>"1"</d:getetag><cal:calendar-data>${event}</cal:calendar-data>`)), tls);
    origin = caldav.origin;
    const proxy = await connectProxy(caldav.port);
    try {
      const client = createCalDavClient(LOGIN, sendThrough(origin, { env: { HTTPS_PROXY: proxy.url } }));
      const home = await client.homeOf();
      expect((await client.listCalendars(home)).map((calendar) => calendar.id)).toEqual(["/1234/calendars/home/", "/1234/calendars/work/"]);
      const events = await client.listEvents(home, "/1234/calendars/home/", new Date("2026-12-14T00:00:00Z"), new Date("2026-12-21T00:00:00Z"));
      expect(events).toEqual([{ uid: "a", title: "Dentist", start: { dateTime: "2026-12-15T10:00:00Z" }, end: { dateTime: "2026-12-15T10:30:00Z" } }]);
      expect(caldav.seen.at(-1)?.method).toBe("REPORT");
      expect(caldav.seen.at(-1)?.body).toContain("<c:time-range");
      expect(proxy.tunnels.length).toBeGreaterThan(0);
      expect(proxy.tunnels.every((tunnel) => tunnel === `${TEST_TLS_HOST}:${caldav.port}`)).toBe(true);
    } finally {
      restore();
      await proxy.closeProxy();
    }
  });

  it("says the calendar server is unreachable when the HTTPS proxy is down", async () => {
    const tls = makeTestTls(tlsDir())!;
    const restore = trust(tls.cert);
    let origin = "";
    const caldav = await httpsCaldav(icloud(() => origin), tls);
    origin = caldav.origin;
    try {
      const client = createCalDavClient(LOGIN, sendThrough(origin, { env: { HTTPS_PROXY: "http://127.0.0.1:1" } }));
      const failed = await client.homeOf().catch((error: unknown) => error);
      expect(failed).toBeInstanceOf(CalDavError);
      expect((failed as CalDavError).code).toBe("unreachable");
    } finally {
      restore();
    }
  });

  it("refuses a redirect away from iCloud, including through the proxy", async () => {
    const tls = makeTestTls(tlsDir())!;
    const restore = trust(tls.cert);
    const elsewhere = await httpsCaldav(() => multistatus(), tls);
    let origin = "";
    const caldav = await httpsCaldav(() => ({ status: 307, body: "", location: `https://other.proxy-fixture.test:${elsewhere.port}/` }), tls);
    origin = caldav.origin;
    const proxy = await connectProxy(caldav.port);
    try {
      const refused = await createCalDavClient(LOGIN, sendThrough(origin, { env: { HTTPS_PROXY: proxy.url } })).homeOf().catch((error: unknown) => error);
      expect((refused as CalDavError).code).toBe("unreachable");
      expect((refused as Error).message).toContain("isn't iCloud");
      expect(elsewhere.seen).toEqual([]);
    } finally {
      restore();
      await proxy.closeProxy();
    }
  });

  it("treats a redirected PUT as an uncertain write and does not replay it", async () => {
    const tls = makeTestTls(tlsDir())!;
    const restore = trust(tls.cert);
    let origin = "";
    const fake = storing(() => origin);
    let puts = 0;
    const caldav = await httpsCaldav((request) => {
      if (request.method === "PUT") {
        puts += 1;
        return { status: 303, body: "", location: `${origin}/moved` };
      }
      if (request.path === "/moved") return { status: 200, body: "" };
      return fake.answer(request);
    }, tls);
    origin = caldav.origin;
    const proxy = await connectProxy(caldav.port);
    try {
      const client = createCalDavClient(LOGIN, sendThrough(origin, { env: { HTTPS_PROXY: proxy.url } }));
      const home = await client.homeOf();
      await expect(client.createEvent(home, "/1234/calendars/home/", { title: "x", start: { date: "2026-12-15" }, end: { date: "2026-12-16" } }, new Date("2026-12-14T03:00:00Z")))
        .rejects.toMatchObject({ code: "server", message: expect.stringContaining("may or may not have been saved") });
      expect(puts).toBe(1);
      expect(caldav.seen.filter((one) => one.path === "/moved")).toEqual([]);
    } finally {
      restore();
      await proxy.closeProxy();
    }
  });

  it("refuses a name that resolves to this computer, even when a proxy is set", async () => {
    await expect(calendarFetch(
      { url: `https://${TEST_TLS_HOST}/`, method: "GET", headers: {}, body: "", signal: new AbortController().signal },
      { lookup, env: { HTTPS_PROXY: "http://127.0.0.1:1" } },
    )).rejects.toThrow(/public addresses only/);
  });

  it("stops a proxied response over its size", async () => {
    const tls = makeTestTls(tlsDir())!;
    const restore = trust(tls.cert);
    const caldav = await httpsCaldav(() => ({ status: 200, body: "x".repeat(4096) }), tls);
    const proxy = await connectProxy(caldav.port);
    try {
      await expect(calendarFetch(
        { url: `${caldav.origin}/big`, method: "GET", headers: {}, body: "", signal: new AbortController().signal },
        { ...onlyThisTestServer, env: { HTTPS_PROXY: proxy.url }, maxBytes: 1024 },
      )).rejects.toThrow(/The response is over/);
    } finally {
      restore();
      await proxy.closeProxy();
    }
  });

  it("checks TLS against the original hostname through the proxy", async () => {
    const tls = makeTestTls(tlsDir())!;
    const restore = trust(tls.cert);
    const caldav = await httpsCaldav(() => ({ status: 200, body: "ok" }), tls);
    const proxy = await connectProxy(caldav.port);
    try {
      await expect(calendarFetch(
        { url: `https://other.proxy-fixture.test:${caldav.port}/`, method: "GET", headers: {}, body: "", signal: new AbortController().signal },
        { ...onlyThisTestServer, env: { HTTPS_PROXY: proxy.url } },
      )).rejects.toThrow(/certificate|hostname|altname|altnames/i);
    } finally {
      restore();
      await proxy.closeProxy();
    }
  });
});
