# Agent Loop and Mission Control runbook

> **RETIRED — historical evidence only (2026-11-30).** Do not follow the archived connection, credential, gateway or workflow instructions below. PRODUCT-CLEANUP-001 removed the Agent Loop and Responses orchestration; `/responses/status`, `/responses/config` and legacy Agent Loop HTTP routes are covered by retirement regression tests. The old SPA deep links redirect to Fleet. The former `/v1` gateway is not a current supported client contract. For current MCP connection guidance see [ChatGPT connection](chatgpt-connect.md), [OpenAI Secure MCP Tunnel](openai-secure-mcp-tunnel.md) and [Mission Control](mission-control.md). Source integration is not a live deployment claim. The original record is preserved below.

## Public OpenAI-compatible endpoint

Use the public HTTPS base URL with `/v1`, not `/mcp`. The gateway exposes `/v1/models` and `/v1/responses` for Codex-compatible clients. The current model id is `folderforge-agent`.

## Safe execution contract

Requests are routed through the durable Agent Loop: discovery, weighted expert council, governed implementation workflow, and verification. A request without a validated `implementationWorkflowId` fails closed with `agent_loop_blocked`; it must never claim a repository change without changed-path evidence.

## Mission Control checks

Use the dashboard to inspect gateway state at `/responses/status`, configure the selected implementation workflow at `/responses/config`, and monitor Agent Loop progress. Keep `/mcp` reserved for MCP clients and use `/v1` for OpenAI-compatible clients.

## Remote Codex connection

Configure the remote Codex client with the public HTTPS `/v1` base URL, model `folderforge-agent`, and the issued bearer credential. Treat quick-tunnel URLs as ephemeral and rotate credentials if exposure is suspected.
