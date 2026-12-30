import { describe, expect, it, vi } from "vitest";
import { boxedComputerMcpTurn } from "./boxed-computer-mcp.ts";
import { forgetLocalVmComputers } from "./local-vm-computer-rpc.ts";

describe("boxed computer MCP dispatch", () => {
  it("refuses a boxed turn that mounted neither a VPS nor a Local VM", async () => {
    forgetLocalVmComputers();
    const json = vi.fn();
    await boxedComputerMcpTurn({
      body: { method: "tools/list" },
      res: {} as never,
      json,
      botId: "bot",
      threadId: "thread-none",
      generation: "gen",
      claim: undefined,
      localVm: false,
      assertActive: () => {},
      takeSequence: () => 1,
      gate: async () => ({ held: false, helpOpen: false }),
      personCame: () => false,
    });
    expect(json).toHaveBeenCalledWith({}, 403, { error: "this turn has no cloud computer" });
  });
});
