// A boxed turn whose capability names no Boat reaches a host-side computer proxy: the VPS one, or the Local VM one.
import type { ServerResponse } from "node:http";

import type { AutoVmClaimSlot } from "./auto-vm-claims.ts";
import type { ControlState } from "./control-client.ts";
import { localVmComputerServes, localVmComputerTurn } from "./local-vm-computer-rpc.ts";
import { vpsComputerTurn } from "./vps-computer-rpc.ts";

export async function boxedComputerMcpTurn(turn: {
  body: { method?: unknown; params?: unknown };
  res: ServerResponse;
  json(res: ServerResponse, status: number, payload: unknown): void;
  botId: string;
  threadId: string;
  generation: string;
  claim: AutoVmClaimSlot | undefined;
  vmContainer?: string;
  assertActive(): void;
  takeSequence(): number;
  gate(since: number): Promise<ControlState>;
  personCame(since: number): boolean;
  signal?: AbortSignal;
}): Promise<void> {
  const claimed = turn.claim?.owner.generation === turn.generation;
  if (claimed && turn.claim?.vps) {
    await vpsComputerTurn({
      body: turn.body, res: turn.res, json: turn.json, botId: turn.botId, assertActive: turn.assertActive,
      takeSequence: turn.takeSequence, gate: turn.gate, personCame: turn.personCame, signal: turn.signal,
    });
    return;
  }
  const namedVm = Boolean(turn.vmContainer);
  if (localVmComputerServes(turn.threadId, turn.generation, turn.vmContainer) && (namedVm || (claimed && turn.claim?.localVm))) {
    await localVmComputerTurn({
      body: turn.body, res: turn.res, json: turn.json, threadId: turn.threadId, generation: turn.generation, vmContainer: turn.vmContainer,
      assertActive: turn.assertActive, takeSequence: turn.takeSequence, gate: turn.gate, personCame: turn.personCame, signal: turn.signal,
    });
    return;
  }
  turn.json(turn.res, 403, { error: "this turn has no cloud computer" });
}
