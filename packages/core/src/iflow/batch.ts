// A batch of semantic edits, applied in order to one iFlow DOM. Callers validate and write only if all succeed.
import type { Document, Element } from '@xmldom/xmldom';
import { findEntries, notInCatalog, pickVersion, type Catalog } from '../catalog.js';
import {
  adapterDirectionFor, addAdapter, addExceptionSubprocess, addMulticast, addRouter, editTable, findRoute, layoutAround, removeGateway, setRoute, type RouteInput,
  addLocalProcess, findLocalProcess, removeLocalProcess, setLoop, setStart, findElement, insertStepAfter, layoutStraight, removeAdapter, removeBox, removeExceptionSubprocess, removeStep, rename, setProperties, type TableRowInput,
} from './edit.js';
import { parseVariant, readProps, type Props } from './model.js';
import type { Schedule } from '../schedule.js';

export type EditOp =
  | {
    op: 'insert_step';
    /** id or unique name of the step to insert after */
    after?: string;
    /** or: a route of a router or branch of a multicast (id or name), to insert at its start */
    route?: string;
    /** catalog entry: key, component name ("Enricher") or label ("Content Modifier") */
    type: string;
    version?: string;
    name?: string;
    /** settings to change from the catalog defaults (existing keys only) */
    settings?: Props;
    /** XSLT or message mapping file under src/main/resources ("mapping/x.xsl"; a bare name means mapping/) */
    mapping?: string;
    /** Filter: the XPath expression (stored in the setting wrapContent) */
    expression?: string;
    /** Groovy/JavaScript step: Id of the script collection the script comes from (settings.script = its file name) */
    scriptCollection?: string;
    /** Process Call / Looping Process Call: the local integration process to call (id or name) */
    process?: string;
    /** Looping Process Call: repeat while the condition holds, at most max times */
    loop?: { condition: string; max?: number; expressionType?: 'NonXML' | 'XML' };
    headers?: TableRowInput[];
    properties?: TableRowInput[];
  }
  | { op: 'remove_step'; step: string }
  | {
    op: 'add_adapter';
    /** id or unique name of the step it connects to: message start/end event, Request Reply, Send, Content Enricher, Poll Enrich */
    step: string;
    /** catalog adapter: key, component name ("sap:SFTP") or label ("SFTP"); the direction follows from the step */
    type: string;
    version?: string;
    /** connection label in the diagram; default: the adapter type */
    name?: string;
    /** Sender/Receiver box (id or name); default: a free box of that direction, else a new one */
    participant?: string;
    /** settings to change from the catalog defaults (existing keys only) */
    settings?: Props;
  }
  | { op: 'remove_adapter'; adapter: string }
  /** a Sender/Receiver box without adapters */
  | { op: 'remove_box'; box: string }
  | {
    op: 'add_exception_subprocess';
    /** process id or name; default: the main integration process */
    process?: string;
    name?: string;
    /** error: Error Start -> Error End (the message fails, the sender gets the error); message: Error Start -> End (the subprocess replies) */
    end?: 'error' | 'message';
  }
  | { op: 'remove_exception_subprocess'; process?: string }
  | { op: 'add_local_process'; name?: string }
  | { op: 'set_start'; process?: string; kind: 'message' | 'timer'; schedule?: Schedule; parameter?: string }
  | { op: 'remove_local_process'; process: string }
  | {
    op: 'add_router';
    after: string;
    name?: string;
    routes: RouteInput[];
    /** XML: conditions are XPath; NonXML: Camel Simple (${header.x} = 'a') */
    expressionType?: 'XML' | 'NonXML';
  }
  | { op: 'add_multicast'; after: string; name?: string; kind?: 'parallel' | 'sequential'; branches: string[]; join?: boolean }
  | { op: 'set_route'; route: string; name?: string; condition?: string; default?: boolean }
  | { op: 'remove_gateway'; gateway: string }
  | { op: 'layout' }
  | { op: 'set'; element: string; settings?: Props; mapping?: string; expression?: string; allowNewKeys?: boolean }
  | { op: 'rename'; element: string; name: string }
  | { op: 'headers' | 'properties'; step: string; set?: TableRowInput[]; remove?: string[] };

const TABLE_KEYS = new Set(['headerTable', 'propertyTable']);

/** Default settings of a catalog entry, in the version this iFlow already uses (else the latest) */
function catalogProps(catalog: Catalog, cname: string, doc: Document): Props {
  const key = Object.keys(catalog.entries).find((k) => parseVariant(k).cname === cname && catalog.entries[k]!.kind !== 'adapter');
  if (!key) throw new Error(`the catalog has no ${cname}`);
  const entry = catalog.entries[key]!;
  return { ...entry.versions[pickVersion(entry, key, doc).version]!.properties };
}
const SCRIPT_STEPS = new Set(['GroovyScript', 'JavaScript']);
/** mapping steps and the scheme of their mappinguri */
const MAPPING_STEPS: Record<string, string> = { XSLTMapping: 'mapping/xslt', MessageMapping: 'mmap' };

/**
 * The three settings that point a mapping step to its file, as the designer writes them: mappinguri with the file,
 * mappingpath without extension, mappingname. Cloud Integration needs all three (without them every message fails).
 */
export function mappingSettings(cname: string, file: string): Props {
  const scheme = MAPPING_STEPS[cname];
  if (!scheme) throw new Error(`"mapping" applies to XSLT Mapping and Message Mapping steps only`);
  const rel = file.replace(/^\/+/, '').replace(/^src\/main\/resources\//, '');
  const path = rel.includes('/') ? rel : `mapping/${rel}`;
  const ext = cname === 'XSLTMapping' ? /\.xslt?$/ : /\.mmap$/;
  if (!ext.test(path)) throw new Error(`mapping "${file}" must end in ${cname === 'XSLTMapping' ? '.xsl or .xslt' : '.mmap'}`);
  const bare = path.replace(/\.[^./]+$/, '');
  return { mappinguri: `dir://${scheme}/src/main/resources/${path}`, mappingname: bare.split('/').pop()!, mappingpath: `src/main/resources/${bare}` };
}

/** Filter's value types (setting xpathType); the XPath itself is the setting wrapContent */
export const FILTER_VALUE_TYPES = new Set(['Boolean', 'Integer', 'Node', 'Nodelist', 'String']);

/** The settings for a Filter's expression; refuses an XPath given as the value type, the easy mistake */
export function expressionSettings(cname: string, expression: string | undefined, p: Props): Props {
  if (cname !== 'Filter') {
    if (expression !== undefined) throw new Error('"expression" applies to Filter steps only');
    return {};
  }
  if (p.xpathType !== undefined && !FILTER_VALUE_TYPES.has(p.xpathType)) {
    throw new Error(`Filter xpathType is the value type (${[...FILTER_VALUE_TYPES].join(', ')}), not "${p.xpathType}"; pass the XPath as "expression"`);
  }
  return expression === undefined ? {} : { wrapContent: expression };
}

/** True when a mapping step reads its mapping from a file in the iFlow (not from a header or another source) */
const needsMappingFile = (cname: string, p: Props) =>
  (cname === 'XSLTMapping' && p.mappingSource === 'mappingSrcIflow') || (cname === 'MessageMapping' && p.mappingReference === 'static');

/** Applies the operations; returns one line per operation describing what happened */
/** What an edit needs written outside the .iflw: externalized parameters (name, value, type) for parameters.prop/.propdef */
export interface EditEffects { params: Array<{ name: string; value: string; type: string; description: string }> }

export function applyEdits(doc: Document, ops: EditOp[], catalog: Catalog, effects: EditEffects = { params: [] }): string[] {
  const log: string[] = [];
  ops.forEach((op, i) => {
    const where = `operation ${i + 1} (${op.op})`;
    try {
      switch (op.op) {
        case 'insert_step': {
          const matches = findEntries(catalog, op.type);
          if (matches.length !== 1) {
            throw new Error(matches.length ? `"${op.type}" is ambiguous: ${matches.map(([k]) => k).join(', ')}` : notInCatalog(catalog, op.type));
          }
          const [key, entry] = matches[0]!;
          if (parseVariant(key).cname === 'ErrorEventSubProcessTemplate') throw new Error('an exception subprocess is added with the operation add_exception_subprocess');
          if (!['callActivity', 'serviceTask'].includes(entry.bpmn)) {
            const instead: Record<string, string> = {
              exclusiveGateway: 'add a router with the operation add_router (routes with conditions; then insert_step "route" for steps on a route)',
              parallelGateway: 'add a multicast with the operation add_multicast (branches, optional Join)',
              startEvent: 'a start event is set with the operation set_start (message or timer)',
              endEvent: 'end events come with add_router routes ("end": true) and with add_exception_subprocess',
            };
            throw new Error(`${entry.label} (${entry.bpmn}) is not inserted as a step: ${instead[entry.bpmn] ?? 'it cannot be added yet'}`);
          }
          const { version, reason } = pickVersion(entry, key, doc, op.version);
          const properties: Props = { ...entry.versions[version]!.properties };
          if (!op.after === !op.route) throw new Error('give either "after" (a step) or "route" (a route of a router or branch of a multicast)');
          const onRoute = op.route ? findRoute(doc, op.route) : undefined;
          const after = onRoute ? onRoute.getAttribute('sourceRef')! : findElement(doc, op.after!).getAttribute('id')!;
          for (const k of Object.keys(op.settings ?? {})) {
            if (TABLE_KEYS.has(k)) throw new Error(`use "headers"/"properties" instead of the raw ${k} setting`);
            if (!(k in properties)) throw new Error(`${entry.label} ${version} has no setting "${k}"; settings: ${Object.keys(properties).sort().join(', ')}`);
          }
          Object.assign(properties, op.settings);
          const cname = parseVariant(key).cname ?? '';
          if (op.scriptCollection) {
            if (!SCRIPT_STEPS.has(cname)) throw new Error('"scriptCollection" applies to Groovy Script and JavaScript steps only');
            const v2 = cname === 'GroovyScript' && version.startsWith('2.');
            const name = properties.script?.replace(/^v2\//, '') ?? '';
            if (!name || name.includes('/') || (!v2 && properties.script!.startsWith('v2/'))) {
              throw new Error(`a script from collection ${op.scriptCollection} needs settings.script: its file name in the collection, e.g. "Utils.groovy"`);
            }
            // measured (tester report): a Groovy Script 2.x step reads a collection's script from its script/v2/ folder
            // too ("Script file not found: v2/<name>"); the designer writes "v2/<name>" for it
            properties.script = v2 ? `v2/${name}` : name;
            properties.scriptBundleId = op.scriptCollection;
          }
          if (cname === 'NonLoopingProcess' || cname === 'LoopingProcess') {
            if (!op.process) throw new Error(`${entry.label} needs "process": the local integration process to call (add one with add_local_process)`);
            const target = findLocalProcess(doc, op.process);
            let own: Element | null = findElement(doc, after);
            while (own && own.localName !== 'process') own = own.parentNode as Element | null;
            if (own === target) throw new Error(`a step in ${target.getAttribute('id')} cannot call its own process`);
            properties.processId = target.getAttribute('id')!;
            if (cname === 'LoopingProcess') {
              if (!op.loop?.condition) throw new Error(`${entry.label} needs "loop": { condition (repeat while true), max (default 100) }`);
              properties.expressionType = op.loop.expressionType === 'XML' ? 'XML' : 'Non XML';
            }
          } else if (op.process || op.loop) throw new Error('"process" and "loop" apply to Process Call and Looping Process Call steps only');
          if (cname === 'GroovyScript' && version.startsWith('2.') && properties.script && !properties.script.startsWith('v2/')) {
            throw new Error(`a Groovy Script ${version} step takes its script from script/v2/: use settings.script "v2/${properties.script}" (and put the file there)`);
          }
          if (SCRIPT_STEPS.has(cname) && !properties.script) {
            throw new Error(`${entry.label} needs settings.script: the file name under script/ (${version.startsWith('2.') ? 'v2/<name>.groovy for script step 2.x' : '<name>.groovy'})`);
          }
          Object.assign(properties, expressionSettings(cname, op.expression, properties));
          if (cname === 'Filter' && !properties.wrapContent?.trim()) {
            throw new Error(`${entry.label} needs "expression": the XPath of the nodes to keep, for example "/Orders/Order[region='EU']"`);
          }
          if (op.mapping) Object.assign(properties, mappingSettings(cname, op.mapping));
          else if (needsMappingFile(cname, properties) && !properties.mappinguri) {
            throw new Error(`${entry.label} needs "mapping": the ${cname === 'XSLTMapping' ? '.xsl' : '.mmap'} file under src/main/resources, for example "mapping/<name>${cname === 'XSLTMapping' ? '.xsl' : '.mmap'}"`);
          }
          const { stepId } = insertStepAfter(doc, after, {
            name: op.name ?? entry.label, properties, bpmn: entry.bpmn, ...(entry.versions[version]!.size ? { size: entry.versions[version]!.size! } : {}),
            ...(onRoute ? { flowId: onRoute.getAttribute('id')! } : {}),
          });
          const el = findElement(doc, stepId);
          if (op.loop && cname === 'LoopingProcess') setProperties(el, { loopId: setLoop(el, { condition: op.loop.condition, ...(op.loop.max ? { max: op.loop.max } : {}) }) });
          if (op.headers?.length) editTable(el, 'headerTable', { set: op.headers });
          if (op.properties?.length) editTable(el, 'propertyTable', { set: op.properties });
          log.push(`inserted ${stepId} "${op.name ?? entry.label}" (${entry.label} ${version}, ${reason}) ${onRoute ? `at the start of route ${onRoute.getAttribute('id')}` : `after ${after}`}`);
          // a step on a route goes into that route's row: lay the process out again where possible
          if (onRoute) { try { log.push(layoutAround(doc, stepId)); } catch (e) { log.push(`not laid out (${(e as Error).message}); the new step sits next to ${after}`); } }
          break;
        }
        case 'remove_step': {
          const id = findElement(doc, op.step).getAttribute('id')!;
          removeStep(doc, id);
          log.push(`removed ${id}`);
          break;
        }
        case 'add_adapter': {
          const step = findElement(doc, op.step);
          const stepId = step.getAttribute('id')!;
          const direction = adapterDirectionFor(step);
          const all = findEntries(catalog, op.type).filter(([, e]) => e.kind === 'adapter');
          const matches = all.filter(([k]) => parseVariant(k).direction === direction);
          if (matches.length !== 1) {
            throw new Error(matches.length > 1
              ? `"${op.type}" is ambiguous for a ${direction.toLowerCase()} adapter: ${matches.map(([k]) => k).join(', ')}; pass one of these keys`
              : all.length
                ? `the catalog has "${op.type}" only as ${all.map(([k]) => parseVariant(k).direction).join('/')} adapter, but ${stepId} needs a ${direction.toLowerCase()} adapter`
                : `"${op.type}" is not an adapter in the catalog (templates_list kind=adapter shows them)`);
          }
          const [key, entry] = matches[0]!;
          const { version, reason } = pickVersion(entry, key, doc, op.version);
          const properties: Props = { ...entry.versions[version]!.properties };
          for (const k of Object.keys(op.settings ?? {})) {
            if (!(k in properties)) throw new Error(`${entry.label} ${direction} ${version} has no setting "${k}"; settings: ${Object.keys(properties).sort().join(', ')}`);
          }
          Object.assign(properties, op.settings);
          const r = addAdapter(doc, stepId, { name: op.name ?? entry.label, properties, direction, ...(op.participant ? { participant: op.participant } : {}) });
          log.push(`added ${direction.toLowerCase()} adapter ${r.flowId} "${op.name ?? entry.label}" (${entry.label} ${version}, ${reason}) ` +
            `${direction === 'Sender' ? `from ${r.participantName} to ${stepId}` : `from ${stepId} to ${r.participantName}`}` +
            `${r.createdParticipant ? ` (new box ${r.participantId})` : ''}`);
          break;
        }
        case 'remove_adapter': {
          const el = findElement(doc, op.adapter);
          const id = el.getAttribute('id')!;
          const box = removeAdapter(doc, id);
          log.push(`removed adapter ${id} "${el.getAttribute('name') ?? ''}"` +
            (box ? `; the box ${box.id} "${box.name}" stays, as in the designer (remove it with remove_box when it is not needed)` : ''));
          break;
        }
        case 'remove_box': {
          const r = removeBox(doc, op.box);
          log.push(`removed ${r.type === 'EndpointSender' ? 'Sender' : 'Receiver'} box ${r.id} "${r.name}"`);
          break;
        }
        case 'add_exception_subprocess': {
          const r = addExceptionSubprocess(doc, { ...(op.process ? { process: op.process } : {}), ...(op.name ? { name: op.name } : {}), end: op.end ?? 'error' });
          log.push(`added exception subprocess ${r.subId} to ${r.processId}: ${r.startId} "Error Start 1" -> ${r.endId} "${op.end === 'message' ? 'End 1' : 'Error End 1'}"; ` +
            `insert steps after ${r.startId}`);
          break;
        }
        case 'remove_exception_subprocess': {
          log.push(`removed exception subprocess ${removeExceptionSubprocess(doc, op.process)} with its content`);
          break;
        }
        case 'set_start': {
          const r = setStart(doc, { ...(op.process ? { process: op.process } : {}), kind: op.kind, ...(op.schedule ? { schedule: op.schedule } : {}), ...(op.parameter ? { parameter: op.parameter } : {}) });
          if (r.parameter) effects.params.push({ name: r.parameter.name, value: r.parameter.table, type: 'custom:schedule', description: 'Schedule of the timer start' });
          log.push(r.message);
          break;
        }
        case 'add_local_process': {
          const r = addLocalProcess(doc, { ...(op.name ? { name: op.name } : {}), processProps: catalogProps(catalog, 'LocalIntegrationProcess', doc) });
          log.push(`added local integration process ${r.processId} "${r.name}": ${r.startId} -> ${r.endId}; insert steps after ${r.startId}, call it with insert_step Process Call "process"`);
          break;
        }
        case 'remove_local_process': {
          log.push(removeLocalProcess(doc, op.process));
          break;
        }
        case 'add_router': {
          const after = findElement(doc, op.after).getAttribute('id')!;
          const r = addRouter(doc, after, {
            name: op.name ?? 'Router 1', routes: op.routes,
            gatewayProps: catalogProps(catalog, 'ExclusiveGateway', doc),
            routeProps: { ...catalogProps(catalog, 'GatewayRoute', doc), expressionType: op.expressionType ?? 'XML' },
            endProps: catalogProps(catalog, 'MessageEndEvent', doc),
          });
          log.push(`added router ${r.gatewayId} after ${after} with routes ${r.routeIds.join(', ')} (default ${r.routeIds[0]})${r.endIds.length ? `, End events ${r.endIds.join(', ')}` : ''}; ` +
            'insert steps on a route with insert_step "route"');
          log.push(layoutAround(doc, r.gatewayId));
          break;
        }
        case 'add_multicast': {
          const after = findElement(doc, op.after).getAttribute('id')!;
          const sequential = op.kind === 'sequential';
          const r = addMulticast(doc, after, {
            name: op.name ?? (sequential ? 'Sequential Multicast 1' : 'Parallel Multicast 1'), branches: op.branches, join: op.join ?? true, sequential,
            gatewayProps: catalogProps(catalog, sequential ? 'SequentialMulticast' : 'Multicast', doc),
            joinProps: catalogProps(catalog, 'Join', doc),
            endProps: catalogProps(catalog, 'MessageEndEvent', doc),
          });
          log.push(`added ${sequential ? 'sequential' : 'parallel'} multicast ${r.gatewayId} after ${after} with branches ${r.branchIds.join(', ')}` +
            `${r.joinId ? `, joined in ${r.joinId}` : ''}${r.endIds.length ? `, End events ${r.endIds.join(', ')}` : ''}; insert steps on a branch with insert_step "route"`);
          log.push(layoutAround(doc, r.gatewayId));
          break;
        }
        case 'set_route': {
          log.push(setRoute(doc, op.route, { ...(op.name !== undefined ? { name: op.name } : {}), ...(op.condition !== undefined ? { condition: op.condition } : {}), ...(op.default ? { makeDefault: true } : {}) }));
          break;
        }
        case 'remove_gateway': {
          // the process it is in, to lay out again once it is gone
          let proc: Element | null = findElement(doc, op.gateway);
          while (proc && proc.localName !== 'process') proc = proc.parentNode as Element | null;
          log.push(removeGateway(doc, op.gateway));
          if (proc) log.push(layoutAround(doc, proc.getAttribute('id')!));
          break;
        }
        case 'layout': {
          log.push(layoutStraight(doc));
          break;
        }
        case 'set': {
          const el = findElement(doc, op.element);
          const settings = { ...op.settings };
          if (!op.mapping && op.expression === undefined && !Object.keys(settings).length) throw new Error('nothing to set: pass settings, mapping or expression');
          const cname = parseVariant(readProps(el).cmdVariantUri).cname ?? '';
          Object.assign(settings, expressionSettings(cname, op.expression, { ...readProps(el), ...settings }));
          for (const k of Object.keys(settings)) if (TABLE_KEYS.has(k)) throw new Error(`use the "headers"/"properties" operation instead of the raw ${k} setting`);
          setProperties(el, settings, { allowNewKeys: op.allowNewKeys ?? false });
          // steps inserted before the mapping keys were in the catalog lack them, so they may be added here
          if (op.mapping) setProperties(el, mappingSettings(cname, op.mapping), { allowNewKeys: true });
          log.push(`set ${[...Object.keys(settings), ...(op.mapping ? [`mapping ${op.mapping}`] : [])].join(', ')} on ${el.getAttribute('id') ?? 'integrationFlow'}`);
          break;
        }
        case 'rename': {
          const el = findElement(doc, op.element);
          const old = el.getAttribute('name');
          rename(el, op.name);
          log.push(`renamed ${el.getAttribute('id')} "${old}" -> "${op.name}"`);
          break;
        }
        case 'headers':
        case 'properties': {
          const el = findElement(doc, op.step);
          editTable(el, op.op === 'headers' ? 'headerTable' : 'propertyTable', { set: op.set ?? [], remove: op.remove ?? [] });
          log.push(`${op.op} of ${el.getAttribute('id')}: ${[...(op.set ?? []).map((r) => `set ${r.name}`), ...(op.remove ?? []).map((n) => `removed ${n}`)].join(', ')}`);
          break;
        }
        default:
          throw new Error(`unknown operation ${(op as { op: string }).op}`);
      }
    } catch (e) {
      throw new Error(`${where}: ${(e as Error).message}`);
    }
  });
  return log;
}
