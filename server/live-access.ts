// Who may hold a Live call through Azure OpenAI, a custom endpoint, Fish Audio, Gemini, ElevenLabs or Codex. LIVE_DATA_CHANNEL in live-call.ts says why Azure is
// limited; on the relayed providers the harness hears the call only through its client's own reports (FishRelay in live-fish.ts).
import { atLeast, type BotAccessLevel } from "../shared/bot-access.ts";
import type { AppConfig } from "./config.ts";
import { personKey } from "./person-key.ts";
import type { RequestAuth } from "./request-auth.ts";
import { liveProvider } from "./live-config.ts";

export const LIVE_CODEX_REFUSAL = "Live calls here go through Codex ChatGPT Live, so only an admin or the owner of this server can start one. Ask an admin if you need a call.";
export const LIVE_CODEX_UNAVAILABLE = "Codex Live calls need the Codex CLI signed in with ChatGPT in Settings → AI.";
export const LIVE_AZURE_REFUSAL = "Live calls here go through Azure OpenAI, so only an admin or the owner of this server can start one. Ask an admin if you need a call.";
export const LIVE_CUSTOM_REFUSAL = "Live calls here go through a custom endpoint, so only an admin or the owner of this server can start one. Ask an admin if you need a call.";
export const LIVE_FISH_REFUSAL = "Live calls here go through Fish Audio, so only an admin or the owner of this server can start one. Ask an admin if you need a call.";
export const LIVE_GEMINI_REFUSAL = "Live calls here go through Gemini, so only an admin or the owner of this server can start one. Ask an admin if you need a call.";
export const LIVE_ELEVENLABS_REFUSAL = "Live calls here go through ElevenLabs, so only an admin or the owner of this server can start one. Ask an admin if you need a call.";

export interface LiveCallPlace {
  /** A local request may not be the owner, because other people use this server and every bot's shell is a local caller
   * too: a Team Cloud, a shared workspace, a sign-in list that lets others in, or a chat-only device. False in the desktop
   * app, where a local change needs the app's private token, and on a server one person uses. */
  othersOnLoopback: boolean;
}

/** Null only for an admin or the single owner. A caller this does not recognise is refused. */
export function azureLiveCallRefusal(auth: RequestAuth, place: LiveCallPlace, refusal: string = LIVE_AZURE_REFUSAL): string | null {
  if (!auth.scopes.includes("admin")) return refusal;
  if (auth.kind === "session") return auth.session.teamRole === "member" || auth.session.moveIn ? refusal : null;
  if (auth.kind === "loopback") return auth.trust === "service" || place.othersOnLoopback ? refusal : null;
  return refusal;
}

export function fishLiveCallRefusal(auth: RequestAuth, place: LiveCallPlace): string | null {
  return azureLiveCallRefusal(auth, place, LIVE_FISH_REFUSAL);
}

export function geminiLiveCallRefusal(auth: RequestAuth, place: LiveCallPlace): string | null {
  return azureLiveCallRefusal(auth, place, LIVE_GEMINI_REFUSAL);
}

export function elevenLabsLiveCallRefusal(auth: RequestAuth, place: LiveCallPlace): string | null {
  return azureLiveCallRefusal(auth, place, LIVE_ELEVENLABS_REFUSAL);
}

/** Null when the caller is an admin or the single owner (Azure's rule) and Codex Live is available. A refused caller is not
 * told whether it is available. */
export function codexLiveCallRefusal(auth: RequestAuth, place: LiveCallPlace, available: boolean): string | null {
  return azureLiveCallRefusal(auth, place, LIVE_CODEX_REFUSAL) ?? (available ? null : LIVE_CODEX_UNAVAILABLE);
}

/** The words for a session without the admin scope, when that session never reaches a Live route. */
export function liveScopeRefusal(cfg: Pick<AppConfig, "live">, method: string, path: string): string | null {
  if (method.toUpperCase() !== "POST" || path !== "/api/live/session") return null;
  const provider = liveProvider(cfg.live);
  return provider === "codex" ? LIVE_CODEX_REFUSAL : provider === "azure" ? LIVE_AZURE_REFUSAL : provider === "fish" ? LIVE_FISH_REFUSAL : provider === "gemini" ? LIVE_GEMINI_REFUSAL
    : provider === "elevenlabs" ? LIVE_ELEVENLABS_REFUSAL : provider === "custom" ? LIVE_CUSTOM_REFUSAL : null;
}

/** Users may hold an OpenAI Live call on a Team Cloud only when the operator sets OMB_LIVE_MEMBERS=1. */
export function memberLiveCallsOpen(teamCloud: boolean, env: NodeJS.ProcessEnv, cfg: Pick<AppConfig, "live">): boolean {
  return teamCloud && env.OMB_LIVE_MEMBERS === "1" && liveScopeRefusal(cfg, "POST", "/api/live/session") === null;
}

export function liveCallStillOpen(
  auth: RequestAuth,
  botId: string,
  threadId: string,
  sessionLive: (sessionId: string) => boolean,
  visible: { thread(threadId: string): boolean; level(botId: string): BotAccessLevel },
): boolean {
  if (auth.kind === "session" && !sessionLive(auth.session.id)) return false;
  return visible.thread(threadId) && atLeast(visible.level(botId), "chat");
}

export function broadcastLiveCall(
  frame: { kind: "live.call"; botId: string; threadId: string; call: unknown },
  caller: RequestAuth,
  send: (payload: typeof frame, options: { adminOnly: true } | { person: string }) => void,
): void {
  send(frame, { adminOnly: true });
  if (caller.kind === "session" && !caller.scopes.includes("admin")) send(frame, { person: personKey(caller.session) });
}
