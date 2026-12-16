import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { AppConfig } from "../config.ts";
import type { RequestAuth } from "../request-auth.ts";
import { installLibrarySkill, skillsLibraryRoot } from "../skill-library.ts";
import { callRoute } from "./call-route.ts";
import { createWorkspaceSkillsRoutes } from "./workspace-skills.ts";

const owner: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function routes() {
  const dataDir = mkdtempSync(join(tmpdir(), "omb-workspace-skills-route-"));
  dirs.push(dataDir);
  return createWorkspaceSkillsRoutes({ store: { bots: () => [], bot: () => undefined } as never, team: false, localAvailable: true, dataDir });
}

// url.pathname keeps the escapes, so a segment that is not valid percent-encoding reaches the handler as typed.
const BAD = "%E0%A4%A";

describe("a workspace skill route and a path segment that is not valid percent-encoding", () => {
  it.each([
    ["PATCH", `/api/workspace-skills/item/${BAD}`],
    ["DELETE", `/api/workspace-skills/item/${BAD}`],
    ["GET", `/api/workspace-skills/item/${BAD}/file`],
    ["POST", `/api/workspace-skills/item/${BAD}/duplicate`],
    ["DELETE", `/api/workspace-skills/linked-folders/${BAD}`],
    ["PATCH", `/api/workspace-skills/plugins/${BAD}`],
    ["DELETE", `/api/workspace-skills/plugins/${BAD}`],
  ])("answers %s %s with 400 instead of throwing", async (method, path) => {
    const reply = await callRoute(routes(), { method, path, auth: owner });
    expect(reply.status).toBe(400);
    expect(String(reply.body.error)).toMatch(/percent-encoding/);
  });

  it("still answers a well-formed id that names no skill", async () => {
    const reply = await callRoute(routes(), { method: "GET", path: "/api/workspace-skills/item/ws%3Amissing/file", auth: owner });
    expect(reply.status).toBe(404);
  });

  it("still answers a well-formed plugin name that names no plugin", async () => {
    const reply = await callRoute(routes(), { method: "DELETE", path: "/api/workspace-skills/plugins/missing-plugin", auth: owner });
    expect(reply.status).toBe(404);
  });
});

describe("Skill Finder and a skill assigned from the library", () => {
  it("lists the assignment under that bot when the library is on", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "omb-ws-route-library-"));
    dirs.push(dataDir);
    const name = "review-prs";
    const text = `---\nname: ${name}\ndescription: Read the diff.\n---\n\n# ${name}\n\nRead the diff.\n`;
    expect(installLibrarySkill({ name, instructions: text, source: "Team library", reviewState: "approved", root: skillsLibraryRoot(dataDir) })).not.toHaveProperty("error");
    const store = {
      bots: [{ id: "ada", name: "Ada", assignedSkills: [name] }, { id: "bea", name: "Bea", assignedSkills: [] as string[] }],
      bot: (id: string) => (id === "ada" ? { id, name: "Ada" } : id === "bea" ? { id, name: "Bea" } : undefined),
    };
    const off = createWorkspaceSkillsRoutes({ store: store as never, team: false, localAvailable: false, dataDir });
    const on = createWorkspaceSkillsRoutes({
      store: store as never,
      team: false,
      localAvailable: false,
      dataDir,
      cfg: { features: { skillsLibrary: true } } as AppConfig,
    });
    const ids = async (route: ReturnType<typeof createWorkspaceSkillsRoutes>) => {
      const reply = await callRoute(route, { method: "GET", path: "/api/workspace-skills", auth: owner });
      expect(reply.status).toBe(200);
      return (reply.body.skills as Array<{ id: string }>).map((skill) => skill.id);
    };
    expect(await ids(off)).not.toContain(`library:ada:${name}`);
    const listed = await ids(on);
    expect(listed).toContain(`library:ada:${name}`);
    expect(listed).not.toContain(`library:bea:${name}`);
  });

  it("turns a library assignment off and back on from the bot's switch", async () => {
    const name = "finder-review";
    const text = `---\nname: ${name}\ndescription: Read the diff.\n---\n\n# ${name}\n\nRead the diff.\n`;
    expect(installLibrarySkill({ name, instructions: text, source: "Team library", reviewState: "approved" })).not.toHaveProperty("error");
    const bots = [{ id: "finder-ada", name: "Ada", assignedSkills: [name] as string[] }];
    const store = {
      bots,
      bot: (id: string) => bots.find((bot) => bot.id === id),
      patchBot: (id: string, patch: { assignedSkills?: string[] }) => {
        const bot = bots.find((one) => one.id === id);
        if (bot && patch.assignedSkills) bot.assignedSkills = patch.assignedSkills;
        return bot;
      },
    };
    const route = createWorkspaceSkillsRoutes({
      store: store as never,
      team: false,
      localAvailable: false,
      cfg: { features: { skillsLibrary: true } } as AppConfig,
    });
    const ids = async () => {
      const reply = await callRoute(route, { method: "GET", path: "/api/workspace-skills", auth: owner });
      return (reply.body.skills as Array<{ id: string }>).map((skill) => skill.id);
    };
    expect(await ids()).toContain(`library:finder-ada:${name}`);
    const off = await callRoute(route, {
      method: "PATCH",
      path: `/api/workspace-skills/item/${encodeURIComponent(`library:finder-ada:${name}`)}`,
      body: { enabled: false },
      auth: owner,
    });
    expect(off.status).toBe(200);
    expect(bots[0]!.assignedSkills).toEqual([]);
    expect(await ids()).not.toContain(`library:finder-ada:${name}`);
    const on = await callRoute(route, {
      method: "PATCH",
      path: `/api/workspace-skills/item/${encodeURIComponent(`library:finder-ada:${name}`)}`,
      body: { enabled: true },
      auth: owner,
    });
    expect(on.status).toBe(200);
    expect(bots[0]!.assignedSkills).toEqual([name]);
    expect(await ids()).toContain(`library:finder-ada:${name}`);
  });
});