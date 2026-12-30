// Local VM computer MCP needs the host Docker socket. The bot box does not expose it (mounting docker.sock would be
// root-equivalent), so a boxed turn starts the harness computer proxy and the host keeps the Local VM bridge.
import { botBox } from "./bot-box/box.ts";
import {
  containerComputerMcp as mountContainerComputerMcp,
  type LocalVmTarget,
  SHARED_LOCAL_VM_TARGET,
} from "./container-computer.ts";
import { localVmComputerTools, localVmHostTarget } from "./local-vm-computer-rpc.ts";

type Runtime = Parameters<typeof mountContainerComputerMcp>[0];

/** Drop-in for containerComputerMcp. With the bot box on, the engine gets the harness computer mount and the host
 * holds the Docker bridge. `deskJournal`: its bridge records each call for the Skill Burger. */
export function containerComputerMcp(
  runtime: Runtime,
  control?: { url: string; token: string },
  target: LocalVmTarget = SHARED_LOCAL_VM_TARGET,
  deskJournal = false,
  threadId?: string,
  generation?: string,
): ReturnType<typeof mountContainerComputerMcp> {
  if (botBox.enabled()) {
    if (!control || !threadId || !generation) throw Object.assign(new Error("The Local VM needs a turn capability while the bot box is on"), { status: 409, code: "bot_box" });
    return localVmComputerTools(threadId, generation, control, new URL(control.url).origin, localVmHostTarget(runtime, target, deskJournal));
  }
  const mounted = mountContainerComputerMcp(runtime, control, target);
  return deskJournal && control ? { ...mounted, env: { ...mounted.env, OMB_COMPUTER_JOURNAL: "desk" } } : mounted;
}
