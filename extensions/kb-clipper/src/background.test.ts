import { describe, expect, it } from "vitest";
import {
  CLIP_BADGE, CLIP_PAGE_COMMAND, createClipper, installKbClipper,
  type ClipBadge, type ClipDeps, type ClipTab, type ExtractedPage, type OutboundClip,
} from "./background.ts";

const page = (imageUrls: string[] = []): ExtractedPage => ({ title: "A page", markdown: "Hello", imageUrls });

function gate<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

function signal() {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((res) => { resolve = res; });
  return { promise, resolve };
}

function harness(overrides: Partial<ClipDeps> = {}) {
  const badges: ClipBadge[] = [];
  const sent: OutboundClip[] = [];
  const downloaded: string[][] = [];
  const ids: string[] = [];
  let nextId = 0;
  const deps: ClipDeps = {
    setBadge: (badge) => { badges.push(badge); },
    extract: async () => page(),
    downloadImages: async (urls) => {
      downloaded.push([...urls]);
      return urls.map((url) => ({ url, contentType: "image/png", dataBase64: "aa" }));
    },
    send: async (clip) => { sent.push(clip); },
    newId: () => {
      nextId += 1;
      const id = `clip-${nextId}`;
      ids.push(id);
      return id;
    },
    ...overrides,
  };
  return { clipper: createClipper(deps), badges, sent, downloaded, ids };
}

describe("kb clipper click", () => {
  it("marks the icon received before extracting, then OK after the clip is sent", async () => {
    const hold = gate<ExtractedPage>();
    const started = signal();
    const trace: string[] = [];
    const downloaded: string[][] = [];
    const sent: OutboundClip[] = [];
    const { clipper } = harness({
      setBadge: (badge) => { trace.push(`badge:${badge.text}:${badge.title}`); },
      extract: async () => {
        trace.push("extract");
        started.resolve();
        return hold.promise;
      },
      downloadImages: async (urls) => {
        trace.push("download");
        downloaded.push([...urls]);
        return [];
      },
      send: async (clip) => {
        trace.push("send");
        sent.push(clip);
      },
    });
    const urls = Array.from({ length: 13 }, (_, index) => `https://example.com/${index}.png`);
    const pending = clipper.clipTab({ id: 7, url: "https://example.com/article" });
    await started.promise;
    expect(trace).toEqual([`badge:${CLIP_BADGE.received.text}:Received`, "extract"]);
    hold.resolve(page(urls));
    await pending;
    expect(trace).toEqual([
      `badge:${CLIP_BADGE.received.text}:Received`, "extract", "download", "send", `badge:${CLIP_BADGE.ok.text}:Clipped`,
    ]);
    expect(downloaded).toEqual([urls.slice(0, 12)]);
    expect(sent.map((clip) => clip.id)).toEqual(["clip-1"]);
  });

  it("switches the icon to failure when the clip cannot be saved, and does not send", async () => {
    let attempts = 0;
    const { clipper, badges, sent, ids } = harness({
      extract: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("extract failed");
        return page();
      },
    });
    await expect(clipper.clipTab({ id: 7, url: "https://example.com/article" })).resolves.toBe("failed");
    expect(badges.map((badge) => [badge.text, badge.title])).toEqual([
      [CLIP_BADGE.received.text, "Received"],
      [CLIP_BADGE.failed.text, CLIP_BADGE.failed.title],
    ]);
    expect(sent).toEqual([]);
    expect(ids).toEqual(["clip-1"]);
    await expect(clipper.clipTab({ id: 7, url: "https://example.com/article" })).resolves.toBe("clipped");
    expect(sent.map((clip) => clip.id)).toEqual(["clip-2"]);
  });

  it("switches the icon to failure when the desktop rejects the clip", async () => {
    let downloads = 0;
    const { clipper, badges } = harness({
      downloadImages: async () => {
        downloads += 1;
        return [];
      },
      send: async () => { throw new Error("desktop down"); },
    });
    await expect(clipper.clipTab({ id: 3, url: "https://example.com" })).resolves.toBe("failed");
    expect(downloads).toBe(1);
    expect(badges.map((badge) => badge.text)).toEqual([CLIP_BADGE.received.text, CLIP_BADGE.failed.text]);
    expect(badges.at(-1)?.title).toBe(CLIP_BADGE.failed.title);
  });

  it("does not save another copy when the same tab is clicked again while clipping", async () => {
    const hold = gate<ExtractedPage>();
    const started = signal();
    let extracts = 0;
    const { clipper, sent, ids } = harness({
      extract: async () => {
        extracts += 1;
        started.resolve();
        return hold.promise;
      },
    });
    const tab = { id: 7, url: "https://example.com/article" };
    const pending = clipper.clipTab(tab);
    await started.promise;
    const again = clipper.clipTab(tab);
    const third = clipper.clipTab({ id: 7 });
    await Promise.resolve();
    expect(extracts).toBe(1);
    expect(ids).toEqual(["clip-1"]);
    expect(sent).toEqual([]);
    hold.resolve(page());
    await expect(pending).resolves.toBe("clipped");
    await expect(again).resolves.toBe("busy");
    await expect(third).resolves.toBe("busy");
    expect(sent.map((clip) => clip.id)).toEqual(["clip-1"]);
  });

  it("clips two tabs at the same time", async () => {
    const first = gate<ExtractedPage>();
    const second = gate<ExtractedPage>();
    const { clipper, sent } = harness({
      extract: async (tab) => (tab.id === 1 ? first.promise : second.promise),
    });
    const pendingFirst = clipper.clipTab({ id: 1, url: "https://example.com/a" });
    const pendingSecond = clipper.clipTab({ id: 2, url: "https://example.com/b" });
    first.resolve(page());
    second.resolve(page());
    await Promise.all([pendingFirst, pendingSecond]);
    expect(sent.map((clip) => clip.url).sort()).toEqual(["https://example.com/a", "https://example.com/b"]);
  });

  it("clips from the toolbar icon and Alt+Shift+K, and a second trigger while busy does not save again", async () => {
    const hold = gate<ExtractedPage>();
    const started = signal();
    const queried = signal();
    const saved = signal();
    const seen: string[] = [];
    let onClick: (tab: ClipTab) => void = () => {};
    let onCommand: (command: string) => void = () => {};
    const tab = { id: 4, url: "https://example.com/post" };
    installKbClipper({
      action: { onClicked: { addListener(listener) { onClick = listener; } } },
      commands: { onCommand: { addListener(listener) { onCommand = listener; } } },
      tabs: {
        query: async () => {
          queried.resolve();
          return [tab];
        },
      },
    }, {
      setBadge: () => {},
      extract: async () => {
        seen.push("extract");
        started.resolve();
        return hold.promise;
      },
      downloadImages: async () => [],
      send: async (clip) => {
        seen.push(`send:${clip.id}`);
        saved.resolve();
      },
      newId: () => "tab-4",
    });
    onClick(tab);
    await started.promise;
    onClick(tab);
    onCommand(CLIP_PAGE_COMMAND);
    onCommand("other");
    await queried.promise;
    expect(seen).toEqual(["extract"]);
    hold.resolve(page());
    await saved.promise;
    expect(seen).toEqual(["extract", "send:tab-4"]);
  });
});
