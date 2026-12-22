import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { parseConfig } from '@cpi-saper-dev-mcp/core';
import { audit, confirmAction, Declined } from '../dist/safety.js';

const config = (confirm?: string[]) => parseConfig({ tenants: { t: { apiKey: 'k' } }, ...(confirm ? { confirm } : {}) },
  join(mkdtempSync(join(tmpdir(), 'cpi-safety-')), 'config.json'));

// Stand-in for the SDK server: client capabilities and the user's answer
// (a person needs time to answer: "delay"; "fail" makes the request throw, like the SDK's timeout)
function fakeServer(elicitation: boolean, answer?: { action: 'accept' | 'decline' | 'cancel'; content?: Record<string, unknown> },
  { delay = 450, fail }: { delay?: number; fail?: string } = {}) {
  const asked: string[] = [];
  const timeouts: Array<number | undefined> = [];
  const server = {
    server: {
      getClientCapabilities: () => (elicitation ? { elicitation: {} } : {}),
      elicitInput: async (p: { message: string }, o?: { timeout?: number }) => {
        asked.push(p.message); timeouts.push(o?.timeout);
        if (fail) throw new Error(fail);
        await new Promise((r) => setTimeout(r, delay));
        return answer!;
      },
    },
  } as unknown as McpServer;
  return { server, asked, timeouts };
}

test('confirmAction: not configured -> no question', async () => {
  const { server, asked } = fakeServer(true, { action: 'decline' });
  assert.deepEqual(await confirmAction(server, config(), 'save_version', 'Save?'), {});
  assert.equal(asked.length, 0);
});

test('confirmAction: client without elicitation -> refused with an explanation', async () => {
  const { server } = fakeServer(false);
  await assert.rejects(confirmAction(server, config(), 'push', 'Push?'), /"push" needs your confirmation .* cannot ask \(no MCP elicitation support\)/);
});

test('confirmAction: accept returns the form values; decline and cancel stop the action', async () => {
  const yes = fakeServer(true, { action: 'accept', content: { saveVersion: '1.0.11' } });
  assert.deepEqual(await confirmAction(yes.server, config(), 'deploy', 'Deploy X?'), { saveVersion: '1.0.11' });
  assert.deepEqual(yes.asked, ['Deploy X?']);
  await assert.rejects(confirmAction(fakeServer(true, { action: 'decline' }).server, config(), 'deploy', 'Deploy?'),
    (e: Error) => e instanceof Declined && /the user declined: deploy was not done/.test(e.message));
  await assert.rejects(confirmAction(fakeServer(true, { action: 'cancel' }).server, config(), 'deploy', 'Deploy?'), /closed the question without deciding/);
  // an empty confirm list means: never ask
  assert.deepEqual(await confirmAction(fakeServer(false).server, config([]), 'push', 'Push?'), {});
});

test('confirmAction: a decline nobody could give that fast, and a dialog left unanswered, say what really happened', async () => {
  await assert.rejects(confirmAction(fakeServer(true, { action: 'decline' }, { delay: 0 }).server, config(), 'push', 'Push?'),
    (e: Error) => e instanceof Declined && /answered "decline" at once, without showing the question.*claudeCode\.useTerminal/.test(e.message));
  const slow = fakeServer(true, undefined, { fail: 'MCP error -32001: Request timed out' });
  await assert.rejects(confirmAction(slow.server, config(), 'push', 'Push?'), /not answered within 600 s \(or the client did not show it\): push was not done/);
  assert.deepEqual(slow.timeouts, [600_000], 'the dialog may stay open 10 minutes by default, not the SDK\'s 60 s');
});

test('audit: one JSON line per change', () => {
  const c = config();
  audit(c, { tenant: 't', tool: 'cpi_push', artifact: 'Flow', result: 'pushed' });
  audit(c, { tenant: 't', tool: 'cpi_deploy', artifact: 'Flow', result: 'STARTED' });
  const lines = readFileSync(c.auditLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => [l.tool, l.result]), [['cpi_push', 'pushed'], ['cpi_deploy', 'STARTED']]);
  assert.match(lines[0].time, /^\d{4}-\d\d-\d\dT/);
});

test('unattendedTestMode (test only): no questions, the agent\'s version is used but still checked; audit lines are marked', async () => {
  const c = parseConfig({ tenants: { t: { apiKey: 'k' } }, unattendedTestMode: true }, join(mkdtempSync(join(tmpdir(), 'cpi-unattended-')), 'config.json'));
  const { askVersion, proposal } = await import('../dist/versioning.js');
  const { server, asked } = fakeServer(false);
  assert.deepEqual(await confirmAction(server, c, 'deploy', 'Deploy?'), {});
  const p = proposal('1.2.0');
  assert.deepEqual(await askVersion(server, c, c.tenants.t!, 'Push?', p, { version: '1.3.0', comment: 'minor: new step' }), { version: '1.3.0', comment: 'minor: new step' });
  assert.deepEqual(await askVersion(server, c, c.tenants.t!, 'Push?', p, {}), { version: '1.2.1', comment: 'patch: changes' }, 'the hint when the agent passes nothing');
  await assert.rejects(askVersion(server, c, c.tenants.t!, 'Push?', p, { version: '1.1.0', comment: 'x' }), /must be higher than 1\.2\.0/);
  assert.equal(asked.length, 0);
  audit(c, { tenant: 't', tool: 'cpi_deploy', artifact: 'Flow', result: 'STARTED' });
  assert.equal(JSON.parse(readFileSync(c.auditLog, 'utf8')).mode, 'unattendedTestMode');
  assert.equal(parseConfig({ tenants: { t: { apiKey: 'k' } } }, c.path).unattendedTestMode, false, 'off by default');
});
