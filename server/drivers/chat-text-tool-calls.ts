// A tool call a local model wrote as text instead of as a structured call. Local servers turn this text into tool_calls
// only when their chat template and parser match the model, and when they do not the call reaches us as the reply: Qwen
// through Ollama's /v1, a GGUF with a stock template, a server started without --jinja.
//
// The forms are the ones those parsers read: `<tool_call>{json}</tool_call>` and `<|tool_call|>` (Hermes and Qwen),
// `<function=name><parameter=key>…` (Qwen coder), `<invoke name="…">`, an OpenAI function object, and a reply that is
// nothing but one JSON call. A call block that starts on its own line is run even when the model keeps talking after it;
// those later words are dropped, since they describe a result that has not happened. A call inside a sentence, one the
// lead-in presents as an example or a quotation, or one inside a fence that holds anything besides a single call block,
// stays a reply. Reasoning is never read. A recovered call takes the same schema check and approval as any other.
import { randomUUID } from "node:crypto";
import type { ChatToolCall } from "./openai-chat-protocol.ts";
import { object } from "./openai-chat-protocol.ts";

export interface OfferedTool {
  function: { name: string; parameters?: Record<string, unknown> };
}

export type TextToolCalls =
  /** `text` is what the model said before the calls. */
  | { kind: "calls"; calls: ChatToolCall[]; text: string }
  /** It tried to call a tool and the call cannot be read: worth one request to send it again. */
  | { kind: "unreadable"; text: string };

const MAX_CALLS = 32;
const OPEN_TAG = "<tool_call>";
const CLOSE_TAG = "</tool_call>";
const OPEN_TOKEN = "<|tool_call|>";
const CLOSE_TOKEN = "</|tool_call|>";
const OPEN_FUNCTION = "<function=";
const THINK_END = "</think>";

const FUNCTION_BLOCK = /<function=([^>\s]+)\s*>([\s\S]*?)(?:<\/function>|$)/;
const PARAMETER = /<parameter=([^>\s]+)\s*>([\s\S]*?)(?:<\/parameter>|(?=<parameter=)|$)/g;
const INVOKE_BLOCK = /<invoke\s+name=["']([^"']+)["']\s*>([\s\S]*?)<\/invoke>/;
const NAMED_PARAMETER = /<parameter\s+name=["']([^"']+)["']\s*>([\s\S]*?)<\/parameter>/g;
const FENCED_JSON = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/;
const WHOLE_FENCE = /^```(?:[A-Za-z0-9_+-]*)?\s*\n([\s\S]*?)\n?```$/;
// A lead-in that says the block is a sample is not a call. "Let me look." has none of these words, so that call still runs.
const EXAMPLE_CUE = /\b(?:examples?|syntax|formats?|quotes?|quoted)\b|\blooks\s+like\b/i;

function parsedObject(text: string): Record<string, unknown> | undefined {
  try { return object(JSON.parse(text)); } catch { return undefined; }
}

function declaredType(tool: OfferedTool, key: string): unknown {
  return object(object(tool.function.parameters?.properties)?.[key])?.type;
}

/** A parameter's body is text; the tool's schema says when it is a number, an object or a list. */
function parameterValue(tool: OfferedTool, key: string, raw: string): unknown {
  const value = raw.replace(/^\n/, "").replace(/\n$/, "");
  const type = declaredType(tool, key);
  if (type === "string" || (Array.isArray(type) && type.includes("string"))) return value;
  try { return JSON.parse(value.trim()); } catch { return value; }
}

function toCall(name: string, args: Record<string, unknown>): ChatToolCall {
  return { id: `text_${randomUUID().replaceAll("-", "")}`, type: "function", function: { name, arguments: JSON.stringify(args) } };
}

function jsonCall(body: string, offered: ReadonlyMap<string, OfferedTool>): ChatToolCall | undefined {
  const parsed = parsedObject(body);
  const fn = object(parsed?.function);
  const name = typeof parsed?.name === "string" ? parsed.name : typeof fn?.name === "string" ? fn.name : undefined;
  if (!name || !offered.has(name)) return undefined;
  // Llama-family templates write `parameters`; an argument object some models double-encode is still that object.
  const raw = parsed?.arguments ?? parsed?.parameters ?? fn?.arguments ?? fn?.parameters ?? {};
  const args = typeof raw === "string" ? parsedObject(raw) : object(raw);
  return args ? toCall(name, args) : undefined;
}

function spans(text: string, match: RegExpExecArray | null): match is RegExpExecArray {
  return match !== null && match.index === 0 && match[0].length === text.length;
}

function invokeCall(body: string, offered: ReadonlyMap<string, OfferedTool>): ChatToolCall | undefined {
  const trimmed = body.trim();
  const block = INVOKE_BLOCK.exec(trimmed);
  if (!spans(trimmed, block)) return undefined;
  const tool = offered.get(block[1]!);
  if (!tool) return undefined;
  const args: Record<string, unknown> = {};
  for (const [, key, raw] of block[2]!.matchAll(NAMED_PARAMETER)) args[key!] = parameterValue(tool, key!, raw!);
  return toCall(block[1]!, args);
}

function functionCall(body: string, offered: ReadonlyMap<string, OfferedTool>): ChatToolCall | undefined {
  const trimmed = body.trim();
  const block = FUNCTION_BLOCK.exec(trimmed);
  if (!spans(trimmed, block)) return undefined;
  const tool = offered.get(block[1]!);
  if (!tool) return undefined;
  const args: Record<string, unknown> = {};
  for (const [, key, raw] of block[2]!.matchAll(PARAMETER)) args[key!] = parameterValue(tool, key!, raw!);
  return toCall(block[1]!, args);
}

// The first non-whitespace character picks the parser. A JSON argument may quote `<invoke` or `<function=`.
function callFrom(body: string, offered: ReadonlyMap<string, OfferedTool>): ChatToolCall | undefined {
  const trimmed = body.trim();
  if (trimmed.startsWith("{")) return jsonCall(trimmed, offered);
  if (trimmed.startsWith("<invoke")) return invokeCall(trimmed, offered);
  if (trimmed.startsWith(OPEN_FUNCTION)) return functionCall(trimmed, offered);
  return undefined;
}

interface TaggedBodies { bodies: string[]; rest: string }

function earliestClose(text: string, closes: readonly string[]): { at: number; length: number } | undefined {
  let found: { at: number; length: number } | undefined;
  for (const close of closes) {
    const at = text.indexOf(close);
    if (at !== -1 && (found === undefined || at < found.at)) found = { at, length: close.length };
  }
  return found;
}

const startsCall = (text: string) => text.startsWith(OPEN_FUNCTION) || text.startsWith(OPEN_TOKEN) || text.startsWith(OPEN_TAG);

function taggedBodies(text: string): TaggedBodies | undefined {
  const bodies: string[] = [];
  let rest = text;
  while (rest.trim()) {
    rest = rest.trimStart();
    if (bodies.length >= MAX_CALLS) return startsCall(rest) ? undefined : { bodies, rest };
    if (rest.startsWith(OPEN_FUNCTION)) {
      const end = rest.indexOf("</function>");
      if (end === -1) { bodies.push(rest); return { bodies, rest: "" }; }
      bodies.push(rest.slice(0, end + "</function>".length));
      rest = rest.slice(end + "</function>".length);
      continue;
    }
    const token = rest.startsWith(OPEN_TOKEN);
    if (!token && !rest.startsWith(OPEN_TAG)) return bodies.length ? { bodies, rest } : undefined;
    const open = token ? OPEN_TOKEN : OPEN_TAG;
    rest = rest.slice(open.length);
    const close = earliestClose(rest, token ? [CLOSE_TOKEN, CLOSE_TAG] : [CLOSE_TAG]);
    // A server that stops on the closing tag never sends it.
    if (!close) { bodies.push(rest); return { bodies, rest: "" }; }
    bodies.push(rest.slice(0, close.at));
    rest = rest.slice(close.at + close.length);
  }
  return { bodies, rest: "" };
}

const firstCallAt = (text: string) => {
  const found = [text.indexOf(OPEN_TAG), text.indexOf(OPEN_FUNCTION), text.indexOf(OPEN_TOKEN)].filter((at) => at !== -1);
  return found.length ? Math.min(...found) : -1;
};

const fenceOpens = (text: string) => text.match(/```/g)?.length ?? 0;

const startsOnItsOwnLine = (before: string) => before.length === 0 || /\n\s*$/.test(before);

const presentedAsExample = (before: string) => EXAMPLE_CUE.test(before);

const withoutThinking = (text: string) => {
  const end = text.lastIndexOf(THINK_END);
  return end === -1 ? text : text.slice(end + THINK_END.length);
};

function readCalls(text: string, tools: readonly OfferedTool[]): TextToolCalls | null {
  const offered = new Map(tools.map((tool) => [tool.function.name, tool]));
  const at = firstCallAt(text);
  if (at === -1) {
    const fenced = FENCED_JSON.exec(text)?.[1];
    const call = text.startsWith("{") || fenced ? jsonCall(fenced ?? text, offered) : undefined;
    return call ? { kind: "calls", calls: [call], text: "" } : null;
  }
  const before = text.slice(0, at);
  if (presentedAsExample(before)) return null;
  const said = before.trimEnd();
  const parsed = taggedBodies(text.slice(at));
  if (!parsed?.bodies.length || parsed.bodies.length > MAX_CALLS) return null;
  const calls: ChatToolCall[] = [];
  for (const body of parsed.bodies) {
    const call = callFrom(body, offered);
    if (!call) return parsed.rest.trim() ? null : { kind: "unreadable", text: said };
    calls.push(call);
  }
  if (parsed.rest.trim() && (!startsOnItsOwnLine(before) || fenceOpens(before) % 2 === 1)) return null;
  return { kind: "calls", calls, text: said };
}

function oneBlock(body: string, open: string, close: string): boolean {
  return body.startsWith(open) && body.endsWith(close) && body.indexOf(close) === body.length - close.length;
}

function fenceIsOneCall(inner: string): boolean {
  const body = inner.trim();
  if (oneBlock(body, OPEN_TAG, CLOSE_TAG)) return true;
  if (body.startsWith(OPEN_TOKEN) && (oneBlock(body, OPEN_TOKEN, CLOSE_TOKEN) || oneBlock(body, OPEN_TOKEN, CLOSE_TAG))) return true;
  if (body.startsWith(OPEN_FUNCTION) && oneBlock(body, OPEN_FUNCTION, "</function>")) return true;
  if (!body.startsWith("{")) return false;
  try { return object(JSON.parse(body)) !== undefined; } catch { return false; }
}

/** Null when the reply is a reply. */
export function textToolCalls(reply: string, tools: readonly OfferedTool[]): TextToolCalls | null {
  const text = withoutThinking(reply).trim();
  const wrapped = WHOLE_FENCE.exec(text);
  if (wrapped && wrapped[1] !== text && fenceIsOneCall(wrapped[1]!)) {
    const inner = readCalls(wrapped[1]!.trim(), tools);
    if (inner) return inner;
  }
  return readCalls(text, tools);
}

const MARKERS = [OPEN_TAG, OPEN_TOKEN, OPEN_FUNCTION];

function partialMarkerLength(text: string): number {
  for (let length = Math.min(text.length, Math.max(...MARKERS.map((marker) => marker.length - 1))); length > 0; length--) {
    const tail = text.slice(-length);
    if (MARKERS.some((marker) => marker.startsWith(tail))) return length;
  }
  return 0;
}

/** Keeps a call out of the streamed reply: words before it show as they arrive, and from where a call might start the
 * text waits until the reply ends and `textToolCalls` has decided. */
export class TextCallHoldback {
  private seen = "";
  private shown = 0;

  feed(delta: string): string {
    this.seen += delta;
    const start = this.seen.trimStart();
    // A reply opening like this may be one bare JSON call, which is only known at the end.
    if (!start || start.startsWith("{") || "```".startsWith(start.slice(0, 3)) || start.startsWith("```")) return "";
    const at = firstCallAt(this.seen);
    const end = at !== -1 ? at : this.seen.length - partialMarkerLength(this.seen);
    if (end <= this.shown) return "";
    const visible = this.seen.slice(this.shown, end);
    this.shown = end;
    return visible;
  }

  /** What was shown, for a reply cut off before it could be read. */
  said(): string {
    return this.seen.slice(0, this.shown);
  }

  /** What is still held, for a reply that turned out to have no call in it. */
  rest(): string {
    const held = this.seen.slice(this.shown);
    this.shown = this.seen.length;
    return held;
  }
}
