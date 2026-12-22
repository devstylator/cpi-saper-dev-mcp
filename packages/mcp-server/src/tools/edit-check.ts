import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  applyEdits, DEPLOY_CHECKS, WORK_IN_PROGRESS, describe, setParams, type EditEffects, diffIflows, findElement, groovyVersionOf, mappingText, parseIflw, readMapping,
  resourceRefs, runScript, runXslt, scriptCollectionRefs, selectTenant, serializeIflw, validate, type EditOp,
} from '@cpi-saper-dev-mcp/core';
import { catalogOf, context, localIflow, scriptRunnerOf, type ToolContext } from '../context.js';
import { collectionIssues, syncCollectionRequirements } from '../collections.js';
import { toolError, toolResult } from '../result.js';

const iflowArg = z.string().describe('Local iFlow: its Id (searched as <workspace>/<package>/<id>/), its folder, or its .iflw file');
const ref = z.string().describe('Step id (preferred) or its exact, unique name');
const kv = z.record(z.string(), z.string());

const row = z.object({
  name: z.string(),
  value: z.string(),
  type: z.enum(['constant', 'expression', 'xpath', 'header', 'property']).default('constant')
    .describe('constant; expression = Camel Simple like ${header.x}; xpath; header/property = copy from another header/property'),
  datatype: z.string().optional().describe('Java type, e.g. java.lang.String (xpath result type)'),
  action: z.enum(['Create', 'Delete']).default('Create'),
});

const operation = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('insert_step'),
    after: ref.optional().describe('Step after which to insert (must have exactly one outgoing flow)'),
    route: z.string().optional().describe('Instead of after: a route of a router or branch of a multicast (id or name); the step goes at its start'),
    type: z.string().describe('Catalog entry (templates_list): label like "Content Modifier", component name like "Enricher", or key'),
    version: z.string().optional().describe('Component version; default: the version this iFlow already uses, else the latest'),
    name: z.string().optional().describe('Step name; default: the catalog label'),
    settings: kv.optional().describe('Settings to change from the catalog defaults; script steps need "script" (file under script/, v2/<name>.groovy for 2.x; with scriptCollection the file name in the collection)'),
    process: z.string().optional().describe('Process Call / Looping Process Call: the local integration process to call (id or name; add_local_process creates one)'),
    loop: z.object({
      condition: z.string().describe('Repeat while this holds, e.g. ${property.hasMore} = \'true\''),
      max: z.number().int().positive().optional().describe('At most this many times (default 100)'),
      expressionType: z.enum(['NonXML', 'XML']).optional().describe('NonXML: Camel Simple (default); XML: XPath'),
    }).optional().describe('Looping Process Call: the loop'),
    scriptCollection: z.string().optional().describe('Groovy/JavaScript step: Id of a script collection of the same package the script comes from (settings.script = its file name, e.g. "Utils.groovy"); the manifest requirement is written'),
    mapping: z.string().optional().describe('XSLT Mapping / Message Mapping: the file under src/main/resources, e.g. "mapping/orders.xsl" (a bare name means mapping/); sets mappinguri, mappingpath and mappingname as the designer does'),
    expression: z.string().optional().describe('Filter: the XPath of the nodes to keep, e.g. "/Orders/Order[region=\'EU\']" (stored as wrapContent; xpathType is only the value type: Nodelist, Node, Boolean, Integer, String)'),
    headers: z.array(row).optional().describe('Content Modifier: message headers to set'),
    properties: z.array(row).optional().describe('Content Modifier: exchange properties to set'),
  }),
  z.object({ op: z.literal('remove_step'), step: ref.describe('Step to remove (an adapter on it must be removed first)') }),
  z.object({
    op: z.literal('add_adapter'),
    step: ref.describe('Where the adapter connects: a message start event or Poll Enrich (sender adapter), Request Reply, Send, Content Enricher or a message end event (receiver adapter)'),
    type: z.string().describe('Adapter from the catalog (templates_list kind=adapter): label like "SFTP", component name like "sap:HTTP", or key when the label is ambiguous (OData); the direction follows from the step'),
    version: z.string().optional().describe('Adapter version; default: the version this iFlow already uses, else the latest'),
    name: z.string().optional().describe('Label of the connection in the diagram; default: the adapter type'),
    participant: z.string().optional().describe('Sender/Receiver box (id or name) to connect; a new box when no box has this name; default: a free box, else a new one'),
    settings: kv.optional().describe('Settings to change from the catalog defaults (e.g. urlPath for HTTPS, httpAddressWithoutQuery for HTTP)'),
  }),
  z.object({ op: z.literal('layout') }).describe('Tidy the diagram of a straight iFlow (Start -> steps -> End, one process, no branches): one evenly spaced row, the pool fitted, receivers below their steps; branched flows are refused'),
  z.object({
    op: z.literal('add_exception_subprocess'),
    process: z.string().optional().describe('Process id or name; default: the main integration process'),
    name: z.string().optional().describe('Default "Exception Subprocess 1"'),
    end: z.enum(['error', 'message']).default('error')
      .describe('error: Error Start -> Error End, the message fails and the sender gets the error; message: Error Start -> End, the subprocess sends the reply (set it with steps)'),
  }).describe('Add an exception subprocess (one per process), drawn below the main flow; insert steps into it with insert_step after its Error Start'),
  z.object({ op: z.literal('add_local_process'), name: z.string().optional().describe('Default "Local Integration Process <n>"') })
    .describe('Add a local integration process (a pool below the others, Start -> End); insert steps after its start, call it with a Process Call step ("process")'),
  z.object({
    op: z.literal('set_start'),
    process: z.string().optional().describe('Integration process (id or name); default: the main one'),
    kind: z.enum(['timer', 'message']).describe('timer: a scheduled iFlow (no sender adapter; remove it first); message: started by a sender adapter again'),
    schedule: z.union([z.literal('once'), z.object({
      every: z.number().int().positive().optional().describe('Simple schedule: every n minutes (1-59) or hours (1-23)'),
      unit: z.enum(['minutes', 'hours']).optional(),
      cron: z.string().optional().describe('Advanced schedule instead: Quartz cron "second minute hour day-of-month month day-of-week [year]", e.g. "0 15 8 ? * MON-FRI" (weekdays 08:15)'),
      from: z.string().optional().describe('Not before, local time in timeZone: 2026-11-05T08:00:00'),
      until: z.string().optional().describe('Not after'),
      timeZone: z.string().optional().describe('IANA time zone id, e.g. Europe/Warsaw; default UTC'),
    })]).optional().describe('timer: "once" (run once after deploy, the default), a simple schedule {every, unit} or an advanced one {cron}; always externalized into parameters.prop'),
    parameter: z.string().optional().describe('timer: name of the schedule parameter (default: the existing one, else timer_schedule)'),
  }).describe('Make the start event a timer start (scheduled iFlow) or a message start'),
  z.object({ op: z.literal('remove_local_process'), process: z.string().describe('Id or name; refused while a Process Call calls it') }),
  z.object({ op: z.literal('remove_exception_subprocess'), process: z.string().optional() }).describe('Remove the exception subprocess with all steps in it (they must not have adapters)'),
  z.object({
    op: z.literal('add_router'),
    after: ref.describe('Step after which the router goes (one outgoing flow)'),
    name: z.string().optional(),
    routes: z.array(z.object({
      name: z.string(),
      condition: z.string().optional().describe('XPath (expressionType XML), e.g. //region = \'EU\', or Camel Simple (NonXML), e.g. ${header.region} = \'EU\'; exactly one route has none: the default route'),
      end: z.boolean().optional().describe('The route ends in its own End event instead of leading to the step that followed'),
    })).min(2),
    expressionType: z.enum(['XML', 'NonXML']).default('XML'),
  }).describe('Add a router; all routes lead to the step that followed unless end is set; the process is laid out again'),
  z.object({
    op: z.literal('add_multicast'),
    after: ref.describe('Step after which the multicast goes (one outgoing flow)'),
    name: z.string().optional(),
    kind: z.enum(['parallel', 'sequential']).default('parallel').describe('sequential runs the branches in the order given'),
    branches: z.array(z.string()).min(2).describe('Branch names'),
    join: z.boolean().default(true).describe('Branches meet in a Join before the step that followed (put a Gather after it to combine the messages); without, every branch but the first ends in its own End event'),
  }).describe('Add a parallel or sequential multicast; the process is laid out again'),
  z.object({
    op: z.literal('set_route'),
    route: z.string().describe('Route id or name'),
    name: z.string().optional(),
    condition: z.string().optional(),
    default: z.boolean().optional().describe('Make it the default route; the old default route takes its condition'),
  }),
  z.object({ op: z.literal('remove_gateway'), gateway: ref.describe('Router or multicast whose routes have no steps left (with its Join)') }),
  z.object({ op: z.literal('remove_adapter'), adapter: z.string().describe('Adapter (message flow) id or unique name; its Sender/Receiver box stays (remove_box removes it)') }),
  z.object({ op: z.literal('remove_box'), box: z.string().describe('Sender/Receiver box (participant) id or name, without adapters') }),
  z.object({
    op: z.literal('set'),
    element: z.string().describe('Step, adapter (message flow) id or unique name, or "integrationFlow" for the iFlow\'s own settings'),
    settings: kv.optional(),
    mapping: z.string().optional().describe('XSLT Mapping / Message Mapping: the file under src/main/resources, e.g. "mapping/orders.xsl" (a bare name means mapping/); sets mappinguri, mappingpath and mappingname as the designer does'),
    expression: z.string().optional().describe('Filter: the XPath of the nodes to keep, e.g. "/Orders/Order[region=\'EU\']" (stored as wrapContent; xpathType is only the value type: Nodelist, Node, Boolean, Integer, String)'),
    allowNewKeys: z.boolean().default(false).describe('Allow keys the element does not have yet (normally a typo)'),
  }),
  z.object({ op: z.literal('rename'), element: z.string(), name: z.string() }),
  z.object({ op: z.literal('headers'), step: ref, set: z.array(row).optional(), remove: z.array(z.string()).optional().describe('Header names to drop from the table') }),
  z.object({ op: z.literal('properties'), step: ref, set: z.array(row).optional(), remove: z.array(z.string()).optional() }),
]);

/** A file in the workspace (relative or absolute path) or the resource a step of a local iFlow uses */
function fileArg(ctx: ToolContext, args: { file?: string | undefined; iflow?: string | undefined; step?: string | undefined }, what: string): string {
  if (args.file) return isAbsolute(args.file) ? args.file : resolve(ctx.workspace.root, args.file);
  if (!args.iflow || !args.step) throw new Error(`give the ${what} as "file", or as "iflow" plus "step"`);
  const { located, doc } = localIflow(ctx, args.iflow);
  const id = findElement(doc, args.step).getAttribute('id');
  const r = resourceRefs(doc).find((x) => x.step === id);
  if (r && located.dir) return join(located.dir, 'src', 'main', 'resources', r.path);
  // a script from a script collection: the collection's folder next to the iFlow's, in the same package folder
  const c = scriptCollectionRefs(doc).find((x) => x.step === id);
  if (c && located.dir) {
    const file = join(dirname(located.dir), c.collection, 'src', 'main', 'resources', 'script', c.script);
    if (!existsSync(file)) throw new Error(`step ${args.step} uses ${c.script} from script collection ${c.collection}, which is not pulled into this package folder; pull it (script_collection_pull)`);
    return file;
  }
  throw new Error(`step ${args.step} of ${args.iflow} uses no ${what} file`);
}

const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}\n…(cut: ${s.length} characters, limit output.maxChars = ${max})` : s);

export function registerEditCheckTools(server: McpServer) {
  server.registerTool(
    'iflow_edit',
    {
      title: 'Edit an iFlow',
      description:
        'The only way to change a local iFlow (do not edit the .iflw XML directly). Apply semantic edits in one batch: insert a step from the catalog (with settings, headers, ' +
        'properties), remove a step (its neighbours are reconnected), add or remove an adapter (with its Sender/Receiver ' +
        'box; remove_box removes a box without adapters), add or remove an exception subprocess (insert steps into it after its Error Start), add a router or a ' +
        'parallel/sequential multicast (with Join) and put steps on its routes (insert_step "route"), change or remove ' +
        'routes and gateways, add or remove local integration processes and call them (Process Call / Looping Process ' +
        'Call with "process", "loop"), make the start a timer or a message start (set_start), lay out the iFlow (one ' +
        'pool per process, branches in rows), change settings of a ' +
        'step, adapter or the iFlow, ' +
        'rename, and add/change/remove Content Modifier headers and properties. All operations succeed or nothing is ' +
        'written; edits that would introduce structural errors are refused. New elements are formatted like SAP\'s ' +
        'designer writes them and the diagram is laid out. Returns what changed (as iflow_diff) and the new step ids. ' +
        'Script and mapping files are not created: write them yourself (missing ones are listed under "filesToCreate").',
      inputSchema: {
        iflow: iflowArg,
        operations: z.array(operation).min(1),
        dryRun: z.boolean().default(false).describe('Show the result without writing the file'),
        declareParameters: z.boolean().default(false).describe('Declare every {{name}} the iFlow uses but parameters.propdef lacks (type xsd:string, empty value), instead of a separate params_set'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ iflow, operations, dryRun, declareParameters }) => {
      try {
        const ctx = await context(server);
        const { located: found, doc } = localIflow(ctx, iflow);
        let located = found;
        const before = parseIflw(serializeIflw(doc));
        const known = new Set(validate(before, located).map((i) => `${i.code} ${i.msg}`));
        const effects: EditEffects = { params: [] };
        const log = applyEdits(doc, operations as EditOp[], catalogOf(ctx.config), effects);
        if (declareParameters) {
          const known = new Set([...(located.declaredParameters ?? []), ...effects.params.map((p) => p.name)]);
          for (const [, name] of serializeIflw(doc).matchAll(/\{\{([^{}]+)\}\}/g)) {
            if (!known.has(name!)) { known.add(name!); effects.params.push({ name: name!, value: '', type: 'xsd:string', description: '' }); }
          }
        }
        if (effects.params.length && !located.dir) throw new Error('parameters go to parameters.prop and parameters.propdef: edit the iFlow folder, not a loose .iflw');
        // what this call declares counts as declared in the checks below (tester report: a stale UNDECLARED_PARAMETER)
        if (effects.params.length) located = { ...located, declaredParameters: new Set([...(located.declaredParameters ?? []), ...effects.params.map((p) => p.name)]) };
        const issues = validate(doc, located).filter((i) => !known.has(`${i.code} ${i.msg}`));
        const filesToCreate = issues.filter((i) => i.code === 'MISSING_RESOURCE').map((i) => i.msg.replace(/^.* -> /, ''));
        const blocking = issues.filter((i) => i.severity === 'error' && i.code !== 'MISSING_RESOURCE' && !DEPLOY_CHECKS.has(i.code) && !WORK_IN_PROGRESS.has(i.code));
        // still open after this batch (not only new ones): what a deploy would refuse
        const beforeDeploy = validate(doc, located).filter((i) => DEPLOY_CHECKS.has(i.code)).map((i) => `${i.severity === 'error' ? '' : '(probably) '}${i.msg}`);
        if (blocking.length) {
          throw new Error(`not written: the edits would introduce errors:\n${blocking.map((i) => `  ${i.code} ${i.msg}`).join('\n')}`);
        }
        if (!dryRun) writeFileSync(located.iflwPath, serializeIflw(doc));
        // externalized values (timer schedules) go to parameters.prop/.propdef, like the designer's Externalize
        const paramChanges = !dryRun && effects.params.length ? setParams(located.dir!, effects.params.map((p) => ({ name: p.name, value: p.value, type: p.type, description: p.description }))) : [];
        const manifest = !dryRun && syncCollectionRequirements(located, doc);
        const collections = collectionIssues(located, doc).map((i) => `${i.code} ${i.msg}`);
        const changes = diffIflows(describe(before, { maxLen: 0 }), describe(doc, { maxLen: 0 }), { docA: before, docB: doc });
        return toolResult({
          file: relative(ctx.workspace.root, located.iflwPath),
          written: !dryRun,
          operations: log,
          changes,
          filesToCreate,
          ...(beforeDeploy.length ? { beforeDeploy } : {}),
          ...(manifest ? { manifest: 'META-INF/MANIFEST.MF: Require-Capability updated for the script collections used' } : {}),
          ...(paramChanges.length ? { parameters: paramChanges.map((c) => c.replace(/ = <row>.*$/, ' = (schedule table)')) } : {}),
          warnings: [...issues.filter((i) => i.severity === 'warning' && !DEPLOY_CHECKS.has(i.code)).map((i) => `${i.code} ${i.msg}`), ...collections,
            ...validate(doc, located).filter((i) => WORK_IN_PROGRESS.has(i.code)).map((i) => `${i.code} ${i.msg} (cpi_push refuses this until it is fixed)`)],
        });
      } catch (e) {
        return toolError(e);
      }
    },
  );

  server.registerTool(
    'xslt_run',
    {
      title: 'Run an XSLT',
      description:
        'Run an XSLT (1.0, 2.0 or 3.0) locally like a CPI XSLT Mapping step: headers and exchange properties are ' +
        'passed as xsl:param by name. Returns the output, xsl:message texts, or the error with its code and line. ' +
        'Runs SaxonJS: Java extension functions and schema-aware XSLT are not available (see the known limitations).',
      inputSchema: {
        file: z.string().optional().describe('XSLT file (relative to the workspace or absolute)'),
        iflow: iflowArg.optional(),
        step: z.string().optional().describe('XSLT Mapping step of "iflow" (id or name), instead of "file"'),
        input: z.string().optional().describe('Input XML as text'),
        inputFile: z.string().optional().describe('Input XML file (relative to the workspace or absolute), instead of "input"'),
        headers: kv.optional(),
        properties: kv.optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      try {
        const ctx = await context(server);
        const xsl = fileArg(ctx, args, 'XSLT');
        const input = args.inputFile ? readFileSync(isAbsolute(args.inputFile) ? args.inputFile : resolve(ctx.workspace.root, args.inputFile), 'utf8') : args.input;
        if (input === undefined) throw new Error('give the input XML as "input" or "inputFile"');
        const r = runXslt({ stylesheetText: readFileSync(xsl, 'utf8'), stylesheetPath: xsl, input, headers: args.headers ?? {}, properties: args.properties ?? {} });
        const data = r.ok
          ? { ok: true, ms: r.ms, messages: r.messages, output: clip(r.output, ctx.config.output.maxChars) }
          : { ok: false, ms: r.ms, messages: r.messages, error: r.error };
        return { ...toolResult({ xslt: relative(ctx.workspace.root, xsl), ...data }), ...(r.ok ? {} : { isError: true }) };
      } catch (e) {
        return toolError(e);
      }
    },
  );

  server.registerTool(
    'mapping_describe',
    {
      title: 'Read a message mapping',
      description:
        'Read a message mapping (.mmap) as text: source and target messages, Groovy function files, then one line per ' +
        'target field "target <- expression" (constants as values, standard functions by name, UDFs as File.function(), ' +
        '{ctx node} for contexts, "(same as <field>)" for shared results). Read-only.',
      inputSchema: {
        file: z.string().optional().describe('.mmap file (relative to the workspace or absolute)'),
        iflow: iflowArg.optional(),
        step: z.string().optional().describe('Message Mapping step of "iflow" (id or name), instead of "file"'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      try {
        const ctx = await context(server);
        const view = readMapping(readFileSync(fileArg(ctx, args, 'mapping'), 'utf8'));
        return { content: [{ type: 'text', text: mappingText(view) }] };
      } catch (e) {
        return toolError(e);
      }
    },
  );

  server.registerTool(
    'script_run',
    {
      title: 'Run a Groovy script on the tenant',
      description:
        'Run one Groovy script without deploying it, through the script runner iFlow configured as "scriptRunner" ' +
        'of a development tenant (on that tenant, or on another tenant set aside for it). Script step 2.x (Groovy 4) is used when the script imports ' +
        'com.sap.it.script.v2.api, else 1.x (Groovy 2.4); override with groovyVersion. Returns the resulting body, ' +
        'printed output, what the script set or removed in headers and properties, and the error with its line. ' +
        'Header/property names and values cannot contain ";" or "=". Only one file: shared script code must be inlined. ' +
        'Groovy 4 (script step 2.x) scripts import com.sap.it.script.v2.api and live under script/v2/; XmlParser and ' +
        'XmlSlurper are in groovy.xml.*.',
      inputSchema: {
        file: z.string().optional().describe('Groovy file: absolute, or relative to the workspace folder (where cpi_pull puts iFlows, e.g. "<package>/<iflow>/src/main/resources/script/x.groovy"), not to the project folder'),
        iflow: iflowArg.optional(),
        step: z.string().optional().describe('Script step of "iflow" (id or name), instead of "file"'),
        body: z.string().optional().describe('Message body the script receives'),
        bodyFile: z.string().optional().describe('File with the message body, instead of "body"'),
        headers: kv.optional(),
        properties: kv.optional(),
        function: z.string().optional().describe('Function to call instead of processData'),
        groovyVersion: z.union([z.literal(1), z.literal(2)]).optional(),
        tenant: z.string().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (args) => {
      try {
        const ctx = await context(server);
        const tenant = selectTenant(ctx.config, args.tenant);
        if (tenant.role !== 'development') throw new Error(`tenant "${tenant.name}" is ${tenant.role}: scripts run only on development tenants`);
        const runner = scriptRunnerOf(tenant);
        const file = fileArg(ctx, args, 'script');
        const script = readFileSync(file, 'utf8');
        const body = args.bodyFile ? readFileSync(isAbsolute(args.bodyFile) ? args.bodyFile : resolve(ctx.workspace.root, args.bodyFile)) : args.body;
        const r = await runScript(runner.client, runner.url, {
          script,
          ...(body !== undefined ? { body: typeof body === 'string' ? body : new Uint8Array(body) } : {}),
          ...(args.headers ? { headers: args.headers } : {}),
          ...(args.properties ? { properties: args.properties } : {}),
          ...(args.function ? { function: args.function } : {}),
          groovyVersion: args.groovyVersion ?? groovyVersionOf(script),
        });
        const data = { script: relative(ctx.workspace.root, file), tenant: tenant.name, ranOn: runner.where, ...r, body: clip(r.body, ctx.config.output.maxChars) };
        return { ...toolResult(data), ...(r.ok ? {} : { isError: true }) };
      } catch (e) {
        return toolError(e);
      }
    },
  );
}
