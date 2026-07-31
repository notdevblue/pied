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
  /** Shown to the user so they know what leaves the machine. */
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
  onAgentStateChange(handler: (e: AgentStateEvent) => void): Disposable;
  onPublished(handler: (e: PublishEvent) => void): Disposable;
  /**
   * Any irreversible outbound action (posting to Slack, filing a ticket) must
   * go through here. Resolves false when the user declines.
   */
  requestUserApproval(request: ApprovalRequest): Promise<boolean>;
}
