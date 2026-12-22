/**
 * Per-deployment branding. Each company that runs this CRM sets its own
 * names with env vars; unset values keep the original deployment's names,
 * so an existing deployment is unchanged.
 */

/** Product name in the browser title and UI text. Inlined at build time. */
export const APP_NAME =
  process.env.NEXT_PUBLIC_APP_NAME?.trim() || 'SharapatCRM';

/**
 * Business the AI sales agent works for, named in its system prompt.
 * Server-only. Changing it changes the prompt text, so bump PROMPT_VERSION
 * in src/lib/ai/agent/prompt.ts if a deployment's runs are evaluated.
 */
export function businessName(): string {
  return process.env.AI_AGENT_BUSINESS_NAME?.trim() || 'Sharapat';
}
