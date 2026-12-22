import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const SERVER = fileURLToPath(new URL('../dist/index.js', import.meta.url));

function projectWithConfig() {
  const root = mkdtempSync(join(tmpdir(), 'cpi-mcp-project-'));
  mkdirSync(join(root, '.cpi'));
  writeFileSync(join(root, '.cpi', 'config.json'), JSON.stringify({ tenants: { t: { apiKey: 'keys/api.json' } } }));
  return root;
}

// Starts the built server in `cwd`; with `roots`, the client reports them like VS Code does
async function connect(cwd: string, roots?: string[]) {
  const home = mkdtempSync(join(tmpdir(), 'cpi-mcp-home-')); // no user-level config
  const transport = new StdioClientTransport({
    command: process.execPath, args: [SERVER], cwd, stderr: 'ignore',
    env: { PATH: process.env.PATH ?? '', HOME: home },
  });
  const client = new Client({ name: 'test', version: '0' }, { capabilities: roots ? { roots: {} } : {} });
  if (roots) client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: roots.map((r) => ({ uri: pathToFileURL(r).href })) }));
  await client.connect(transport);
  return client;
}

async function tenants(client: Client) {
  const r = await client.callTool({ name: 'cpi_tenants', arguments: {} });
  const text = (r.content as Array<{ text: string }>)[0]!.text;
  return { isError: Boolean(r.isError), text };
}

test('lists the tools with their read-only and destructive hints', async () => {
  const client = await connect(projectWithConfig());
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name), ['cpi_tenants', 'cpi_packages', 'cpi_artifacts', 'cpi_pull', 'cpi_status', 'cpi_endpoints', 'cpi_security_material',
      'iflow_describe', 'iflow_render', 'iflow_validate', 'iflow_diff', 'templates_list',
      'iflow_edit', 'xslt_run', 'mapping_describe', 'script_run',
      'iflow_create', 'iflow_delete', 'cpi_push', 'cpi_version_proposal', 'cpi_save_version', 'cpi_deploy', 'cpi_undeploy', 'cpi_runtime_status', 'cpi_guidelines', 'cpi_check',
      'script_collection_create', 'script_collection_pull', 'script_collection_push', 'script_collection_deploy', 'script_collection_delete',
      'params_set', 'cpi_config_get', 'cpi_config_set',
      'cpi_datastores', 'cpi_datastore_entry', 'cpi_datastore_delete', 'cpi_variables', 'cpi_variable_delete', 'cpi_queues', 'cpi_queue_action',
      'cpi_number_ranges', 'cpi_number_range_set', 'cpi_duplicate_checks', 'cpi_duplicate_check_delete', 'cpi_message_store',
      'cpi_send_message', 'cpi_messages', 'cpi_message', 'cpi_trace', 'cpi_login']);
    assert.deepEqual(tools.filter((t) => !t.annotations?.readOnlyHint).map((t) => t.name), ['cpi_pull', 'iflow_edit', 'script_run',
      'iflow_create', 'iflow_delete', 'cpi_push', 'cpi_save_version', 'cpi_deploy', 'cpi_undeploy',
      'script_collection_create', 'script_collection_pull', 'script_collection_push', 'script_collection_deploy', 'script_collection_delete',
      'params_set', 'cpi_config_set', 'cpi_datastore_delete', 'cpi_variable_delete', 'cpi_queue_action', 'cpi_number_range_set', 'cpi_duplicate_check_delete',
      'cpi_send_message', 'cpi_trace', 'cpi_login']);
    assert.deepEqual(tools.filter((t) => t.annotations?.destructiveHint).map((t) => t.name), ['iflow_delete', 'cpi_push', 'cpi_deploy', 'cpi_undeploy',
      'script_collection_push', 'script_collection_deploy', 'script_collection_delete', 'cpi_config_set',
      'cpi_datastore_delete', 'cpi_variable_delete', 'cpi_queue_action', 'cpi_number_range_set', 'cpi_duplicate_check_delete']);
  } finally {
    await client.close();
  }
});

test('finds the configuration in the working folder when the client reports no roots', async () => {
  const project = projectWithConfig();
  const client = await connect(project);
  try {
    const r = await tenants(client);
    assert.equal(r.isError, false);
    assert.equal(JSON.parse(r.text).configFile, join(project, '.cpi', 'config.json'));
  } finally {
    await client.close();
  }
});

test('uses the client roots: the first one with .cpi/config.json, wherever the server was started', async () => {
  const project = projectWithConfig();
  const elsewhere = mkdtempSync(join(tmpdir(), 'cpi-mcp-other-'));
  const client = await connect(elsewhere, [elsewhere, project]);
  try {
    const r = await tenants(client);
    assert.equal(r.isError, false);
    assert.equal(JSON.parse(r.text).configFile, join(project, '.cpi', 'config.json'));
    assert.equal(JSON.parse(r.text).workspace, project);
  } finally {
    await client.close();
  }
});

test('explains where it looked when there is no configuration', async () => {
  const empty = mkdtempSync(join(tmpdir(), 'cpi-mcp-empty-'));
  const client = await connect(empty);
  try {
    const r = await tenants(client);
    assert.equal(r.isError, true);
    assert.match(r.text, /no configuration found/);
  } finally {
    await client.close();
  }
});

// Workspace = the core test fixtures (one iFlow before and after an XSLT step was inserted)
function projectOnFixtures() {
  const root = projectWithConfig();
  const fixtures = fileURLToPath(new URL('../../core/test/fixtures', import.meta.url));
  writeFileSync(join(root, '.cpi', 'config.json'), JSON.stringify({ tenants: { t: { apiKey: 'keys/api.json' } }, workspace: fixtures }));
  return root;
}

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const r = await client.callTool({ name, arguments: args });
  const text = (r.content as Array<{ text: string }>)[0]!.text;
  let data: Record<string, any> | undefined;
  try { data = JSON.parse(text); } catch { /* a text result (diagram, diff, mapping) */ }
  // one copy of the result only (clients pass every copy to the model)
  assert.equal(r.structuredContent, undefined);
  return { isError: Boolean(r.isError), text, data: data as Record<string, any> };
}

test('local tools on an iFlow in the workspace', async () => {
  const client = await connect(projectOnFixtures());
  try {
    const d = await call(client, 'iflow_describe', { iflow: 'sample-after' });
    assert.equal(d.isError, false);
    assert.equal(d.data.processes[0].steps.find((s: { no?: number }) => s.no === 4).name, 'Aggregate IP data');
    const v = await call(client, 'iflow_validate', { iflow: 'sample-after' });
    assert.deepEqual([v.data.errors, v.data.warnings], [0, 0]);
    const m = await call(client, 'iflow_render', { iflow: 'sample-after' });
    assert.match(m.text, /^```mermaid\nflowchart LR/);
    const diff = await call(client, 'iflow_diff', { iflow: 'sample-after', against: 'sample-before' });
    assert.ok(diff.text.split('\n').includes('+ flow #3 "JSON to XML Converter 1" -> #4 "Aggregate IP data"'));
    const noBase = await call(client, 'iflow_diff', { iflow: 'sample-after' });
    assert.equal(noBase.isError, true);
    assert.match(noBase.text, /no pulled state/);
    // a step whose adapter comes later is written; what a deploy would refuse is reported
    const e = await call(client, 'iflow_edit', { iflow: 'sample-before', dryRun: true, operations: [{ op: 'insert_step', after: 'CallActivity_10', type: 'Content Enricher' }] });
    assert.equal(e.isError, false, e.text);
    assert.match(e.data.beforeDeploy.join(), /needs a receiver adapter/);
    const missing = await call(client, 'iflow_describe', { iflow: 'NoSuchFlow' });
    assert.match(missing.text, /not found .* pull it first/);
  } finally {
    await client.close();
  }
});

test('templates_list: overview and one entry with its defaults', async () => {
  const client = await connect(projectOnFixtures());
  try {
    const all = await call(client, 'templates_list', { kind: 'adapter' });
    assert.equal(all.data.entries.length, 31);
    const cm = await call(client, 'templates_list', { query: 'Content Modifier' });
    assert.equal(cm.data.matches[0].key, 'ctype::FlowstepVariant/cname::Enricher');
    assert.ok(cm.data.matches[0].versions['1.6.6'].properties);
    assert.equal((await call(client, 'templates_list', { query: 'Nope' })).isError, true);
  } finally {
    await client.close();
  }
});

// Refusals that happen before any call to a tenant (no service key needed beyond an empty file)
test('changing tools refuse early: not pulled, read-only tenant, experimental off', async () => {
  const root = projectOnFixtures();
  writeFileSync(join(root, '.cpi', 'keys.json'), JSON.stringify({ oauth: { clientid: 'x', clientsecret: 'x', url: 'https://tenant.invalid', tokenurl: 'https://auth.invalid/token' } }));
  const fixtures = fileURLToPath(new URL('../../core/test/fixtures', import.meta.url));
  writeFileSync(join(root, '.cpi', 'config.json'), JSON.stringify({
    tenants: { dev: { role: 'development', apiKey: 'keys.json', runtimeKey: 'keys.json' }, qa: { apiKey: 'keys.json', runtimeKey: 'keys.json' } },
    defaultTenant: 'dev', workspace: fixtures,
  }));
  const client = await connect(root);
  try {
    assert.match((await call(client, 'cpi_push', { iflow: 'sample-after' })).text, /was not pulled with cpi_pull/);
    assert.match((await call(client, 'iflow_create', { package: 'P', id: 'My Flow' })).text, /"My Flow" is not a valid iFlow Id/);
    assert.match((await call(client, 'cpi_send_message', { path: '/x', tenant: 'qa' })).text, /is readonly: test messages go to development tenants only/);
    assert.match((await call(client, 'script_run', { file: 'x.groovy', tenant: 'qa' })).text, /is readonly: scripts run only on development tenants/);
    assert.match((await call(client, 'cpi_trace', { enable: 'X' })).text, /experimental/);
  } finally {
    await client.close();
  }
});

test('the versioning rules are an MCP resource; a project file replaces the default', async () => {
  const root = projectWithConfig();
  const client = await connect(root);
  try {
    const { resources } = await client.listResources();
    assert.deepEqual(resources.map((r) => r.uri), ['cpi://rules/versioning']);
    const dflt = await client.readResource({ uri: 'cpi://rules/versioning' });
    assert.match((dflt.contents[0] as { text: string }).text, /^# Versioning rules \(default/);
    writeFileSync(join(root, '.cpi', 'my-rules.md'), '# Our rules\nGroovy 4 upgrades are minor.\n');
    writeFileSync(join(root, '.cpi', 'config.json'), JSON.stringify({ tenants: { t: { apiKey: 'keys/api.json' } }, versioning: { rules: 'my-rules.md' } }));
    const own = await client.readResource({ uri: 'cpi://rules/versioning' });
    assert.match((own.contents[0] as { text: string }).text, /^# Our rules/);
  } finally {
    await client.close();
  }
});

test('textconv: the git diff driver prints one fact per line and exits', () => {
  const fixtures = fileURLToPath(new URL('../../core/test/fixtures', import.meta.url));
  const out = execFileSync(process.execPath, [SERVER, 'textconv', join(fixtures, 'sample-after/src/main/resources/scenarioflows/integrationflow/SampleFlow.iflw')], { encoding: 'utf8' });
  assert.match(out, /Aggregate IP data/);
  assert.ok(out.split('\n').length > 20);
  assert.throws(() => execFileSync(process.execPath, [SERVER, 'textconv'], { stdio: 'pipe' }), /usage: cpi-saper-dev-mcp textconv/);
});

test('the server reports the package version', async () => {
  const client = await connect(projectWithConfig());
  try {
    const pkg = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')) as { version: string };
    assert.equal(client.getServerVersion()?.version, pkg.version);
  } finally {
    await client.close();
  }
});

test('toolLog: each tool call is written as one JSON line, off by default', async () => {
  const root = projectWithConfig();
  const plain = await connect(root, [root]);
  await tenants(plain);
  await plain.close();
  assert.throws(() => readFileSync(join(root, '.cpi', 'tools.log'), 'utf8'));

  writeFileSync(join(root, '.cpi', 'config.json'), JSON.stringify({ toolLog: true, tenants: { t: { apiKey: 'keys/api.json' } } }));
  const client = await connect(root, [root]);
  await tenants(client);
  await client.callTool({ name: 'templates_list', arguments: { query: 'Send' } });
  await client.close();
  const lines = readFileSync(join(root, '.cpi', 'tools.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => l.tool), ['cpi_tenants', 'templates_list']);
  assert.deepEqual(lines[1].args, { query: 'Send' });
  assert.match(lines[1].result, /Send/);
  assert.equal(typeof lines[0].ms, 'number');
});

test('repeated identical test messages: a hint from the third same answer, a refusal from the tenth', async () => {
  const { RepeatGuard } = await import('../dist/repeat-guard.js');
  const g = new RepeatGuard();
  const notes = [];
  for (let i = 1; i <= 10; i++) { assert.equal(g.check('req', i), undefined); notes.push(g.record('req', '200 same', i)); }
  assert.deepEqual(notes.map((n) => !!n), [false, false, true, true, true, true, true, true, true, true]);
  assert.match(g.check('req', 11) ?? '', /not sent: this exact request was sent 10 times/);
  assert.equal(g.check('other', 12), undefined, 'another request goes through');
  g.record('other', 'x', 12);
  assert.equal(g.check('req', 13), undefined, 'the count starts again');
  assert.equal(g.record('req', 'different answer', 14), undefined);
});

test('templates_list finds entries by words; a call failing the same way three times in a row says so', async () => {
  const root = projectWithConfig();
  const client = await connect(root, [root]);
  const text = async (args: Record<string, unknown>) => {
    const r = await client.callTool({ name: 'templates_list', arguments: args });
    return { isError: Boolean(r.isError), text: (r.content as Array<{ text: string }>)[0]!.text };
  };
  const near = await text({ query: 'Groovy' });
  assert.equal(near.isError, false);
  assert.match(near.text, /"candidates"[\s\S]*"label": "Groovy Script"/);
  const fails = [await text({ query: 'zzzz' }), await text({ query: 'zzzz' }), await text({ query: 'zzzz' })];
  assert.ok(fails.every((f) => f.isError));
  assert.doesNotMatch(fails[1]!.text, /times in a row/);
  assert.match(fails[2]!.text, /This exact call failed this way 3 times in a row/);
  await client.close();
});

test('recheckBeforeUpload: a change or a designer lock that came while the user was confirming stops the upload', async () => {
  const { recheckBeforeUpload } = await import('../dist/tools/tenant-write.js');
  const { zipSync } = await import('fflate');
  const zip = (iflw: string, params = 'a=1') => zipSync({ 'src/main/resources/x.iflw': new TextEncoder().encode(iflw), 'src/main/resources/parameters.prop': new TextEncoder().encode(params) });
  const seen = zip('<flow/>');
  const on = { recheckBeforeUpload: true, unattendedTestMode: false };
  const tenant = (now: Uint8Array, lock?: { lockedBy?: string }) => {
    const calls: string[] = [];
    return { calls, io: { download: async () => { calls.push('download'); return now; }, locked: async () => { calls.push('locks'); return lock; } } };
  };

  const same = tenant(zip('<flow/>'));
  await recheckBeforeUpload(on, 'Flow', seen, same.io);
  assert.deepEqual(same.calls, ['locks', 'download'], 'nothing changed: both checks ran and passed');

  await assert.rejects(recheckBeforeUpload(on, 'Flow', seen, tenant(zip('<flow changed="1"/>')).io),
    /Flow changed on the tenant while you were confirming \(src\/main\/resources\/x\.iflw\); nothing was uploaded/);
  await assert.rejects(recheckBeforeUpload(on, 'Flow', seen, tenant(zip('<flow/>', 'a=2')).io),
    /changed on the tenant while you were confirming \(src\/main\/resources\/parameters\.prop\)/, 'a "Configure" counts too');
  await assert.rejects(recheckBeforeUpload(on, 'Flow', seen, tenant(zip('<flow/>'), { lockedBy: 'S0001' }).io),
    /Flow was opened in the designer by S0001 while you were confirming; nothing was uploaded/);

  for (const config of [{ recheckBeforeUpload: false, unattendedTestMode: false }, { recheckBeforeUpload: true, unattendedTestMode: true }]) {
    const off = tenant(zip('<flow changed="1"/>'));
    await recheckBeforeUpload(config, 'Flow', seen, off.io);
    assert.deepEqual(off.calls, [], 'switched off, or no dialog (unattendedTestMode): no extra calls');
  }
});

test('cpi_tenants shows where scripts run: this tenant, or another tenant with its key state (never key values)', async () => {
  const root = projectWithConfig();
  writeFileSync(join(root, '.cpi', 'config.json'), JSON.stringify({ tenants: {
    a: { apiKey: 'keys/api.json', role: 'development', scriptRunner: '/v2/test/script' },
    b: { apiKey: 'keys/api.json', role: 'development', scriptRunner: { url: 'https://demo.example.com/http/v2/test/script', key: 'keys/demo-runtime.json' } },
  } }));
  const client = await connect(root, [root]);
  const r = JSON.parse((await tenants(client)).text);
  await client.close();
  const runner = (n: string) => r.tenants.find((t: { name: string }) => t.name === n).scriptRunner;
  assert.deepEqual(runner('a'), { on: 'this tenant', path: '/v2/test/script', key: 'runtimeKey' });
  assert.equal(runner('b').on, 'other tenant');
  assert.equal(runner('b').url, 'https://demo.example.com/http/v2/test/script');
  assert.equal(runner('b').key.status, 'missing');
});

test('iflow_edit: what the call declares is not reported as undeclared; declareParameters declares the rest', async () => {
  const { cpSync } = await import('node:fs');
  const root = projectWithConfig();
  const ws = join(root, 'ws');
  cpSync(fileURLToPath(new URL('../../core/test/fixtures/empty', import.meta.url)), join(ws, 'PKG', 'Flow'), { recursive: true });
  writeFileSync(join(root, '.cpi', 'config.json'), JSON.stringify({ workspace: '../ws', tenants: { t: { apiKey: 'keys/api.json' } } }));
  const client = await connect(root, [root]);
  try {
    const edit = async (args: Record<string, unknown>) => {
      const r = await client.callTool({ name: 'iflow_edit', arguments: { iflow: 'PKG/Flow', ...args } });
      const text = (r.content as Array<{ text: string }>)[0]!.text;
      assert.ok(!r.isError, text);
      return JSON.parse(text);
    };
    const timer = await edit({ operations: [{ op: 'set_start', kind: 'timer', schedule: { every: 15, unit: 'minutes' }, parameter: 'Timer_Schedule' }] });
    assert.ok(!timer.warnings.some((w: string) => /UNDECLARED_PARAMETER \{\{Timer_Schedule\}\}/.test(w)), JSON.stringify(timer.warnings));
    const adapter = await edit({
      operations: [{ op: 'insert_step', after: 'StartEvent_2', type: 'Request Reply', name: 'Call' }, { op: 'add_adapter', step: 'Call', type: 'HTTP', settings: { httpAddressWithoutQuery: '{{Target_Address}}' } }],
      declareParameters: true,
    });
    assert.ok(!adapter.warnings.some((w: string) => /UNDECLARED_PARAMETER/.test(w)), JSON.stringify(adapter.warnings));
    assert.ok(adapter.parameters.some((p: string) => /Target_Address/.test(p)), JSON.stringify(adapter.parameters));
    assert.match(readFileSync(join(ws, 'PKG', 'Flow', 'src', 'main', 'resources', 'parameters.propdef'), 'utf8'), /<name>Target_Address<\/name>/);
  } finally {
    await client.close();
  }
});
