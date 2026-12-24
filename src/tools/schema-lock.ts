/**
 * FolderForge tool-schema lock (1.0 freeze).
 *
 * This file is the SOURCE OF TRUTH for the public native tool surface at 1.0. Tool
 * names and their `mutates` / `risk` contract are frozen here. Any change that
 * renames a tool, removes one, or alters its mutation/risk classification is a
 * BREAKING change: it must be a major-version bump and an intentional edit to
 * this file.
 *
 * NOTE: some tools (e.g. `parse_errors`) are internal helpers but still live in
 * the native registry. They are frozen here because the schema-lock guard is
 * intentionally strict: CI should catch any accidental changes to the live tool
 * catalog.
 *
 * Adding a brand-new tool is backwards-compatible: register it, then add an
 * entry here. The guard test (`tests/unit/schema-lock.test.ts`) fails if the
 * live registry and this lock ever diverge, so accidental renames/removals are
 * caught in CI.
 *
 * DO NOT edit casually. Treat edits to this file as API changes.
 */

import type { RiskLevel } from '../core/types.js';

export interface FrozenTool {
  /** Stable public tool name. Renaming is a breaking change. */
  name: string;
  /** Whether the tool mutates workspace/system state. */
  mutates: boolean;
  /** Frozen default risk classification (shell_exec is re-classified per call). */
  risk: RiskLevel;
}

/**
 * The frozen 1.0 native tool catalog. Child-MCP adapter tools (namespaced,
 * e.g. `serena__find_symbol`) are intentionally NOT part of the frozen surface
 * because they are discovered dynamically from external servers.
 */
export const FROZEN_TOOLS: readonly FrozenTool[] = [
  // --- workspace ---
  { name: 'workspace_status', mutates: false, risk: 'LOW' },
  { name: 'capsule_status', mutates: false, risk: 'LOW' },
  { name: 'isolation_list', mutates: false, risk: 'LOW' },
  { name: 'isolation_create', mutates: true, risk: 'MEDIUM' },
  { name: 'isolation_status', mutates: false, risk: 'LOW' },
  { name: 'isolation_diff', mutates: false, risk: 'LOW' },
  { name: 'isolation_apply', mutates: true, risk: 'HIGH' },
  { name: 'isolation_rollback', mutates: true, risk: 'HIGH' },
  { name: 'isolation_discard', mutates: true, risk: 'HIGH' },
  { name: 'isolation_reconcile_missing', mutates: true, risk: 'HIGH' },
  { name: 'isolation_restore_reconciled', mutates: true, risk: 'HIGH' },
  { name: 'workspace_list', mutates: false, risk: 'LOW' },
  { name: 'workspace_health', mutates: false, risk: 'LOW' },
  { name: 'workspace_route', mutates: false, risk: 'LOW' },
  { name: 'mcp_tool_search', mutates: false, risk: 'LOW' },
  { name: 'workspace_activate', mutates: true, risk: 'MEDIUM' },
  { name: 'workspace_switch', mutates: true, risk: 'MEDIUM' },
  { name: 'workspace_deactivate', mutates: true, risk: 'MEDIUM' },
  { name: 'workspace_onboard', mutates: true, risk: 'MEDIUM' },
  { name: 'project_detect_commands', mutates: false, risk: 'LOW' },
  { name: 'project_analyze', mutates: false, risk: 'LOW' },
  { name: 'code_context', mutates: false, risk: 'LOW' },
  { name: 'patch_transaction', mutates: true, risk: 'MEDIUM' },
  { name: 'project_verify', mutates: true, risk: 'MEDIUM' },
  { name: 'change_summary', mutates: false, risk: 'LOW' },
  { name: 'plugin_list', mutates: false, risk: 'LOW' },
  { name: 'plugin_inspect', mutates: false, risk: 'LOW' },
  { name: 'plugin_install', mutates: true, risk: 'HIGH' },
  { name: 'plugin_update', mutates: true, risk: 'HIGH' },
  { name: 'plugin_enable', mutates: true, risk: 'MEDIUM' },
  { name: 'plugin_disable', mutates: true, risk: 'MEDIUM' },
  { name: 'plugin_uninstall', mutates: true, risk: 'HIGH' },
  { name: 'plugin_health', mutates: true, risk: 'MEDIUM' },
  { name: 'workflow_create', mutates: true, risk: 'MEDIUM' },
  { name: 'workflow_run', mutates: true, risk: 'MEDIUM' },
  { name: 'workflow_resume', mutates: true, risk: 'MEDIUM' },
  { name: 'workflow_status', mutates: false, risk: 'LOW' },
  { name: 'workflow_list', mutates: false, risk: 'LOW' },
  { name: 'workflow_cancel', mutates: true, risk: 'MEDIUM' },
  { name: 'workflow_pause', mutates: true, risk: 'MEDIUM' },
  { name: 'workflow_handoff', mutates: true, risk: 'HIGH' },
  { name: 'workflow_claim', mutates: true, risk: 'MEDIUM' },
  { name: 'workflow_proof_pack', mutates: true, risk: 'MEDIUM' },
  { name: 'workflow_proof_verify', mutates: false, risk: 'LOW' },
  { name: 'workflow_proof_list', mutates: false, risk: 'LOW' },
  { name: 'workflow_report', mutates: false, risk: 'LOW' },
  { name: 'artifact_put', mutates: true, risk: 'MEDIUM' },
  { name: 'artifact_list', mutates: false, risk: 'LOW' },
  { name: 'artifact_get', mutates: false, risk: 'LOW' },
  { name: 'artifact_compare', mutates: true, risk: 'MEDIUM' },
  { name: 'artifact_delete', mutates: true, risk: 'HIGH' },



  // --- verified plugin marketplace ---
  { name: 'marketplace_list', mutates: false, risk: 'LOW' },
  { name: 'marketplace_inspect', mutates: false, risk: 'LOW' },
  { name: 'marketplace_scan', mutates: false, risk: 'LOW' },
  { name: 'marketplace_sync', mutates: true, risk: 'HIGH' },
  { name: 'marketplace_quarantine', mutates: true, risk: 'HIGH' },
  { name: 'marketplace_install', mutates: true, risk: 'HIGH' },
  { name: 'marketplace_export', mutates: true, risk: 'MEDIUM' },
  { name: 'marketplace_package', mutates: true, risk: 'HIGH' },
  { name: 'marketplace_publisher_add', mutates: true, risk: 'HIGH' },
  { name: 'marketplace_publisher_revoke', mutates: true, risk: 'HIGH' },
  { name: 'marketplace_publisher_list', mutates: false, risk: 'LOW' },
  { name: 'marketplace_moderate', mutates: true, risk: 'HIGH' },

  // --- distributed coordinator ---
  { name: 'distributed_status', mutates: false, risk: 'LOW' },
  { name: 'distributed_job_submit', mutates: true, risk: 'MEDIUM' },
  { name: 'distributed_job_status', mutates: false, risk: 'LOW' },
  { name: 'distributed_job_list', mutates: false, risk: 'LOW' },
  { name: 'distributed_job_cancel', mutates: true, risk: 'HIGH' },
  { name: 'distributed_job_retry', mutates: true, risk: 'HIGH' },
  { name: 'distributed_completion_verify', mutates: false, risk: 'LOW' },
  { name: 'distributed_recover', mutates: true, risk: 'MEDIUM' },
  { name: 'distributed_worker_register', mutates: true, risk: 'HIGH' },
  { name: 'distributed_worker_rotate', mutates: true, risk: 'HIGH' },
  { name: 'distributed_worker_revoke', mutates: true, risk: 'HIGH' },
  { name: 'distributed_worker_list', mutates: false, risk: 'LOW' },
  { name: 'distributed_worker_lease', mutates: true, risk: 'MEDIUM' },
  { name: 'distributed_worker_ack', mutates: true, risk: 'MEDIUM' },
  { name: 'distributed_worker_heartbeat', mutates: true, risk: 'MEDIUM' },
  { name: 'distributed_worker_complete', mutates: true, risk: 'MEDIUM' },
  { name: 'distributed_worker_fail', mutates: true, risk: 'MEDIUM' },

  // --- in-memory creative source ---
  { name: 'creative_generate_svg', mutates: false, risk: 'LOW' },

  // --- files ---
  { name: 'file_read', mutates: false, risk: 'LOW' },
  { name: 'file_read_many', mutates: false, risk: 'LOW' },
  { name: 'file_write', mutates: true, risk: 'MEDIUM' },
  { name: 'file_patch', mutates: true, risk: 'MEDIUM' },
  { name: 'file_edit_block', mutates: true, risk: 'MEDIUM' },
  { name: 'file_move', mutates: true, risk: 'MEDIUM' },
  { name: 'file_copy', mutates: true, risk: 'MEDIUM' },
  { name: 'list_directory', mutates: false, risk: 'LOW' },
  { name: 'file_delete', mutates: true, risk: 'HIGH' },

  // --- search ---
  { name: 'search_files', mutates: false, risk: 'LOW' },
  { name: 'search_text', mutates: false, risk: 'LOW' },
  { name: 'search_ast', mutates: false, risk: 'LOW' },

  // --- terminal ---
  { name: 'shell_exec', mutates: true, risk: 'MEDIUM' },

  // --- processes ---
  { name: 'process_start', mutates: true, risk: 'MEDIUM' },
  { name: 'process_read', mutates: false, risk: 'LOW' },
  { name: 'process_tail', mutates: false, risk: 'LOW' },
  { name: 'process_write', mutates: true, risk: 'MEDIUM' },
  { name: 'process_stop', mutates: true, risk: 'MEDIUM' },
  { name: 'process_list', mutates: false, risk: 'LOW' },
  { name: 'process_kill', mutates: true, risk: 'HIGH' },

  // --- git ---
  { name: 'git_status', mutates: false, risk: 'LOW' },
  { name: 'git_diff', mutates: false, risk: 'LOW' },
  { name: 'git_log', mutates: false, risk: 'LOW' },
  { name: 'git_show', mutates: false, risk: 'LOW' },
  { name: 'git_blame', mutates: false, risk: 'LOW' },
  { name: 'git_branch', mutates: false, risk: 'LOW' },
  { name: 'git_fetch', mutates: true, risk: 'MEDIUM' },
  { name: 'git_pull', mutates: true, risk: 'HIGH' },
  { name: 'git_stash', mutates: true, risk: 'MEDIUM' },
  { name: 'git_add', mutates: true, risk: 'MEDIUM' },
  { name: 'git_checkout', mutates: true, risk: 'MEDIUM' },
  { name: 'git_commit', mutates: true, risk: 'HIGH' },
  { name: 'git_push', mutates: true, risk: 'CRITICAL' },
  { name: 'git_reset', mutates: true, risk: 'CRITICAL' },

  // --- build / quality ---
  { name: 'run_test', mutates: false, risk: 'LOW' },
  { name: 'run_lint', mutates: false, risk: 'LOW' },
  { name: 'run_typecheck', mutates: false, risk: 'LOW' },
  { name: 'run_build', mutates: true, risk: 'MEDIUM' },
  { name: 'run_coverage', mutates: false, risk: 'LOW' },
  // NOTE: parse_errors is an internal helper tool used by build/quality tooling.
  // It is part of the native registry and therefore frozen for 1.0.
  { name: 'parse_errors', mutates: false, risk: 'MEDIUM' },

  // --- packages (Gap 2) ---
  { name: 'pkg_list', mutates: false, risk: 'LOW' },
  { name: 'pkg_outdated', mutates: false, risk: 'LOW' },
  { name: 'pkg_audit', mutates: false, risk: 'LOW' },
  { name: 'pkg_run', mutates: true, risk: 'MEDIUM' },
  { name: 'pkg_add', mutates: true, risk: 'HIGH' },
  { name: 'pkg_remove', mutates: true, risk: 'HIGH' },

  // --- formatting (Gap 3) ---
  { name: 'format_check', mutates: false, risk: 'LOW' },
  { name: 'format_apply', mutates: true, risk: 'MEDIUM' },

  // --- memory ---
  { name: 'memory_list', mutates: false, risk: 'LOW' },
  { name: 'memory_read', mutates: false, risk: 'LOW' },
  { name: 'memory_write', mutates: true, risk: 'MEDIUM' },
  { name: 'memory_update', mutates: true, risk: 'MEDIUM' },

  // --- code intelligence ---
  { name: 'code_symbols_overview', mutates: false, risk: 'LOW' },
  { name: 'code_find_symbol', mutates: false, risk: 'LOW' },
  { name: 'code_find_references', mutates: false, risk: 'LOW' },
  { name: 'code_find_definition', mutates: false, risk: 'LOW' },
  { name: 'code_find_implementations', mutates: false, risk: 'LOW' },
  { name: 'code_diagnostics', mutates: false, risk: 'LOW' },
  { name: 'code_replace_symbol_body', mutates: true, risk: 'MEDIUM' },
  { name: 'code_insert_before_symbol', mutates: true, risk: 'MEDIUM' },
  { name: 'code_insert_after_symbol', mutates: true, risk: 'MEDIUM' },
  { name: 'code_rename_symbol', mutates: true, risk: 'MEDIUM' },

  // --- browser ---
  { name: 'browser_snapshot', mutates: false, risk: 'LOW' },
  { name: 'browser_console', mutates: false, risk: 'LOW' },
  { name: 'browser_network', mutates: false, risk: 'LOW' },
  { name: 'browser_open', mutates: true, risk: 'MEDIUM' },
  { name: 'browser_click', mutates: true, risk: 'MEDIUM' },
  { name: 'browser_type', mutates: true, risk: 'MEDIUM' },
  { name: 'browser_screenshot', mutates: true, risk: 'MEDIUM' },
  { name: 'browser_set_viewport', mutates: true, risk: 'MEDIUM' },
  { name: 'browser_visual_compare', mutates: true, risk: 'MEDIUM' },
  { name: 'browser_accessibility_audit', mutates: false, risk: 'LOW' },
  { name: 'browser_emulation_status', mutates: false, risk: 'LOW' },
  { name: 'browser_emulate', mutates: true, risk: 'MEDIUM' },
  { name: 'browser_flow_run', mutates: true, risk: 'MEDIUM' },
  { name: 'browser_close', mutates: true, risk: 'MEDIUM' },
  { name: 'browser_eval', mutates: true, risk: 'HIGH' },

  // --- database ---
  { name: 'db_list_connections', mutates: false, risk: 'LOW' },
  { name: 'db_list_tables', mutates: false, risk: 'LOW' },
  { name: 'db_describe_table', mutates: false, risk: 'LOW' },
  { name: 'db_query_readonly', mutates: false, risk: 'LOW' },
  { name: 'db_explain', mutates: false, risk: 'LOW' },
  { name: 'db_connect', mutates: true, risk: 'MEDIUM' },
  { name: 'db_run_migration', mutates: true, risk: 'HIGH' },
  { name: 'db_write', mutates: true, risk: 'HIGH' },

  // --- security ---
  { name: 'secret_scan', mutates: false, risk: 'LOW' },

  // --- provision (ADR-0012 Phase 1: per-folder MCP fleet) ---
  { name: 'provision_create', mutates: true, risk: 'MEDIUM' },
  { name: 'provision_list', mutates: false, risk: 'LOW' },
  { name: 'provision_status', mutates: false, risk: 'LOW' },
  { name: 'provision_start', mutates: true, risk: 'HIGH' },
  { name: 'provision_stop', mutates: true, risk: 'MEDIUM' },
  { name: 'provision_logs', mutates: false, risk: 'LOW' },
  { name: 'provision_destroy', mutates: true, risk: 'HIGH' },
  { name: 'provision_health', mutates: false, risk: 'LOW' },
  { name: 'provision_restart', mutates: true, risk: 'HIGH' },
  { name: 'provision_update', mutates: true, risk: 'MEDIUM' },
  { name: 'provision_set_auth', mutates: true, risk: 'HIGH' },
  { name: 'provision_rotate_token', mutates: true, risk: 'HIGH' },
  { name: 'provision_rotate_credential', mutates: true, risk: 'HIGH' },
  { name: 'provision_openai_tunnel_start', mutates: true, risk: 'HIGH' },
  { name: 'provision_openai_tunnel_stop', mutates: true, risk: 'MEDIUM' },
  { name: 'provision_openai_tunnel_logs', mutates: false, risk: 'LOW' },

  // --- adaptive gateway (single-pipeline dispatch; classifyCall re-keys to the target) ---
  // NOTE: call_runtime_tool is frozen at its LISTING envelope (read-only) so
  // scope-filtered tools/list keeps the gateway visible; every concrete call is
  // re-classified to the target's mutates/risk contract before governance.
  { name: 'call_runtime_tool', mutates: false, risk: 'MEDIUM' },
  { name: 'tool_manifest', mutates: false, risk: 'LOW' },

  // --- tunnels (ADR-0012 Phase 3: quick-tunnel public exposure) ---
  { name: 'tunnel_start', mutates: true, risk: 'HIGH' },
  { name: 'tunnel_stop', mutates: true, risk: 'MEDIUM' },
  { name: 'tunnel_list', mutates: false, risk: 'LOW' },
  { name: 'tunnel_status', mutates: false, risk: 'LOW' },
  { name: 'tunnel_providers', mutates: false, risk: 'LOW' },

  // --- policy / audit / approvals ---
  { name: 'policy_get', mutates: false, risk: 'LOW' },
  { name: 'policy_explain', mutates: false, risk: 'LOW' },
  { name: 'policy_set_mode', mutates: true, risk: 'MEDIUM' },
  { name: 'audit_recent', mutates: false, risk: 'LOW' },
  // NOTE: audit_export and approval_request are not in TOOL_RISK, so they fall
  // back to the defineTool default of MEDIUM. They are frozen here at their
  // ACTUAL runtime risk to keep the lock truthful. Reclassifying them to LOW is
  // a deliberate, separate change (see docs/roadmap.md post-1.0 notes).
  { name: 'audit_export', mutates: false, risk: 'MEDIUM' },
  { name: 'approval_status', mutates: false, risk: 'LOW' },
  { name: 'approval_approve', mutates: true, risk: 'LOW' },
  { name: 'approval_deny', mutates: true, risk: 'LOW' },
  { name: 'approval_request', mutates: false, risk: 'MEDIUM' },

  // --- game (Godot) - read tier (Step 1) ---
  { name: 'game_get_godot_version', mutates: false, risk: 'LOW' },
  { name: 'game_get_project_info', mutates: false, risk: 'LOW' },
  { name: 'game_read_scene', mutates: false, risk: 'LOW' },
  { name: 'game_read_project_settings', mutates: false, risk: 'LOW' },
  { name: 'game_list_project_files', mutates: false, risk: 'LOW' },
  { name: 'game_read_file', mutates: false, risk: 'LOW' },

  // --- game (Godot) - edit tier (Step 2) ---
  { name: 'game_write_file', mutates: true, risk: 'HIGH' },
  { name: 'game_delete_file', mutates: true, risk: 'CRITICAL' },
  { name: 'game_create_directory', mutates: true, risk: 'MEDIUM' },
  { name: 'game_rename_file', mutates: true, risk: 'HIGH' },
  { name: 'game_create_scene', mutates: true, risk: 'HIGH' },
  { name: 'game_add_node', mutates: true, risk: 'HIGH' },
  { name: 'game_remove_node', mutates: true, risk: 'HIGH' },
  { name: 'game_modify_node', mutates: true, risk: 'HIGH' },
  { name: 'game_attach_script', mutates: true, risk: 'HIGH' },
  { name: 'game_create_script', mutates: true, risk: 'CRITICAL' },
  { name: 'game_create_resource', mutates: true, risk: 'HIGH' },
  { name: 'game_modify_project_settings', mutates: true, risk: 'HIGH' },

  // --- game (Godot) - runtime read tier (Step 3) ---
  { name: 'game_runtime_status', mutates: false, risk: 'LOW' },
  { name: 'game_get_scene_tree', mutates: false, risk: 'LOW' },
  { name: 'game_get_node_info', mutates: false, risk: 'LOW' },
  { name: 'game_get_ui', mutates: false, risk: 'LOW' },
  { name: 'game_get_performance', mutates: false, risk: 'LOW' },
  { name: 'game_get_nodes_in_group', mutates: false, risk: 'LOW' },
  { name: 'game_find_nodes_by_class', mutates: false, risk: 'LOW' },
  { name: 'game_get_errors', mutates: false, risk: 'LOW' },
  { name: 'game_get_logs', mutates: false, risk: 'LOW' },
  { name: 'game_pause', mutates: true, risk: 'MEDIUM' },
  { name: 'game_wait', mutates: true, risk: 'MEDIUM' },
  { name: 'game_eval', mutates: true, risk: 'CRITICAL' },

  // --- game (Godot) - runtime mutation + input tier (Step 4) ---
  // Family 8: runtime node manipulation
  { name: 'game_get_property', mutates: false, risk: 'LOW' },
  { name: 'game_set_property', mutates: true, risk: 'HIGH' },
  { name: 'game_call_method', mutates: true, risk: 'CRITICAL' },
  { name: 'game_instantiate_scene', mutates: true, risk: 'HIGH' },
  { name: 'game_runtime_remove_node', mutates: true, risk: 'HIGH' },
  { name: 'game_change_scene', mutates: true, risk: 'HIGH' },
  { name: 'game_reparent_node', mutates: true, risk: 'HIGH' },
  // Family 9: runtime signals
  { name: 'game_connect_signal', mutates: true, risk: 'HIGH' },
  { name: 'game_disconnect_signal', mutates: true, risk: 'HIGH' },
  { name: 'game_emit_signal', mutates: true, risk: 'HIGH' },
  { name: 'game_list_signals', mutates: false, risk: 'LOW' },
  { name: 'game_await_signal', mutates: false, risk: 'LOW' },
  // Family 5 + 14: runtime input injection
  { name: 'game_screenshot', mutates: false, risk: 'LOW' },
  { name: 'game_input_state', mutates: false, risk: 'LOW' },
  { name: 'game_click', mutates: true, risk: 'MEDIUM' },
  { name: 'game_key_press', mutates: true, risk: 'MEDIUM' },
  { name: 'game_mouse_move', mutates: true, risk: 'MEDIUM' },
  { name: 'game_key_hold', mutates: true, risk: 'MEDIUM' },
  { name: 'game_key_release', mutates: true, risk: 'MEDIUM' },
  { name: 'game_scroll', mutates: true, risk: 'MEDIUM' },
  { name: 'game_mouse_drag', mutates: true, risk: 'MEDIUM' },
  { name: 'game_gamepad', mutates: true, risk: 'MEDIUM' },
  { name: 'game_touch', mutates: true, risk: 'MEDIUM' },
  { name: 'game_input_action', mutates: true, risk: 'MEDIUM' },
  // Family 10 + 22: runtime animation
  { name: 'game_play_animation', mutates: true, risk: 'MEDIUM' },
  { name: 'game_tween_property', mutates: true, risk: 'MEDIUM' },
  { name: 'game_animation_tree', mutates: true, risk: 'MEDIUM' },
  { name: 'game_animation_control', mutates: true, risk: 'MEDIUM' },
  { name: 'game_skeleton_ik', mutates: true, risk: 'MEDIUM' },
  // Family 23: advanced audio
  { name: 'game_audio_effect', mutates: true, risk: 'MEDIUM' },
  { name: 'game_audio_bus_layout', mutates: true, risk: 'MEDIUM' },
  { name: 'game_audio_spatial', mutates: true, risk: 'MEDIUM' },
  // Family 19: system & window
  { name: 'game_os_info', mutates: false, risk: 'LOW' },
  { name: 'game_time_scale', mutates: true, risk: 'MEDIUM' },
  { name: 'game_window', mutates: true, risk: 'HIGH' },
  { name: 'game_process_mode', mutates: true, risk: 'HIGH' },
  { name: 'game_world_settings', mutates: true, risk: 'HIGH' },
  { name: 'game_script', mutates: true, risk: 'CRITICAL' },
  // Family 25: UI controls
  { name: 'game_ui_control', mutates: true, risk: 'MEDIUM' },
  { name: 'game_ui_text', mutates: true, risk: 'MEDIUM' },
  { name: 'game_ui_popup', mutates: true, risk: 'MEDIUM' },
  { name: 'game_ui_tree', mutates: true, risk: 'MEDIUM' },
  { name: 'game_ui_item_list', mutates: true, risk: 'MEDIUM' },
  { name: 'game_ui_tabs', mutates: true, risk: 'MEDIUM' },
  { name: 'game_ui_menu', mutates: true, risk: 'MEDIUM' },
  { name: 'game_ui_range', mutates: true, risk: 'MEDIUM' },
  // Family 16: advanced runtime (Step 5a)
  { name: 'game_get_camera', mutates: false, risk: 'LOW' },
  { name: 'game_raycast', mutates: false, risk: 'LOW' },
  { name: 'game_get_audio', mutates: false, risk: 'LOW' },
  { name: 'game_navigate_path', mutates: false, risk: 'LOW' },
  { name: 'game_serialize_state', mutates: false, risk: 'LOW' },
  { name: 'game_audio_play', mutates: true, risk: 'MEDIUM' },
  { name: 'game_audio_bus', mutates: true, risk: 'MEDIUM' },
  { name: 'game_create_timer', mutates: true, risk: 'MEDIUM' },
  { name: 'game_debug_draw', mutates: true, risk: 'MEDIUM' },
  { name: 'game_set_camera', mutates: true, risk: 'HIGH' },
  { name: 'game_spawn_node', mutates: true, risk: 'HIGH' },
  { name: 'game_set_shader_param', mutates: true, risk: 'HIGH' },
  { name: 'game_tilemap', mutates: true, risk: 'HIGH' },
  { name: 'game_add_collision', mutates: true, risk: 'HIGH' },
  { name: 'game_environment', mutates: true, risk: 'HIGH' },
  { name: 'game_manage_group', mutates: true, risk: 'HIGH' },
  { name: 'game_set_particles', mutates: true, risk: 'HIGH' },
  { name: 'game_create_animation', mutates: true, risk: 'HIGH' },
  { name: 'game_physics_body', mutates: true, risk: 'HIGH' },
  { name: 'game_create_joint', mutates: true, risk: 'HIGH' },
  { name: 'game_bone_pose', mutates: true, risk: 'HIGH' },
  { name: 'game_ui_theme', mutates: true, risk: 'HIGH' },
  { name: 'game_viewport', mutates: true, risk: 'HIGH' },
  // Family 18: networking (Step 5b)
  { name: 'game_http_request', mutates: true, risk: 'CRITICAL' },
  { name: 'game_websocket', mutates: true, risk: 'CRITICAL' },
  { name: 'game_multiplayer', mutates: true, risk: 'CRITICAL' },
  { name: 'game_rpc', mutates: true, risk: 'CRITICAL' },
  // Family 20: 3D rendering & geometry (Step 5b)
  { name: 'game_csg', mutates: true, risk: 'HIGH' },
  { name: 'game_multimesh', mutates: true, risk: 'HIGH' },
  { name: 'game_procedural_mesh', mutates: true, risk: 'HIGH' },
  { name: 'game_light_3d', mutates: true, risk: 'HIGH' },
  { name: 'game_mesh_instance', mutates: true, risk: 'HIGH' },
  { name: 'game_gridmap', mutates: true, risk: 'HIGH' },
  { name: 'game_3d_effects', mutates: true, risk: 'HIGH' },
  { name: 'game_gi', mutates: true, risk: 'HIGH' },
  { name: 'game_path_3d', mutates: true, risk: 'HIGH' },
  { name: 'game_sky', mutates: true, risk: 'HIGH' },
  { name: 'game_camera_attributes', mutates: true, risk: 'HIGH' },
  { name: 'game_navigation_3d', mutates: true, risk: 'HIGH' },
  { name: 'game_physics_3d', mutates: true, risk: 'HIGH' },
  // Family 21: 2D systems (Step 5b)
  { name: 'game_canvas', mutates: true, risk: 'HIGH' },
  { name: 'game_canvas_draw', mutates: true, risk: 'HIGH' },
  { name: 'game_light_2d', mutates: true, risk: 'HIGH' },
  { name: 'game_parallax', mutates: true, risk: 'HIGH' },
  { name: 'game_shape_2d', mutates: true, risk: 'HIGH' },
  { name: 'game_path_2d', mutates: true, risk: 'HIGH' },
  { name: 'game_physics_2d', mutates: true, risk: 'HIGH' },
  // Family 26: rendering & resources (Step 5b)
  { name: 'game_render_settings', mutates: true, risk: 'HIGH' },
  { name: 'game_resource', mutates: true, risk: 'HIGH' },


  { name: 'game_set_main_scene', mutates: true, risk: 'HIGH' },

  // Step 5c: project management (PROC) + headless project/editor CLI tier.
  { name: 'game_list_projects', mutates: false, risk: 'LOW' },
  { name: 'game_run_project', mutates: true, risk: 'MEDIUM' },
  { name: 'game_launch_editor', mutates: true, risk: 'MEDIUM' },
  { name: 'game_stop_project', mutates: true, risk: 'MEDIUM' },
  { name: 'game_get_debug_output', mutates: false, risk: 'LOW' },
  { name: 'game_export_project', mutates: true, risk: 'MEDIUM' },
  { name: 'game_save_scene', mutates: true, risk: 'HIGH' },
  { name: 'game_get_uid', mutates: false, risk: 'LOW' },
  { name: 'game_update_project_uids', mutates: true, risk: 'HIGH' },
  { name: 'game_create_project', mutates: true, risk: 'CRITICAL' },
  { name: 'game_manage_autoloads', mutates: true, risk: 'HIGH' },
  { name: 'game_manage_input_map', mutates: true, risk: 'HIGH' },
  { name: 'game_manage_export_presets', mutates: true, risk: 'HIGH' },
  { name: 'game_manage_layers', mutates: true, risk: 'HIGH' },
  { name: 'game_manage_plugins', mutates: true, risk: 'HIGH' },
  { name: 'game_manage_translations', mutates: true, risk: 'HIGH' },

  // Step 5d: remaining editor/scene helpers (149/149).
  { name: 'game_load_sprite', mutates: true, risk: 'HIGH' },
  { name: 'game_export_mesh_library', mutates: true, risk: 'HIGH' },
  { name: 'game_manage_scene_signals', mutates: true, risk: 'HIGH' },
  { name: 'game_manage_shader', mutates: true, risk: 'CRITICAL' },
  { name: 'game_manage_theme_resource', mutates: true, risk: 'HIGH' },
  { name: 'game_manage_resource', mutates: true, risk: 'HIGH' },
  { name: 'game_locale', mutates: true, risk: 'MEDIUM' },

  // --- Wave 3: desktop computer-use & virtual display pool (UA-020) ---
  { name: 'desktop_display_allocate', mutates: true, risk: 'MEDIUM' },
  { name: 'desktop_display_list', mutates: false, risk: 'LOW' },
  { name: 'desktop_display_release', mutates: true, risk: 'MEDIUM' },
  { name: 'desktop_window_list', mutates: false, risk: 'LOW' },
  { name: 'desktop_window_focus', mutates: true, risk: 'MEDIUM' },
  { name: 'desktop_screenshot', mutates: false, risk: 'MEDIUM' },
  { name: 'desktop_input', mutates: true, risk: 'HIGH' },
  { name: 'desktop_clipboard', mutates: true, risk: 'HIGH' },
  { name: 'desktop_a11y_tree', mutates: false, risk: 'LOW' },

  // --- Wave 3: scoped host capability broker (UA-015) ---
  { name: 'capability_grant_create', mutates: true, risk: 'HIGH' },
  { name: 'capability_grant_list', mutates: false, risk: 'LOW' },
  { name: 'capability_grant_check', mutates: false, risk: 'LOW' },
  { name: 'capability_grant_revoke', mutates: true, risk: 'HIGH' },

  // --- Wave 4: Blender 3D headless adapter (UA-011 / UA-012) ---
  { name: 'blender_scene_inspect', mutates: false, risk: 'LOW' },
  { name: 'blender_scene_edit', mutates: true, risk: 'MEDIUM' },
  { name: 'blender_render_preview', mutates: true, risk: 'MEDIUM' },
  { name: 'blender_export_asset', mutates: true, risk: 'MEDIUM' },

  // --- Wave 4: Creative 2D v2 & Media/Office pipeline (UA-022) ---
  { name: 'creative_svg_document', mutates: true, risk: 'MEDIUM' },
  { name: 'creative_svg_inspect', mutates: false, risk: 'LOW' },
  { name: 'creative_vector_raster_export', mutates: true, risk: 'MEDIUM' },
  { name: 'media_probe', mutates: false, risk: 'LOW' },
  { name: 'media_ffmpeg_process', mutates: true, risk: 'MEDIUM' },
  { name: 'office_document_convert', mutates: true, risk: 'MEDIUM' },

  // --- Wave 5: Built-in Creative, 2D/3D Asset, SFX Audio & Game Design tools ---
  { name: 'sprite_atlas_pack', mutates: true, risk: 'MEDIUM' },
  { name: 'pbr_map_from_image', mutates: true, risk: 'MEDIUM' },
  { name: 'ldtk_level_edit', mutates: true, risk: 'MEDIUM' },
  { name: 'sfx_synthesize', mutates: true, risk: 'MEDIUM' },
  { name: 'asset_gltf_optimize', mutates: true, risk: 'MEDIUM' },
  { name: 'cc0_asset_fetch', mutates: true, risk: 'MEDIUM' },
  { name: 'game_balance_sim', mutates: false, risk: 'LOW' },
  { name: 'narrative_audit', mutates: true, risk: 'LOW' },

  // --- Wave 6: Sensory Vision, Fast Web, Pro Office, Embodiment Audio, OS Reflexes & Semantic Memory ---
  { name: 'vision_ocr', mutates: false, risk: 'LOW' },
  { name: 'web_search', mutates: false, risk: 'LOW' },
  { name: 'web_fetch_clean', mutates: false, risk: 'LOW' },
  { name: 'pdf_read_deep', mutates: false, risk: 'LOW' },
  { name: 'office_workbook_pro', mutates: true, risk: 'MEDIUM' },
  { name: 'tts_speak', mutates: true, risk: 'LOW' },
  { name: 'audio_listen', mutates: true, risk: 'MEDIUM' },
  { name: 'stt_transcribe', mutates: false, risk: 'LOW' },
  { name: 'os_notify', mutates: true, risk: 'LOW' },
  { name: 'autonomy_schedule', mutates: true, risk: 'MEDIUM' },
  { name: 'memory_semantic_search', mutates: false, risk: 'LOW' },

  // --- Wave 8: Autonomous Nervous System & Embodied OS Tools ---
  { name: 'archive_bundle', mutates: true, risk: 'MEDIUM' },
  { name: 'desktop_ground_and_act', mutates: true, risk: 'HIGH' },

  // --- Wave 9: Pure-TypeScript Creative PSD/GIMP & Multi-Engine Shader/VFX Tools ---
  { name: 'psd_gimp_layer_inspect_and_raster', mutates: true, risk: 'MEDIUM' },
  { name: 'shader_and_vfx_author', mutates: true, risk: 'MEDIUM' },

  // --- Wave 10: Pure-TypeScript Aseprite (.ase/.aseprite), MagicaVoxel (.vox) & Game Asset VRAM/PoT Linter ---
  { name: 'universal_asset_linter_and_aseprite', mutates: true, risk: 'MEDIUM' },

] as const;

/** Set of frozen tool names for O(1) membership checks. */
export const FROZEN_TOOL_NAMES: ReadonlySet<string> = new Set(
  FROZEN_TOOLS.map((t) => t.name)
);

/** Lookup the frozen contract for a tool name. */
export function frozenTool(name: string): FrozenTool | undefined {
  return FROZEN_TOOLS.find((t) => t.name === name);
}
