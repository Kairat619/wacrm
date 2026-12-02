/**
 * Switches for the reliability rollout. All default to OFF, so merging the code
 * changes nothing until the matching migration is applied and the flag is set.
 * Turning one off restores the previous path. Read per call, so tests can set
 * them per case.
 */
function flag(name: string): boolean {
  return process.env[name] === 'true';
}

/** Save webhook payloads before acknowledging. Needs migration 061 and the worker. */
export function durableWebhookIntakeEnabled(): boolean {
  return flag('WEBHOOK_DURABLE_INTAKE');
}

/** Store inbound media in R2 through background jobs. Needs migration 062, the worker and R2. */
export function mediaJobsEnabled(): boolean {
  return flag('MEDIA_JOBS_ENABLED');
}

/** Save outbound messages before calling Meta. Needs migration 063 and the worker. */
export function outboundPersistFirstEnabled(): boolean {
  return flag('OUTBOUND_PERSIST_FIRST');
}

/**
 * Global kill switch for the AI sales agent (tool-calling path). Needs
 * migrations 067–069. Off: the agent never runs and the existing one-shot
 * auto-reply behaves exactly as before. Per-account `agent_mode` applies on
 * top of this.
 */
export function aiAgentEnabled(): boolean {
  return flag('AI_AGENT_ENABLED');
}

/**
 * Kill switch for the AI agent *sending* to customers (Phase 6). Off: live
 * accounts fall back to drafts and the one-shot auto-reply keeps replying;
 * the inbox and CRM work as usual. Needs migration 073 and AI_AGENT_ENABLED.
 */
export function aiAgentSendEnabled(): boolean {
  return flag('AI_AGENT_ENABLED') && flag('AI_AGENT_SEND_ENABLED');
}
