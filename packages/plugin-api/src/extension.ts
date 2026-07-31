import type { DoctorCheck } from './doctor.js';

export interface Disposable {
  dispose(): void;
}

export interface McpServerConfig {
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}

/** Which agents an extension's MCP server is attached to. */
export type McpScope = 'orchestrator' | 'worker' | 'both';

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  /** JSON Schema for the tool input. */
  readonly inputSchema: Record<string, unknown>;
}

export type ToolHandler = (input: unknown) => Promise<unknown>;

export interface AgentStateEvent {
  readonly agentId: string;
  readonly from: string;
  readonly to: string;
  readonly at: string;
}

export interface PublishEvent {
  readonly agentId: string;
  readonly taskId: string;
  readonly ref?: string;
  readonly changedFiles: readonly string[];
  readonly at: string;
}

export interface ApprovalRequest {
  readonly title: string;
  readonly detail: string;
  /**
   * Where this is going — a host, a channel, a URL. Shown verbatim so the user
   * can see what leaves the machine before saying yes.
   */
  readonly outboundTo?: string;
}

/**
 * Contribution points available to an extension.
 *
 * Everything here is optional capability. The core boots and runs its full
 * feature set with zero extensions loaded — that invariant is covered by a test.
 */
export interface ExtensionContext {
  registerMcpServer(name: string, config: McpServerConfig, scope: McpScope): Disposable;
  registerOrchestratorTool(tool: ToolDefinition, run: ToolHandler): Disposable;
  /**
   * Report health into `pied doctor`.
   *
   * An extension that depends on an external CLI or a login has to be able to
   * say so, or the diagnose → fix → diagnose loop has a blind spot exactly where
   * setup usually fails. The callback must not throw; a rejection is reported as
   * a failed check rather than taking the report down.
   */
  registerDoctorCheck(run: () => Promise<readonly DoctorCheck[]>): Disposable;
  onAgentStateChange(handler: (e: AgentStateEvent) => void): Disposable;
  onPublished(handler: (e: PublishEvent) => void): Disposable;
  /**
   * Any irreversible outbound action (posting to Slack, filing a ticket) must
   * go through here. Resolves false when the user declines.
   */
  requestUserApproval(request: ApprovalRequest): Promise<boolean>;
}
