import { describe, expect, it, vi } from "vitest";
import { boxedComputerMcpTurn } from "./boxed-computer-mcp.ts";
import { forgetLocalVmComputers, localVmComputerTools } from "./local-vm-computer-rpc.ts";
import { forgetVpsComputers } from "./vps-computer-rpc.ts";

const CONTROL = { url: "http://127.0.0.1:8799/api/internal/computer-control?botId=bot", token: "turn-token" };

const turn = (over: Partial<Parameters<typeof boxedComputerMcpTurn>[0]> = {}) => {
  const json = vi.fn();
  return {
    json,
    args: {
      body: { method: "tools/list" },
      res: {} as never,
      json,
      botId: "bot",
      threadId: "thread-vm",
      generation: "gen-vm",
      claim: undefined,
      assertActive: () => {},
      takeSequence: () => 1,
      gate: async () => ({ held: false, helpOpen: false }),
      personCame: () => false,
      ...over,
    } satisfies Parameters<typeof boxedComputerMcpTurn>[0],
  };
};

describe("boxed computer MCP dispatch", () => {
  it("refuses a boxed turn that mounted neither a VPS nor a Local VM", async () => {
    forgetLocalVmComputers();
    forgetVpsComputers();
    const { json, args } = turn({ threadId: "thread-none" });
    await boxedComputerMcpTurn(args);
    expect(json).toHaveBeenCalledWith({}, 403, { error: "this turn has no cloud computer" });
  });

  it("refuses a leftover Local VM mount from another turn of the same thread", async () => {
    forgetLocalVmComputers();
    localVmComputerTools("thread-vm", "old-gen", CONTROL, "http://127.0.0.1:8799", { runtime: "docker", container: "omb-vm" });
    const { json, args } = turn({ vmContainer: "omb-vm" });
    await boxedComputerMcpTurn(args);
    expect(json).toHaveBeenCalledWith({}, 403, { error: "this turn has no cloud computer" });
  });

  it("refuses a Local VM capability that names a different container than the mount", async () => {
    forgetLocalVmComputers();
    localVmComputerTools("thread-vm", "gen-vm", CONTROL, "http://127.0.0.1:8799", { runtime: "docker", container: "omb-vm" });
    const { json, args } = turn({ vmContainer: "omb-other" });
    await boxedComputerMcpTurn(args);
    expect(json).toHaveBeenCalledWith({}, 403, { error: "this turn has no cloud computer" });
  });

  it("refuses a this-computer capability even when the thread still has a Local VM mount", async () => {
    forgetLocalVmComputers();
    localVmComputerTools("thread-vm", "gen-vm", CONTROL, "http://127.0.0.1:8799", { runtime: "docker", container: "omb-vm" });
    const { json, args } = turn();
    await boxedComputerMcpTurn(args);
    expect(json).toHaveBeenCalledWith({}, 403, { error: "this turn has no cloud computer" });
  });
});
