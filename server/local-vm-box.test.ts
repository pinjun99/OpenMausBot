import { describe, expect, it, vi } from "vitest";

vi.mock("./bot-box/box.ts", () => ({
  botBox: { enabled: vi.fn(() => false) },
}));

import { botBox } from "./bot-box/box.ts";
import { harnessMcpTokenEnv } from "./harness-mcp-token.ts";
import { SPAWNED_PROXIES } from "./proxy-paths.ts";
import { forgetLocalVmComputers, localVmComputerServes } from "./local-vm-computer-rpc.ts";
import { containerComputerMcp } from "./local-vm-box.ts";
import { SHARED_LOCAL_VM_TARGET } from "./container-computer.ts";

const control = { url: "http://127.0.0.1:8799/api/internal/computer-control?botId=bot", token: "turn-token" };

describe("Local VM inside the bot box", () => {
  it("mounts the harness computer proxy while the bot box is on, without exposing Docker", () => {
    forgetLocalVmComputers();
    vi.mocked(botBox.enabled).mockReturnValue(true);
    const connection = containerComputerMcp("docker", control, undefined, false, "thread-vm", "gen-vm");
    expect(connection.command).toBe(process.execPath);
    expect(connection.args).toEqual([SPAWNED_PROXIES.harnessMcp, "computer"]);
    expect(connection.env.OMB_HARNESS_URL).toBe("http://127.0.0.1:8799");
    expect(connection.env[harnessMcpTokenEnv("computer")]).toBe("turn-token");
    expect(connection.env.OMB_CONTROL_URL).toBeUndefined();
    expect(connection.env.OMB_CONTROL_TOKEN).toBeUndefined();
    expect(JSON.stringify(connection)).not.toMatch(/docker\.sock|\/var\/run\/docker/);
    expect(connection.args.join(" ")).not.toContain("docker");
    expect(localVmComputerServes("thread-vm", "gen-vm", SHARED_LOCAL_VM_TARGET.containerName)).toBe(true);
    expect(localVmComputerServes("thread-vm", "other-gen", SHARED_LOCAL_VM_TARGET.containerName)).toBe(false);
  });

  it("refuses a boxed Local VM mount that has no turn capability", () => {
    vi.mocked(botBox.enabled).mockReturnValue(true);
    expect(() => containerComputerMcp("docker")).toThrow(/turn capability/);
  });

  it("mounts normally while the bot box is off", () => {
    vi.mocked(botBox.enabled).mockReturnValue(false);
    const connection = containerComputerMcp("podman");
    expect(connection.command).toBe(process.execPath);
    expect(connection.args).toContain("podman");
    expect(connection.args[0]).toBe(SPAWNED_PROXIES.containerMcp);
  });
});
