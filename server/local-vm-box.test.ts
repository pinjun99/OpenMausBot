import { describe, expect, it, vi } from "vitest";

vi.mock("./bot-box/box.ts", () => ({
  botBox: { enabled: vi.fn(() => false) },
}));

import { botBox } from "./bot-box/box.ts";
import { harnessMcpTokenEnv } from "./harness-mcp-token.ts";
import { SPAWNED_PROXIES } from "./proxy-paths.ts";
import { forgetLocalVmComputers, localVmComputerMounted } from "./local-vm-computer-rpc.ts";
import { containerComputerMcp } from "./local-vm-box.ts";

const control = { url: "http://127.0.0.1:8799/api/internal/computer-control?botId=bot", token: "turn-token" };

describe("Local VM inside the bot box", () => {
  it("mounts the harness computer proxy while the bot box is on, without exposing Docker", () => {
    forgetLocalVmComputers();
    vi.mocked(botBox.enabled).mockReturnValue(true);
    const connection = containerComputerMcp("docker", control, undefined, false, "thread-vm");
    expect(connection.command).toBe(process.execPath);
    expect(connection.args).toEqual([SPAWNED_PROXIES.harnessMcp, "computer"]);
    expect(connection.env.OMB_HARNESS_URL).toBe("http://127.0.0.1:8799");
    expect(connection.env[harnessMcpTokenEnv("computer")]).toBe("turn-token");
    expect(connection.args.join(" ")).not.toContain("docker");
    expect(localVmComputerMounted("thread-vm")).toBe(true);
  });

  it("mounts normally while the bot box is off", () => {
    vi.mocked(botBox.enabled).mockReturnValue(false);
    const connection = containerComputerMcp("podman");
    expect(connection.command).toBe(process.execPath);
    expect(connection.args).toContain("podman");
    expect(connection.args[0]).toBe(SPAWNED_PROXIES.containerMcp);
  });
});
