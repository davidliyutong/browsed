import type { CollabMode } from "../types";
import type { CollabPolicy, InputEvent, LiveSession } from "./types";

/**
 * Phase 1 exclusive control handoff policy:
 * Only the single active operator holding the control lock may send input,
 * write/read clipboard, or trigger dynamic XRandR resize (when enabled on the browser).
 */
export class ExclusiveCollabPolicy implements CollabPolicy {
  readonly mode = "exclusive" as const;

  canSendInput(session: LiveSession, _event: InputEvent): boolean {
    return session.role === "operator" && session.isController;
  }

  canResize(session: LiveSession): boolean {
    return session.role === "operator" && session.isController && session.allowDynamicResize;
  }

  canWriteClipboard(session: LiveSession): boolean {
    return session.role === "operator" && session.isController;
  }

  canReadClipboard(session: LiveSession): boolean {
    return session.role === "operator" && session.isController;
  }
}

export class CollabPolicyRegistry {
  private readonly policies = new Map<string, CollabPolicy>();

  constructor(list: readonly CollabPolicy[] = [new ExclusiveCollabPolicy()]) {
    for (const policy of list) this.register(policy);
  }

  register(policy: CollabPolicy): void {
    this.policies.set(policy.mode, policy);
  }

  get(mode: string): CollabPolicy {
    const policy = this.policies.get(mode);
    if (!policy) throw new Error(`unsupported collab mode: ${mode}`);
    return policy;
  }

  modes(): readonly CollabMode[] {
    return [...this.policies.keys()] as CollabMode[];
  }
}

export const defaultCollabPolicies = new CollabPolicyRegistry();

export function supportedCollabModes(): readonly CollabMode[] {
  return defaultCollabPolicies.modes();
}

export function policyForMode(mode: CollabMode): CollabPolicy {
  return defaultCollabPolicies.get(mode);
}
