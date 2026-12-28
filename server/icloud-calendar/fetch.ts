// Node 24's https.request with agent: false does not read HTTPS_PROXY.
import type { LookupAddress } from "node:dns";
import { lookup as dnsLookup } from "node:dns/promises";
import { Agent, request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";

import { isPublicDomainAddress } from "../custom-domain.ts";
import { publicFetch, type PublicFetchOptions } from "../host/routine-script-fetch.ts";
import type { CalDavRequest } from "./caldav.ts";

const MAX_REDIRECTS = 5;
const ANSWER_BYTES = 8 * 1024 * 1024;

export interface CalendarFetchOptions extends PublicFetchOptions {
  env?: NodeJS.ProcessEnv;
}

type Hop = Pick<CalDavRequest, "method" | "headers" | "body" | "signal">;

const refusal = (host: string) => `fetch reaches public addresses only, and ${host} is on this computer, its network or a cloud's own service. Run a command with tools.shell to reach it as the bot.`;

async function checkedAddress(url: URL, options: CalendarFetchOptions): Promise<LookupAddress> {
  const host = url.hostname.replace(/^\[|\]$/gu, "");
  const allowed = options.allowed ?? isPublicDomainAddress;
  const family = isIP(host);
  const addresses = family ? [{ address: host, family }] : await (options.lookup ?? ((name) => dnsLookup(name, { all: true, verbatim: true })))(host);
  if (!addresses.length) throw new Error(`fetch could not find ${host}.`);
  if (addresses.some((one) => !allowed(one.address))) throw new Error(refusal(host));
  return addresses[0]!;
}

function envValue(env: NodeJS.ProcessEnv, ...names: string[]): string | undefined {
  for (const name of names) {
    const value = env[name];
    if (value) return value;
  }
  return undefined;
}

function proxyUrl(raw: string): URL {
  const url = new URL(raw.includes("://") ? raw : `http://${raw}`);
  if (url.protocol !== "http:") throw new Error("The HTTPS proxy address must be an http:// URL.");
  return url;
}

function bypassesProxy(url: URL, env: NodeJS.ProcessEnv): boolean {
  const list = envValue(env, "NO_PROXY", "no_proxy");
  if (!list) return false;
  const host = url.hostname.replace(/^\[|\]$/gu, "").toLowerCase();
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  for (const raw of list.split(",")) {
    const entry = raw.trim().toLowerCase();
    if (!entry) continue;
    if (entry === "*") return true;
    const split = entry.startsWith("[") ? /^\[([^\]]+)\](?::(\d+))?$/u.exec(entry) : /^([^:]+)(?::(\d+))?$/u.exec(entry);
    if (!split) continue;
    const name = split[1]!.replace(/^\./u, "");
    if (split[2] && split[2] !== port) continue;
    if (host === name || host.endsWith(`.${name}`)) return true;
  }
  return false;
}

function proxyFor(url: URL, env: NodeJS.ProcessEnv): URL | undefined {
  if (url.protocol !== "https:" || bypassesProxy(url, env)) return undefined;
  const raw = envValue(env, "HTTPS_PROXY", "https_proxy");
  return raw ? proxyUrl(raw) : undefined;
}

function tunnel(proxy: URL, target: URL, signal: AbortSignal): Promise<Socket> {
  const dest = `${target.hostname}:${target.port || "443"}`;
  const headers: Record<string, string> = { host: dest };
  if (proxy.username || proxy.password) {
    headers["proxy-authorization"] = `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString("base64")}`;
  }
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest({
      protocol: "http:",
      hostname: proxy.hostname.replace(/^\[|\]$/gu, ""),
      port: proxy.port || "80",
      method: "CONNECT",
      path: dest,
      headers,
      agent: false,
      signal,
    });
    outgoing.on("connect", (response, socket, head) => {
      if (response.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`The HTTPS proxy answered ${response.statusCode ?? 0}.`));
        return;
      }
      if (head.length) socket.unshift(head);
      resolve(socket);
    });
    outgoing.on("error", reject);
    outgoing.end();
  });
}

function sendDirect(url: URL, address: LookupAddress, input: Hop): Promise<IncomingMessage> {
  const pinned: LookupFunction = (_hostname, lookupOptions, callback) => {
    if (lookupOptions.all) callback(null, [address]);
    else callback(null, address.address, address.family);
  };
  return new Promise((resolve, reject) => {
    const outgoing = httpsRequest(url, { method: input.method, headers: input.headers, lookup: pinned, agent: false, signal: input.signal }, resolve);
    outgoing.on("error", reject);
    outgoing.end(input.body);
  });
}

function sendThroughProxy(url: URL, proxy: URL, input: Hop): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    tunnel(proxy, url, input.signal).then((socket) => {
      const tlsSocket = tlsConnect({ socket, servername: url.hostname.replace(/^\[|\]$/gu, "") });
      const fail = (error: Error) => {
        tlsSocket.destroy();
        socket.destroy();
        reject(error);
      };
      tlsSocket.once("error", fail);
      tlsSocket.once("secureConnect", () => {
        tlsSocket.off("error", fail);
        try {
          const agent = new Agent({ keepAlive: false });
          agent.createConnection = () => tlsSocket;
          const outgoing = httpRequest({
            protocol: "http:",
            hostname: url.hostname.replace(/^\[|\]$/gu, ""),
            port: url.port || "443",
            path: `${url.pathname}${url.search}`,
            method: input.method,
            headers: input.headers,
            agent,
            signal: input.signal,
          }, resolve);
          outgoing.on("error", fail);
          outgoing.end(input.body);
        } catch (error) {
          fail(error instanceof Error ? error : new Error(String(error)));
        }
      });
    }, reject);
  });
}

async function bodyOf(response: IncomingMessage, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maxBytes) {
      response.destroy();
      throw new Error(`The response is over ${Math.round(maxBytes / 1024 / 1024)} MB.`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const headersOf = (response: IncomingMessage): Record<string, string> =>
  Object.fromEntries(Object.entries(response.headers).flatMap(([name, value]) => (value === undefined ? [] : [[name, Array.isArray(value) ? value.join(", ") : value]])));

const withoutHeaders = (headers: Record<string, string>, names: readonly string[]): Record<string, string> =>
  Object.fromEntries(Object.entries(headers).filter(([name]) => !names.includes(name.toLowerCase())));

async function proxiedFetch(input: CalDavRequest, options: CalendarFetchOptions): Promise<{ status: number; headers: Record<string, string>; body: string }> {
  let url = new URL(input.url);
  let method = input.method;
  let body = input.body;
  let headers = input.headers;
  const env = options.env ?? process.env;
  for (let hop = 0; ; hop++) {
    if (url.protocol !== "https:") throw new Error("fetch reaches http and https addresses only.");
    const address = await checkedAddress(url, options);
    const proxy = proxyFor(url, env);
    const request = { method, headers, body, signal: input.signal };
    const response = proxy ? await sendThroughProxy(url, proxy, request) : await sendDirect(url, address, request);
    const status = response.statusCode ?? 0;
    const location = response.headers.location;
    if (status >= 300 && status < 400 && location) {
      response.resume();
      if (hop >= MAX_REDIRECTS) throw new Error(`fetch followed ${MAX_REDIRECTS} redirects and stopped.`);
      const next = new URL(location, url);
      const refused = options.redirectRefusal?.(next);
      if (refused) throw new Error(refused);
      if (next.origin !== url.origin) headers = withoutHeaders(headers, ["authorization", "cookie", "proxy-authorization"]);
      if (status === 303 || ((status === 301 || status === 302) && method === "POST")) {
        method = "GET";
        body = "";
        headers = withoutHeaders(headers, ["content-type", "content-length"]);
      }
      url = next;
      continue;
    }
    return { status, headers: headersOf(response), body: await bodyOf(response, options.maxBytes ?? ANSWER_BYTES) };
  }
}

export async function calendarFetch(input: CalDavRequest, options: CalendarFetchOptions = {}): Promise<{ status: number; headers: Record<string, string>; body: string }> {
  const url = new URL(input.url);
  if (!proxyFor(url, options.env ?? process.env)) return publicFetch(input, options);
  return proxiedFetch(input, options);
}
