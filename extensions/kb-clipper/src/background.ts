export const CLIP_PAGE_COMMAND = "clip-page";

const MAX_CLIP_IMAGES = 12;
const DESKTOP_CLIPS_URL = "http://127.0.0.1:8799/api/kb/clips";

export const CLIP_BADGE = {
  received: { text: "…", color: "#3B5BDB", title: "Received" },
  ok: { text: "OK", color: "#2F9E44", title: "Clipped" },
  failed: { text: "Fail", color: "#E03131", title: "Couldn't save this clip. Try again." },
} as const;

export type ClipTab = { id?: number; url?: string };

export type ExtractedPage = { title: string; markdown: string; imageUrls: string[] };

export type ClipImage = { url: string; contentType: string; dataBase64: string };

export type OutboundClip = {
  id: string;
  url?: string;
  title: string;
  markdown: string;
  images: readonly ClipImage[];
};

export type ClipBadge = { text: string; color: string; title: string; tabId?: number };

export type ClipOutcome = "clipped" | "busy" | "skipped" | "failed";

export type ClipDeps = {
  setBadge: (badge: ClipBadge) => void | Promise<void>;
  extract: (tab: ClipTab) => Promise<ExtractedPage>;
  downloadImages: (urls: readonly string[]) => Promise<readonly ClipImage[]>;
  send: (clip: OutboundClip) => Promise<void>;
  newId?: () => string;
};

export type ClipperChrome = {
  action: { onClicked: { addListener(listener: (tab: ClipTab) => void): void } };
  commands: { onCommand: { addListener(listener: (command: string) => void): void } };
  tabs: { query(query: { active: boolean; currentWindow: boolean }): Promise<ClipTab[]> };
};

type BadgeChrome = ClipperChrome & {
  action: ClipperChrome["action"] & {
    setBadgeText(details: { text: string; tabId?: number }): void | Promise<void>;
    setBadgeBackgroundColor(details: { color: string; tabId?: number }): void | Promise<void>;
    setTitle(details: { title: string; tabId?: number }): void | Promise<void>;
  };
  scripting?: {
    executeScript(details: {
      target: { tabId: number };
      func: () => ExtractedPage;
    }): Promise<Array<{ result?: ExtractedPage }>>;
  };
};

export function createClipper(deps: ClipDeps): { clipTab(tab: ClipTab): Promise<ClipOutcome> } {
  const clipping = new Set<number>();
  const newId = deps.newId ?? (() => crypto.randomUUID());
  return {
    async clipTab(tab) {
      if (tab.id == null) return "skipped";
      if (clipping.has(tab.id)) return "busy";
      const tabId = tab.id;
      clipping.add(tabId);
      try {
        const id = newId();
        await deps.setBadge({ ...CLIP_BADGE.received, tabId });
        const page = await deps.extract(tab);
        const images = await deps.downloadImages(page.imageUrls.slice(0, MAX_CLIP_IMAGES));
        await deps.send({ id, url: tab.url, title: page.title, markdown: page.markdown, images });
        await deps.setBadge({ ...CLIP_BADGE.ok, tabId });
        return "clipped";
      } catch {
        try {
          await deps.setBadge({ ...CLIP_BADGE.failed, tabId });
        } catch {
          // A badge update can fail on its own; the clip still was not sent.
        }
        return "failed";
      } finally {
        clipping.delete(tabId);
      }
    },
  };
}

export function installKbClipper(chrome: ClipperChrome, deps: ClipDeps): void {
  const clipper = createClipper(deps);
  const clip = (tab: ClipTab): void => {
    void clipper.clipTab(tab);
  };
  chrome.action.onClicked.addListener(clip);
  chrome.commands.onCommand.addListener((command) => {
    if (command !== CLIP_PAGE_COMMAND) return;
    void clipActiveTab(chrome, clip);
  });
}

async function clipActiveTab(chrome: ClipperChrome, clip: (tab: ClipTab) => void): Promise<void> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab) clip(tab);
}

export function browserClipDeps(chrome: BadgeChrome): ClipDeps {
  return {
    setBadge: (badge) => applyBadge(chrome, badge),
    extract: (tab) => extractTab(chrome, tab),
    downloadImages: downloadClipImages,
    send: postClip,
  };
}

async function applyBadge(chrome: BadgeChrome, badge: ClipBadge): Promise<void> {
  const target = { tabId: badge.tabId };
  await chrome.action.setBadgeText({ ...target, text: badge.text });
  await chrome.action.setBadgeBackgroundColor({ ...target, color: badge.color });
  await chrome.action.setTitle({ ...target, title: badge.title });
}

async function extractTab(chrome: BadgeChrome, tab: ClipTab): Promise<ExtractedPage> {
  if (tab.id == null || !chrome.scripting) throw new Error("This tab cannot be clipped");
  const [injected] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: readPage });
  return injected?.result ?? { title: "", markdown: "", imageUrls: [] };
}

function readPage(): ExtractedPage {
  const imageUrls = [...document.images]
    .map((image) => image.currentSrc || image.src)
    .filter((url) => url.startsWith("https://") || url.startsWith("http://"));
  return { title: document.title, markdown: document.body?.innerText ?? "", imageUrls };
}

async function downloadClipImages(urls: readonly string[]): Promise<ClipImage[]> {
  const downloaded = await Promise.all(urls.map(async (url) => {
    const response = await fetch(url);
    if (!response.ok) return null;
    const bytes = new Uint8Array(await response.arrayBuffer());
    const contentType = response.headers.get("content-type") ?? "application/octet-stream";
    return { url, contentType, dataBase64: encodeBase64(bytes) };
  }));
  return downloaded.filter((image): image is ClipImage => image !== null);
}

async function postClip(clip: OutboundClip): Promise<void> {
  const response = await fetch(DESKTOP_CLIPS_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(clip),
  });
  if (!response.ok) throw new Error(`Couldn't save this clip (${response.status})`);
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

const extensionChrome = (globalThis as { chrome?: BadgeChrome }).chrome;
if (extensionChrome) installKbClipper(extensionChrome, browserClipDeps(extensionChrome));
