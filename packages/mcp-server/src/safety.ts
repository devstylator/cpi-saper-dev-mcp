// Rules every tool that changes a tenant goes through: role and package checks, the user's confirmation, the audit log.
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { packageAllowed, resolvePackage, type Config, type ConfirmableAction, type CpiClient, type TenantConfig } from '@cpi-saper-dev-mcp/core';

/** Development tenant, package allowed by the configuration, and not READ_ONLY content from SAP or partners */
export async function assertMayChange(client: CpiClient, tenant: TenantConfig, packageId: string): Promise<void> {
  if (tenant.role !== 'development') throw new Error(`tenant "${tenant.name}" is ${tenant.role}: the agent may not change it`);
  const pkg = await resolvePackage(client, packageId);
  if (pkg.mode === 'READ_ONLY') throw new Error(`package ${pkg.id} is read-only content (${pkg.vendor || 'SAP or a partner'}); copy it first`);
  if (!packageAllowed(tenant, { id: pkg.id, name: pkg.name })) {
    throw new Error(`package ${pkg.id} ("${pkg.name}") is not in allowedPackages of tenant "${tenant.name}" (${tenant.allowedPackages?.join(', ')})`);
  }
}

type Field =
  | { type: 'string'; title: string; description?: string; default?: string }
  | { type: 'boolean'; title: string; description?: string; default?: boolean };

export class Declined extends Error {}

export const UNATTENDED_WARNING = 'unattendedTestMode is on (TEST ONLY): the agent changes, versions and deploys without ' +
  'asking the user. Not for real development: turn it off in the configuration when testing is done.';

/** Answers faster than this cannot come from a person: the client declined without showing the question */
const NOBODY_ANSWERS_THAT_FAST_MS = 400;

/**
 * Show a form to the user and wait for the answer, at most timeouts.dialogSeconds (the MCP SDK's default, 60 s, was
 * too short: a push failed with "Request timed out" while the dialog was open or not shown, tester report).
 * Returns the answer; a timeout or a decline nobody could have given becomes a Declined with the real reason.
 */
export async function askUser(server: McpServer, config: Config, params: { message: string; requestedSchema: Record<string, unknown> },
  what: string): Promise<{ action: string; content?: Record<string, unknown> }> {
  const started = Date.now();
  let r: { action: string; content?: Record<string, unknown> };
  try {
    r = await server.server.elicitInput({ mode: 'form', ...params } as Parameters<typeof server.server.elicitInput>[0],
      { timeout: config.timeouts.dialogSeconds * 1000 }) as typeof r;
  } catch (e) {
    if (/timed out/i.test((e as Error).message)) {
      throw new Declined(`the dialog was not answered within ${config.timeouts.dialogSeconds} s (or the client did not show it): ${what} was not done. ` +
        'Ask the user to look for the dialog and try again; "timeouts.dialogSeconds" in the configuration sets the time');
    }
    throw e;
  }
  if (r.action !== 'accept' && Date.now() - started < NOBODY_ANSWERS_THAT_FAST_MS) {
    throw new Declined(`the client answered "${r.action}" at once, without showing the question to the user: ${what} was not done. ` +
      'Known in the Claude Code VS Code extension\'s chat panel: set "claudeCode.useTerminal" in VS Code, or use Claude Code in a terminal or another client');
  }
  return r;
}

/**
 * Ask the user to confirm an action through MCP elicitation when the configuration lists it in "confirm".
 * The question goes to the user, not to the agent. Clients that cannot ask (no elicitation capability) are refused
 * with an explanation, so a configured confirmation can never be skipped silently.
 * Returns the form values the user entered (empty when no confirmation is configured).
 * In unattendedTestMode nothing is asked (test only).
 */
export async function confirmAction(server: McpServer, config: Config, action: ConfirmableAction, message: string,
  fields: Record<string, Field> = {}): Promise<Record<string, unknown>> {
  if (!config.confirm.includes(action) || config.unattendedTestMode) return {};
  if (!server.server.getClientCapabilities()?.elicitation) {
    throw new Error(`"${action}" needs your confirmation (setting "confirm" in ${config.path}), but this client cannot ask ` +
      '(no MCP elicitation support). Use a client that supports it (for example Claude Code 2.1.76 or later, or VS Code), ' +
      `or remove "${action}" from "confirm" if you accept changes without a question.`);
  }
  const r = await askUser(server, config, { message, requestedSchema: { type: 'object', properties: fields, required: [] } }, action);
  if (r.action === 'accept') return r.content ?? {};
  throw new Declined(r.action === 'decline' ? `the user declined: ${action} was not done` : `the user closed the question without deciding: ${action} was not done`);
}

/** One JSON line per tenant change: time, tenant, tool, artifact, outcome */
export function audit(config: Config, entry: { tenant: string; tool: string; artifact: string; result: string; details?: Record<string, unknown> }) {
  try {
    mkdirSync(dirname(config.auditLog), { recursive: true });
    const mode = config.unattendedTestMode ? { mode: 'unattendedTestMode' } : {};
    appendFileSync(config.auditLog, `${JSON.stringify({ time: new Date().toISOString(), ...entry, ...mode })}\n`);
  } catch (e) {
    console.error(`cpi-saper-dev-mcp: audit log ${config.auditLog} not writable: ${(e as Error).message}`);
  }
}
