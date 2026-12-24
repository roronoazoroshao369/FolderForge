export type AuditEventType =
  | "tool_call"
  | "tool_result"
  | "tool_replay"
  | "tool_error"
  | "policy_deny"
  | "policy_change"
  | "rate_limited" // Read compatibility for pre-retirement audit history only.
  | "approval_request"
  | "approval_resolved"
  | "workspace_activate"
  | "process_event"
  | "task_event"
  | "server_start"
  | "dashboard_action"
  | "share_session"
  | "audit_repair"
  | "mcp_web_bridge_materialized"
  | "mcp_client_auto_install"
  | "provision_event"
  | "tunnel_event"
  | "workspace_route";

export interface AuditEvent {
  ts: string;
  type: AuditEventType;
  tool?: string;
  risk?: string;
  ok?: boolean;
  durationMs?: number;
  summary?: string;
  detail?: Record<string, unknown>;
}
