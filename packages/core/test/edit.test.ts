import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  applyEdits, byTag, children, CpiClient, describe, mappingSettings, NS, cronFields, scheduleConfigValue, scheduleTable, scriptCollectionRefs, zoneLabel, textconv, withCollectionRequirements, manifestLongLines, formatManifest, WORK_IN_PROGRESS, diffIflows, findElement, groovyVersionOf, insertStepAfter, loadCatalog, locateIflow,
  mappingText, parseIflw, readMapping, readProps, removeStep, runScript, runXslt, serializeIflw, validate,
} from '../dist/index.js';

const FIXTURES = join(import.meta.dirname, 'fixtures');
const located = locateIflow('sample-before', FIXTURES);
const XML = readFileSync(located.iflwPath, 'utf8');
const fresh = () => parseIflw(XML);
const catalog = loadCatalog();

/** Pairs of shapes that overlap, except a pool or subprocess with what it contains */
function overlapping(doc: ReturnType<typeof parseIflw>): string[] {
  const shapes = byTag(doc, 'BPMNShape', NS.bpmndi).map((s) => {
    const b = children(s, 'Bounds', NS.dc)[0]!;
    const [x, y, w, h] = ['x', 'y', 'width', 'height'].map((k) => Number(b.getAttribute(k)));
    return { id: s.getAttribute('bpmnElement')!, x: x!, y: y!, w: w!, h: h! };
  });
  const contains = (a: typeof shapes[0], b: typeof shapes[0]) => a.x <= b.x && a.y <= b.y && b.x + b.w <= a.x + a.w && b.y + b.h <= a.y + a.h;
  const out: string[] = [];
  shapes.forEach((a, i) => shapes.slice(i + 1).forEach((b) => {
    if (a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h && !contains(a, b) && !contains(b, a)) out.push(`${a.id}/${b.id}`);
  }));
  return out;
}

test('insert then remove restores a straight sequence byte for byte', () => {
  const plain = serializeIflw(fresh());
  for (const after of ['StartEvent_2', 'ServiceTask_5', 'CallActivity_20', 'CallActivity_10', 'CallActivity_13', 'CallActivity_14']) {
    const doc = fresh();
    const { stepId } = insertStepAfter(doc, after, { name: 'tmp', properties: { a: '1' } });
    assert.equal(validate(doc).length, 0, `valid after inserting after ${after}`);
    removeStep(doc, stepId);
    assert.equal(serializeIflw(doc), plain, `round trip after ${after}`);
  }
});

test('a batch: insert from the catalog with headers, set, rename, header table edits', () => {
  const doc = fresh();
  const log = applyEdits(doc, [
    { op: 'insert_step', after: 'CallActivity_10', type: 'Content Modifier', name: 'Set trace', headers: [{ name: 'X-Trace', value: 'yes' }, { name: 'X-Ip', value: '${property.ip}', type: 'expression' }] },
    { op: 'set', element: 'MessageFlow_8', settings: { httpRequestTimeout: '30000' } },
    { op: 'rename', element: 'Router 1', name: 'Is Claude IP?' },
    { op: 'headers', step: 'CallActivity_13', set: [{ name: 'Content-Type', value: 'application/json' }] },
  ], catalog);
  assert.match(log[0]!, /^inserted CallActivity_21 "Set trace" \(Content Modifier 1\.6\.6, already used in this iFlow\) after CallActivity_10$/);
  assert.equal(readProps(findElement(doc, 'MessageFlow_8')).httpRequestTimeout, '30000');
  assert.equal(findElement(doc, 'ExclusiveGateway_16').getAttribute('name'), 'Is Claude IP?');
  const changes = diffIflows(describe(fresh(), { maxLen: 0 }), describe(doc, { maxLen: 0 }));
  assert.ok(changes.includes('    + headerTable X-Ip: Action="Create" Type="expression" Value="${property.ip}"'));
  assert.ok(changes.includes('    ~ headerTable Content-Type: Value "application/xml" -> "application/json"'));
  assert.deepEqual(validate(doc), []);
  // what the designer would read back: the new step keeps the catalog defaults and SAP's formatting
  const xml = serializeIflw(doc);
  assert.match(xml, /<bpmn2:callActivity id="CallActivity_21" name="Set trace">\n {12}<bpmn2:extensionElements>\n {16}<ifl:property>/);
  assert.match(xml, /<value>ctype::FlowstepVariant\/cname::Enricher\/version::1\.6\.6<\/value>/);
});

test('refusals: unknown keys, ambiguous or unknown types, script steps without file, steps with adapters', () => {
  assert.throws(() => applyEdits(fresh(), [{ op: 'set', element: 'MessageFlow_8', settings: { httpMetod: 'GET' } }], catalog), /operation 1 \(set\): MessageFlow_8: unknown setting\(s\) httpMetod/);
  assert.throws(() => applyEdits(fresh(), [{ op: 'insert_step', after: 'CallActivity_10', type: 'End' }], catalog), /ambiguous/);
  assert.throws(() => applyEdits(fresh(), [{ op: 'insert_step', after: 'CallActivity_10', type: 'Teleporter' }], catalog), /not in the catalog/);
  assert.throws(() => applyEdits(fresh(), [{ op: 'insert_step', after: 'CallActivity_10', type: 'Router' }], catalog), /is not inserted as a step: add a router with the operation add_router/);
  assert.throws(() => applyEdits(fresh(), [{ op: 'insert_step', after: 'CallActivity_10', type: 'Groovy Script' }], catalog), /needs settings\.script/);
  assert.throws(() => applyEdits(fresh(), [{ op: 'insert_step', after: 'CallActivity_10', type: 'Content Modifier', settings: { bodyTyp: 'x' } }], catalog), /has no setting "bodyTyp"/);
  assert.throws(() => applyEdits(fresh(), [{ op: 'remove_step', step: 'ServiceTask_5' }], catalog), /has an adapter connected/);
  assert.throws(() => applyEdits(fresh(), [{ op: 'remove_step', step: 'ExclusiveGateway_16' }], catalog), /remove_step removes steps only: a router is removed with remove_gateway/);
  assert.throws(() => applyEdits(fresh(), [{ op: 'headers', step: 'CallActivity_13', remove: ['Nope'] }], catalog), /has no row "Nope"/);
});

test('script step 2.x from the catalog; the version follows the iFlow unless asked', () => {
  const doc = fresh();
  applyEdits(doc, [
    { op: 'insert_step', after: 'CallActivity_10', type: 'Groovy Script', settings: { script: 'other.groovy' } },
    { op: 'insert_step', after: 'CallActivity_10', type: 'Groovy Script', version: '2.0.0', settings: { script: 'v2/new.groovy' } },
  ], catalog);
  const versions = ['CallActivity_21', 'CallActivity_22'].map((id) => readProps(findElement(doc, id)).cmdVariantUri);
  assert.deepEqual(versions, ['ctype::FlowstepVariant/cname::GroovyScript/version::1.1.2', 'ctype::FlowstepVariant/cname::GroovyScript/version::2.0.0']);
  assert.deepEqual(validate(doc, located).filter((i) => i.code === 'MISSING_RESOURCE').map((i) => i.msg.replace(/^.* -> /, '')).sort(),
    ['src/main/resources/script/other.groovy', 'src/main/resources/script/v2/new.groovy']);
});

test('xslt: output with parameters, compile error with exact line, runtime error', () => {
  const xsl = `<?xml version="1.0"?>
<xsl:stylesheet version="3.0" xmlns:xsl="http://www.w3.org/1999/XSL/Transform">
  <xsl:param name="SAP_Sender"/>
  <xsl:template match="/order"><xsl:message>n=<xsl:value-of select="count(item)"/></xsl:message><Order from="{$SAP_Sender}"><xsl:value-of select="upper-case(item[1])"/></Order></xsl:template>
</xsl:stylesheet>`;
  const ok = runXslt({ stylesheetText: xsl, input: '<order><item>a</item><item>b</item></order>', headers: { SAP_Sender: 'ERP' } });
  assert.ok(ok.ok);
  assert.match(ok.ok ? ok.output : '', /<Order from="ERP">A<\/Order>/);
  assert.deepEqual(ok.messages, ['n=2']);
  const bad = runXslt({ stylesheetText: xsl.replace('count(item)', 'count(item'), input: '<order/>' });
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.ok ? null : [bad.error.code, bad.error.line], ['XPST0003', 4]);
  const rt = runXslt({ stylesheetText: xsl.replace('upper-case(item[1])', "xs:integer('x')").replace('version="3.0"', 'version="3.0" xmlns:xs="http://www.w3.org/2001/XMLSchema"'), input: '<order/>' });
  assert.equal(rt.ok ? null : rt.error.code, 'FORG0001');
});

test('mapping view of a message mapping', () => {
  const m = readMapping(`<xiObj xmlns="urn:sap-com:xi"><generic><lnks>
    <lnkRole kpos="1" role="SOURCE_IFR_MESS"><lnk><key typeID="xsd"><elem>In.xsd</elem><elem>src/main/resources/xsd</elem><elem>order</elem></key></lnk></lnkRole>
    <lnkRole kpos="1" role="TARGET_IFR_MESS"><lnk><key typeID="xsd"><elem>Out.xsd</elem><elem>src/main/resources/xsd</elem><elem>root</elem></key></lnk></lnkRole>
  </lnks></generic><content><project><transformation>
    <brick path="/root/Type" type="Dst"><arg><brick fname="const" fns="dflt" type="Func"><bindings><param name="value"><value>305</value></param></bindings></brick></arg></brick>
    <brick path="/root/Name" type="Dst"><arg><brick fname="concat" fns="dflt" object_uid="r1" type="Func"><arg><brick context="/order" path="/order/first" type="Src"/></arg><arg pin="1"><brick path="/order/last" type="Src"/></arg><bindings><param name="delimeter"><value> </value></param></bindings></brick></arg></brick>
    <brick path="/root/Copy" type="Dst"><arg><brick object_uid="r1"/></arg></brick>
  </transformation></project></content></xiObj>`);
  assert.equal(mappingText(m), [
    'source 1: order (src/main/resources/xsd/In.xsd)', 'target 1: root (src/main/resources/xsd/Out.xsd)', '',
    '/root/Type <- "305"', '/root/Name <- concat(/order/first {ctx order}, /order/last, delimeter=" ")', '/root/Copy <- (same as /root/Name)',
  ].join('\n'));
});

test('script runner client: request format and result', async () => {
  const sent: Array<{ url: string; headers: Record<string, string>; body: Record<string, string> }> = [];
  const key = { clientid: 'i', clientsecret: 's', url: 'https://rt.example.com', tokenurl: 'https://auth.example.com/token' };
  const fake = (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input) === key.tokenurl) return new Response(JSON.stringify({ access_token: 't' }));
    sent.push({ url: String(input), headers: init!.headers as Record<string, string>, body: JSON.parse(String(init!.body)) });
    const b = (s: string) => Buffer.from(s).toString('base64');
    return new Response(JSON.stringify({ payload: b('{"x":1}'), console: b('hi\n'), headers: '', properties: '', delta: { headers: { set: { A: '1' }, removed: [] }, properties: { set: {}, removed: [] } } }),
      { headers: { SAP_MessageProcessingLogID: 'M1' } });
  }) as typeof fetch;
  const script = 'import com.sap.it.script.v2.api.Message\nMessage processData(Message m) { m }';
  assert.equal(groovyVersionOf(script), 2);
  const r = await runScript(new CpiClient(key, fake), 'https://rt.example.com/http/v2/test/script', { script, body: 'in', headers: { H: '1' }, function: 'other' });
  assert.equal(sent[0]!.url, 'https://rt.example.com/http/v2/test/script');
  assert.equal(sent[0]!.headers['groovy-version'], '2');
  assert.equal(Buffer.from(sent[0]!.body.inputParams!, 'base64').toString(), 'runnerFunction=other');
  assert.deepEqual([r.ok, r.body, r.console, r.messageLogId, r.delta?.headers.set], [true, '{"x":1}', 'hi\n', 'M1', { A: '1' }]);
  await assert.rejects(runScript(new CpiClient(key, fake), 'https://rt.example.com/http/x', { script, headers: { 'A=B': '1' } }), /cannot pass ";" or "="/);
});

const EMPTY = readFileSync(locateIflow('empty', FIXTURES).iflwPath, 'utf8');

test('adapters on a new iFlow: sender to Start, receiver from Request Reply, a second receiver gets its own box', () => {
  const doc = parseIflw(EMPTY);
  const log = applyEdits(doc, [
    { op: 'add_adapter', step: 'Start', type: 'HTTPS', settings: { urlPath: '/orders' } },
    { op: 'insert_step', after: 'StartEvent_2', type: 'Request Reply', name: 'Call backend' },
    { op: 'add_adapter', step: 'Call backend', type: 'HTTP', settings: { httpAddressWithoutQuery: 'https://example.com/api' } },
    { op: 'insert_step', after: 'Call backend', type: 'Send', name: 'Archive' },
    { op: 'add_adapter', step: 'Archive', type: 'SFTP' },
  ], catalog);
  assert.match(log[0]!, /^added sender adapter MessageFlow_1 "HTTPS" \(HTTPS 1\.5\.3, latest in catalog\) from Sender to StartEvent_2$/);
  assert.match(log[2]!, /^added receiver adapter MessageFlow_2 "HTTP" .* from ServiceTask_1 to Receiver$/);
  assert.match(log[4]!, /^added receiver adapter MessageFlow_3 "SFTP" .* from ServiceTask_2 to Receiver1 \(new box Participant_3\)$/);
  assert.deepEqual(validate(doc), []);
  const m = describe(doc, { maxLen: 0 });
  assert.deepEqual(m.adapters.map((a) => `${a.from}->${a.to} ${a.adapter} ${a.direction}`),
    ['Participant_1->StartEvent_2 HTTPS Sender', 'ServiceTask_1->Participant_2 HTTP Receiver', 'ServiceTask_2->Participant_3 SFTP Receiver']);
  const https = readProps(findElement(doc, 'MessageFlow_1'));
  assert.equal(https.urlPath, '/orders');
  assert.equal(https.system, 'Sender');
  assert.equal(readProps(findElement(doc, 'MessageFlow_3')).system, 'Receiver1');
  const box = findElement(doc, 'Participant_3');
  assert.equal(box.getAttribute('ifl:type'), 'EndpointRecevier');
  assert.equal(box.getAttribute('name'), 'Receiver1');
  // layout: the steps went into the room between Start and End (nothing moved); each receiver box sits below the
  // pool under its step (the free Receiver of the new iFlow was moved there), so its line runs straight down
  const at = (d: typeof doc, id: string) => {
    const m = serializeIflw(d).match(new RegExp(`bpmnElement="${id}"[^>]*>\\s*<dc:Bounds height="([\\d.]+)" width="([\\d.]+)" x="([\\d.-]+)" y="([\\d.-]+)"`))!;
    const [h, w, x, y] = m.slice(1).map(Number) as [number, number, number, number];
    return { x, y, w, h, cx: x + w / 2 };
  };
  const line = (d: typeof doc, id: string) => [...serializeIflw(d).matchAll(new RegExp(`bpmnElement="${id}"[\\s\\S]*?</bpmndi:BPMNEdge>`, 'g'))][0]![0]
    .match(/x="[\d.-]+"/g)!.map((v) => Number(v.slice(3, -1)));
  const pool = at(doc, 'Participant_Process_1');
  assert.deepEqual([at(doc, 'EndEvent_2').x, pool.w], [703, 540], 'End and the pool stayed');
  for (const [step, box] of [['ServiceTask_1', 'Participant_2'], ['ServiceTask_2', 'Participant_3']] as const) {
    assert.equal(at(doc, box).cx, at(doc, step).cx, `${box} under ${step}`);
    assert.equal(at(doc, box).y, pool.y + pool.h + 60);
  }
  assert.deepEqual(line(doc, 'MessageFlow_2'), [at(doc, 'ServiceTask_1').cx, at(doc, 'ServiceTask_1').cx], 'vertical line');

  // a step inserted before them shifts the flow: the boxes below move along and their lines stay vertical
  applyEdits(doc, [{ op: 'insert_step', after: 'StartEvent_2', type: 'Content Modifier' }], catalog);
  assert.equal(at(doc, 'ServiceTask_1').cx, 428 + 150);
  assert.equal(at(doc, 'Participant_2').cx, at(doc, 'ServiceTask_1').cx);
  assert.deepEqual(line(doc, 'MessageFlow_3'), [at(doc, 'ServiceTask_2').cx, at(doc, 'ServiceTask_2').cx]);
  assert.deepEqual(validate(doc), []);
});

test('add then remove an adapter restores the file byte for byte; remove_adapter frees the step', () => {
  const doc = parseIflw(EMPTY);
  applyEdits(doc, [{ op: 'add_adapter', step: 'StartEvent_2', type: 'HTTPS' }], catalog);
  applyEdits(doc, [{ op: 'remove_adapter', adapter: 'MessageFlow_1' }], catalog);
  assert.equal(serializeIflw(doc), serializeIflw(parseIflw(EMPTY)));

  const d2 = fresh();
  applyEdits(d2, [{ op: 'remove_adapter', adapter: 'MessageFlow_8' }, { op: 'remove_step', step: 'ServiceTask_5' }], catalog);
  assert.deepEqual(validate(d2).filter((i) => i.severity === 'error'), []);
});

test('adapter refusals: wrong element, wrong direction, ambiguous type, step already connected, box of the other kind', () => {
  const doc = () => parseIflw(EMPTY);
  assert.throws(() => applyEdits(fresh(), [{ op: 'add_adapter', step: 'CallActivity_10', type: 'SFTP' }], catalog), /cannot have an adapter/);
  assert.throws(() => applyEdits(fresh(), [{ op: 'add_adapter', step: 'ServiceTask_5', type: 'HTTPS' }], catalog), /only as Sender adapter, but ServiceTask_5 needs a receiver adapter/);
  assert.throws(() => applyEdits(fresh(), [{ op: 'add_adapter', step: 'ServiceTask_5', type: 'HTTP' }], catalog), /already has an adapter/);
  assert.throws(() => applyEdits(doc(), [{ op: 'add_adapter', step: 'EndEvent_2', type: 'OData' }], catalog), /ambiguous for a receiver adapter/);
  assert.throws(() => applyEdits(doc(), [{ op: 'add_adapter', step: 'StartEvent_2', type: 'HTTPS', participant: 'Receiver' }], catalog), /Receiver is not a sender box/);
  assert.throws(() => applyEdits(doc(), [{ op: 'add_adapter', step: 'StartEvent_2', type: 'HTTPS', settings: { urlPth: '/x' } }], catalog), /has no setting "urlPth"/);
});

test('layout: a straight flow in one even row, pool fitted, sender left, receiver below its step; branches refused', () => {
  const doc = parseIflw(EMPTY);
  applyEdits(doc, [
    { op: 'add_adapter', step: 'StartEvent_2', type: 'HTTPS' },
    { op: 'insert_step', after: 'StartEvent_2', type: 'Request Reply', name: 'Call' },
    { op: 'add_adapter', step: 'Call', type: 'HTTP' },
    { op: 'insert_step', after: 'StartEvent_2', type: 'Content Modifier' },
    { op: 'insert_step', after: 'StartEvent_2', type: 'Content Modifier', name: 'Second' },
  ], catalog);
  const log = applyEdits(doc, [{ op: 'layout' }], catalog);
  assert.match(log[0]!, /^laid out 5 elements in one row \(pool width 664\), 2 Sender\/Receiver box\(es\) placed$/);
  const xml = serializeIflw(doc);
  const box = (id: string) => xml.match(new RegExp(`bpmnElement="${id}"[^>]*>\\s*<dc:Bounds height="[\\d.]+" width="([\\d.]+)" x="([\\d.-]+)" y="([\\d.-]+)"`))!.slice(1).map(Number);
  assert.deepEqual(['StartEvent_2', 'CallActivity_2', 'CallActivity_1', 'ServiceTask_1', 'EndEvent_2'].map((id) => box(id)[1]), [292, 378, 528, 678, 828]);
  assert.deepEqual(box('Participant_1').slice(1), [40, 90], 'sender left of the pool, level with Start');
  assert.deepEqual(box('Participant_2').slice(1), [678, 340], 'receiver below its step');
  assert.deepEqual(validate(doc), []);
  // a designer-made flow with a router: laid out in rows, nothing overlaps, the model is unchanged
  const routed = fresh();
  const model = describe(routed, { maxLen: 0 });
  assert.match(applyEdits(routed, [{ op: 'layout' }], catalog)[0]!, /laid out 8 elements in one row/);
  // the router's second route skips "Claude marker" on the same row: it goes over the top
  const skip = byTag(routed, 'BPMNEdge', NS.bpmndi).find((e) => e.getAttribute('bpmnElement') === 'SequenceFlow_19')!;
  assert.deepEqual(children(skip, 'waypoint', NS.di).map((w) => Number(w.getAttribute('y'))), [120, 95, 95, 124]);
  assert.deepEqual(describe(routed, { maxLen: 0 }), model);
  assert.deepEqual(overlapping(routed), []);
  assert.deepEqual(validate(routed), []);
});

test('XSLT Mapping: "mapping" sets uri, path and name as the designer does; a mapping step without a file is refused', () => {
  const doc = fresh();
  const log = applyEdits(doc, [{ op: 'insert_step', after: 'CallActivity_10', type: 'XSLT Mapping', name: 'Rows to items', mapping: 'rows2items.xsl' }], catalog);
  const id = log[0]!.match(/inserted (\S+)/)![1]!;
  const p = readProps(findElement(doc, id));
  assert.equal(p.mappinguri, 'dir://mapping/xslt/src/main/resources/mapping/rows2items.xsl');
  assert.equal(p.mappingpath, 'src/main/resources/mapping/rows2items');
  assert.equal(p.mappingname, 'rows2items');
  assert.ok(describe(doc) && validate(doc).length === 0);
  assert.throws(() => applyEdits(fresh(), [{ op: 'insert_step', after: 'CallActivity_10', type: 'XSLT Mapping' }], catalog), /needs "mapping"/);
  assert.throws(() => applyEdits(fresh(), [{ op: 'insert_step', after: 'CallActivity_10', type: 'XSLT Mapping', mapping: 'x.groovy' }], catalog), /\.xsl or \.xslt/);
  // from a header: no file needed
  applyEdits(fresh(), [{ op: 'insert_step', after: 'CallActivity_10', type: 'XSLT Mapping', settings: { mappingSource: 'mappingSrcHeader' } }], catalog);
  // set on an existing step
  applyEdits(doc, [{ op: 'set', element: id, mapping: 'mapping/Other.xslt' }], catalog);
  assert.deepEqual(mappingSettings('MessageMapping', 'src/main/resources/mapping/Orders.mmap'), {
    mappinguri: 'dir://mmap/src/main/resources/mapping/Orders.mmap', mappingpath: 'src/main/resources/mapping/Orders', mappingname: 'Orders',
  });
  assert.equal(readProps(findElement(doc, id)).mappingname, 'Other');
  assert.throws(() => applyEdits(fresh(), [{ op: 'set', element: 'CallActivity_10', mapping: 'a.xsl' }], catalog), /XSLT Mapping and Message Mapping steps only/);
});

test('validate: settings and adapters the tenant needs at deploy', () => {
  const codes = (doc: ReturnType<typeof fresh>) => validate(doc).filter((i) => i.severity === 'error').map((i) => `${i.code} ${i.msg.split(' ')[0]}`);
  const doc = fresh();
  const log = applyEdits(doc, [
    { op: 'insert_step', after: 'CallActivity_10', type: 'General Splitter' },
    { op: 'insert_step', after: 'CallActivity_10', type: 'Simple Signer' },
    { op: 'insert_step', after: 'CallActivity_10', type: 'Content Enricher' },
  ], catalog);
  const [splitter, signer, enricher] = log.map((l) => l.match(/inserted (\S+)/)![1]!);
  assert.deepEqual(codes(doc).sort(), [`MISSING_SETTING ${splitter}`, `MISSING_SETTING ${signer}`, `NO_ADAPTER ${enricher}`].sort());
  applyEdits(doc, [
    { op: 'set', element: splitter!, settings: { splitExprValue: '//order' } },
    { op: 'set', element: signer!, settings: { privateKeyAlias: 'sign' } },
    { op: 'add_adapter', step: enricher!, type: 'ctype::AdapterVariant/cname::sap:HCIOData/tp::HTTP/mp::OData V2/direction::Receiver' },
  ], catalog);
  assert.deepEqual(codes(doc), []);

  const empty = parseIflw(EMPTY);
  applyEdits(empty, [{ op: 'add_adapter', step: 'StartEvent_2', type: 'HTTPS', settings: { senderAuthType: 'None' } }], catalog);
  assert.match(validate(empty).map((i) => i.code).join(), /INVALID_SETTING/);
  applyEdits(empty, [{ op: 'set', element: 'HTTPS', settings: { senderAuthType: 'ClientCertificate' } }], catalog);
  assert.match(validate(empty).map((i) => i.msg).join(), /ClientCertificate needs clientCertificates/);
  applyEdits(empty, [{ op: 'set', element: 'HTTPS', settings: { senderAuthType: 'RoleBased' } }], catalog);
  assert.deepEqual(validate(empty).filter((i) => i.severity === 'error'), []);
});

test('step and adapter must fit (measured with SAP\'s model check); a Content Enricher\'s adapter points at the step', () => {
  const doc = parseIflw(EMPTY);
  applyEdits(doc, [
    { op: 'insert_step', after: 'StartEvent_2', type: 'Send', name: 'Out' },
    { op: 'insert_step', after: 'Out', type: 'Request Reply', name: 'Call' },
    { op: 'insert_step', after: 'Call', type: 'Content Enricher', name: 'Lookup' },
  ], catalog);
  assert.throws(() => applyEdits(doc, [{ op: 'add_adapter', step: 'Out', type: 'HTTP' }], catalog), /Send does not support the HTTP adapter.*use Request Reply/);
  assert.throws(() => applyEdits(doc, [{ op: 'add_adapter', step: 'Call', type: 'JMS' }], catalog), /Request Reply does not support the JMS adapter.*use Send/);
  assert.throws(() => applyEdits(doc, [{ op: 'add_adapter', step: 'Lookup', type: 'HTTP' }], catalog), /Content Enricher supports SuccessFactors, Soap1\.x, and OData/);
  const log = applyEdits(doc, [
    { op: 'add_adapter', step: 'Out', type: 'JMS' },
    { op: 'add_adapter', step: 'Call', type: 'HTTP' },
    { op: 'add_adapter', step: 'Lookup', type: 'ctype::AdapterVariant/cname::sap:SOAP/tp::HTTP/mp::SOAP 1.x/direction::Receiver' },
  ], catalog);
  assert.match(log[2]!, /from ServiceTask_\d+ to Receiver/);
  const lookup = findElement(doc, 'Lookup').getAttribute('id');
  const flow = [...doc.getElementsByTagNameNS('*', 'messageFlow')].find((f) => f.getAttribute('targetRef') === lookup)!;
  assert.ok(flow, 'the enricher\'s adapter points at the step');
  assert.deepEqual(validate(doc).filter((i) => i.code.startsWith('ADAPTER')), []);

  // an iFlow written elsewhere: HTTP on Send, and the enricher's line the wrong way round
  const [from, to] = [flow.getAttribute('sourceRef')!, flow.getAttribute('targetRef')!];
  flow.setAttribute('sourceRef', to); flow.setAttribute('targetRef', from);
  const out = [...doc.getElementsByTagNameNS('*', 'messageFlow')].find((f) => f.getAttribute('sourceRef') === findElement(doc, 'Out').getAttribute('id'))!;
  for (const p of [...out.getElementsByTagNameNS('*', 'property')]) {
    if (p.getElementsByTagName('key')[0]!.textContent === 'cmdVariantUri') p.getElementsByTagName('value')[0]!.textContent = 'ctype::AdapterVariant/cname::sap:HTTP/tp::HTTP/mp::None/direction::Receiver/version::1.22.1';
  }
  assert.deepEqual(validate(doc).filter((i) => i.code.startsWith('ADAPTER')).map((i) => `${i.code} ${i.msg.split(' ')[0]}`).sort(),
    [`ADAPTER_DIRECTION ${lookup}`, `ADAPTER_NOT_SUPPORTED ${findElement(doc, 'Out').getAttribute('id')}`].sort());
});

test('boxes: no adapter line crosses an exception subprocess; a hand-moved diagram is reported and layout redraws it', () => {
  const doc = parseIflw(EMPTY);
  applyEdits(doc, [
    { op: 'add_adapter', step: 'Start', type: 'HTTPS' },
    { op: 'insert_step', after: 'StartEvent_2', type: 'Request Reply', name: 'Main call' },
    { op: 'add_adapter', step: 'Main call', type: 'HTTP' },
    { op: 'add_router', after: 'StartEvent_2', routes: [{ name: 'Other', condition: "${header.x} = '1'", end: true }, { name: 'Main' }] },
    { op: 'insert_step', route: 'Other', type: 'Request Reply', name: 'Other call' },
    { op: 'add_adapter', step: 'Other call', type: 'HTTP' },
    { op: 'add_exception_subprocess', end: 'message' },
  ], catalog);
  const s = serializeIflw(doc);
  const shape = (id: string) => {
    const m = s.match(new RegExp(`bpmnElement="${id}"[^>]*>\\s*<dc:Bounds height="([\\d.]+)" width="([\\d.]+)" x="([\\d.-]+)" y="([\\d.-]+)"`))!;
    const [h, w, x, y] = m.slice(1).map(Number) as [number, number, number, number];
    return { x, y, w, h };
  };
  const sub = shape('SubProcess_1');
  for (const mf of doc.getElementsByTagNameNS('*', 'messageFlow')) {
    const [a, b] = [shape(mf.getAttribute('sourceRef')!), shape(mf.getAttribute('targetRef')!)];
    for (let t = 0; t <= 1; t += 0.01) {
      const [x, y] = [a.x + a.w / 2 + t * (b.x + b.w / 2 - a.x - a.w / 2), a.y + a.h / 2 + t * (b.y + b.h / 2 - a.y - a.h / 2)];
      assert.ok(!(x > sub.x + 1 && x < sub.x + sub.w - 1 && y > sub.y + 1 && y < sub.y + sub.h - 1), `${mf.getAttribute('id')} crosses the subprocess`);
    }
  }
  assert.deepEqual(validate(doc).filter((i) => i.code === 'DIAGRAM'), []);

  // what a hand edit left behind: the subprocess pushed below the pool, its line not moved along
  const subShape = [...doc.getElementsByTagNameNS('*', 'BPMNShape')].find((x) => x.getAttribute('bpmnElement') === 'SubProcess_1')!;
  const bounds = subShape.getElementsByTagNameNS('*', 'Bounds')[0]!;
  bounds.setAttribute('y', String(Number(bounds.getAttribute('y')) + 400));
  const diagram = validate(doc).filter((i) => i.code === 'DIAGRAM');
  assert.equal(diagram.length, 1);
  assert.match(diagram[0]!.msg, /SubProcess_1 \(Exception Subprocess 1\) is drawn outside Participant_Process_1.*iflow_edit; its "layout"/);
  applyEdits(doc, [{ op: 'layout' }], catalog);
  assert.deepEqual(validate(doc).filter((i) => i.code === 'DIAGRAM'), []);

  // a pool that grows moves the pools below with their lines (a local process with a step)
  const multi = parseIflw(EMPTY);
  applyEdits(multi, [
    { op: 'insert_step', after: 'StartEvent_2', type: 'Content Modifier', name: 'Main' },
    { op: 'add_local_process', name: 'Helper' },
  ], catalog);
  const helperStart = [...multi.getElementsByTagNameNS('*', 'process')].find((p) => p.getAttribute('name') === 'Helper')!.getElementsByTagNameNS('*', 'startEvent')[0]!.getAttribute('id')!;
  applyEdits(multi, [{ op: 'insert_step', after: helperStart, type: 'Content Modifier', name: 'Inside helper' }, { op: 'add_exception_subprocess', process: 'Process_1' }], catalog);
  assert.deepEqual(validate(multi).filter((i) => i.code === 'DIAGRAM'), []);
});

test('removing boxes and asking for the wrong thing: remove_box, errors that name the next call, catalog names as describe writes them', () => {
  const doc = parseIflw(EMPTY);
  applyEdits(doc, [
    { op: 'insert_step', after: 'StartEvent_2', type: 'Request Reply', name: 'Call' },
    { op: 'add_adapter', step: 'Call', type: 'HTTP', participant: 'Receiver' },
  ], catalog);
  assert.throws(() => applyEdits(doc, [{ op: 'remove_step', step: 'Call' }], catalog), /remove it first in the same batch, \{ "op": "remove_adapter", "adapter": "MessageFlow_1" \} \("HTTP"\)/);
  assert.throws(() => applyEdits(doc, [{ op: 'remove_box', box: 'Receiver' }], catalog), /still has adapters \(MessageFlow_1 "HTTP"\); remove_adapter them first/);
  const log = applyEdits(doc, [{ op: 'remove_adapter', adapter: 'HTTP' }, { op: 'remove_step', step: 'Call' }, { op: 'remove_box', box: 'Receiver' }], catalog);
  assert.match(log[0]!, /the box Participant_2 "Receiver" stays, as in the designer \(remove it with remove_box/);
  assert.equal(log[2], 'removed Receiver box Participant_2 "Receiver"');
  assert.doesNotMatch(serializeIflw(doc), /Participant_2/);
  assert.deepEqual(validate(doc).filter((i) => i.severity === 'error'), []);
  assert.throws(() => applyEdits(doc, [{ op: 'remove_box', box: 'Nope' }], catalog), /no Sender\/Receiver box "Nope"; boxes: Participant_1 "Sender"/);

  // the kind as iflow_describe writes it, a near miss with suggestions, a router asked for as a step
  assert.match(applyEdits(parseIflw(EMPTY), [{ op: 'insert_step', after: 'StartEvent_2', type: 'Script:GroovyScript', settings: { script: 'v2/a.groovy' } }], catalog)[0]!, /Groovy Script/);
  assert.throws(() => applyEdits(parseIflw(EMPTY), [{ op: 'insert_step', after: 'StartEvent_2', type: 'Groovy' }], catalog), /"Groovy" is not in the catalog; did you mean: "Groovy Script"/);
  assert.throws(() => applyEdits(parseIflw(EMPTY), [{ op: 'insert_step', after: 'StartEvent_2', type: 'Router' }], catalog), /not inserted as a step: add a router with the operation add_router/);
  assert.throws(() => applyEdits(parseIflw(EMPTY), [{ op: 'remove_step', step: 'EndEvent_2' }], catalog), /remove_step removes steps only: an End event of a route goes with remove_gateway/);
});

test('Filter: "expression" fills wrapContent; an XPath given as xpathType is refused with a hint', () => {
  const doc = fresh();
  const log = applyEdits(doc, [{ op: 'insert_step', after: 'CallActivity_10', type: 'Filter', expression: "/Orders/Order[region='EU']" }], catalog);
  const id = log[0]!.match(/inserted (\S+)/)![1]!;
  assert.equal(readProps(findElement(doc, id)).wrapContent, "/Orders/Order[region='EU']");
  assert.equal(readProps(findElement(doc, id)).xpathType, 'Nodelist');
  assert.throws(() => applyEdits(fresh(), [{ op: 'insert_step', after: 'CallActivity_10', type: 'Filter' }], catalog), /needs "expression"/);
  assert.throws(() => applyEdits(fresh(), [{ op: 'insert_step', after: 'CallActivity_10', type: 'Filter', settings: { xpathType: '/Orders/Order' } }], catalog),
    /xpathType is the value type .* pass the XPath as "expression"/);
  applyEdits(doc, [{ op: 'set', element: id, expression: '/Orders/Order[1]', settings: { xpathType: 'Node' } }], catalog);
  assert.deepEqual([readProps(findElement(doc, id)).wrapContent, readProps(findElement(doc, id)).xpathType], ['/Orders/Order[1]', 'Node']);
  assert.throws(() => applyEdits(doc, [{ op: 'set', element: 'CallActivity_10', expression: '/a' }], catalog), /Filter steps only/);
  applyEdits(doc, [{ op: 'set', element: id, expression: '' }], catalog);
  assert.match(validate(doc).map((i) => `${i.severity} ${i.msg}`).join(), /error .*wrapContent is empty/);
});

test('validate: whitespace in a Receiver name and authenticationMethod in the wrong case are refused at deploy', () => {
  const doc = parseIflw(EMPTY);
  applyEdits(doc, [
    { op: 'insert_step', after: 'StartEvent_2', type: 'Request Reply', name: 'Call' },
    { op: 'add_adapter', step: 'Call', type: 'HTTP', participant: 'Receiver', settings: { authenticationMethod: 'none' } },
    { op: 'rename', element: 'Participant_2', name: 'Mock Server' },
  ], catalog);
  const msgs = validate(doc).filter((i) => i.severity === 'error').map((i) => i.msg);
  assert.equal(msgs.length, 2, msgs.join('\n'));
  assert.match(msgs.join('\n'), /Receiver name "Mock Server" contains whitespace/);
  assert.match(msgs.join('\n'), /authenticationMethod "none" must be written "None"/);
  applyEdits(doc, [{ op: 'rename', element: 'Mock Server', name: 'MockServer' }, { op: 'set', element: 'HTTP', settings: { authenticationMethod: 'None' } }], catalog);
  assert.deepEqual(validate(doc).filter((i) => i.severity === 'error'), []);
});

test('exception subprocess: added below the main row, steps go inside, layout, refusals, removal', () => {
  const doc = parseIflw(EMPTY);
  const box = (id: string) => {
    const s = byTag(doc, 'BPMNShape', NS.bpmndi).find((x) => x.getAttribute('bpmnElement') === id)!;
    const b = children(s, 'Bounds', NS.dc)[0]!;
    return ['x', 'y', 'width', 'height'].map((k) => Number(b.getAttribute(k)));
  };
  applyEdits(doc, [
    { op: 'add_adapter', step: 'StartEvent_2', type: 'HTTPS', settings: { urlPath: '/x' } },
    { op: 'insert_step', after: 'StartEvent_2', type: 'Request Reply', name: 'Call' },
    { op: 'add_adapter', step: 'Call', type: 'HTTP' },
  ], catalog);
  const before = describe(doc, { maxLen: 0 });
  const log = applyEdits(doc, [{ op: 'add_exception_subprocess' }], catalog);
  const endBefore = box('EndEvent_2');
  assert.match(log[0]!, /added exception subprocess SubProcess_1 to Process_1: StartEvent_3 "Error Start 1" -> EndEvent_3 "Error End 1"/);
  // the receiver's line would cross the subprocess, so its box moves above the pool; the diagram moves down 160
  assert.deepEqual(box('Participant_2'), [378, 20, 100, 140], 'receiver above the pool, its line clear of the subprocess');
  assert.deepEqual(box('Participant_Process_1'), [250, 220, 540, 330], 'pool grows 20 below the subprocess');
  assert.deepEqual(box('SubProcess_1'), [292, 390, 400, 140], 'below the main row, left-aligned with it');
  assert.deepEqual([box('StartEvent_3').slice(0, 2), box('EndEvent_3').slice(0, 2)], [[325, 436], [608, 436]]);
  assert.deepEqual(validate(doc), []);

  applyEdits(doc, [
    { op: 'insert_step', after: 'Error Start 1', type: 'Content Modifier', name: 'Error reply' },
    { op: 'insert_step', after: 'Error reply', type: 'Content Modifier', name: 'Error header' },
  ], catalog);
  assert.deepEqual(box('EndEvent_2'), endBefore, 'the main row does not move when the subprocess grows');
  assert.equal(box('SubProcess_1')[2], 550);
  assert.deepEqual(validate(doc), []);
  assert.match(applyEdits(doc, [{ op: 'layout' }], catalog)[0]!, /3 elements in one row and 4 in the exception subprocess below/);
  assert.deepEqual(box('SubProcess_1'), [292, 390, 499, 140]);
  assert.deepEqual(box('Participant_2'), [378, 20, 100, 140], 'layout keeps the receiver above');
  assert.deepEqual(validate(doc), []);

  const subBefore = box('SubProcess_1');
  const mainLog = applyEdits(doc, [{ op: 'insert_step', after: 'Call', type: 'Content Modifier', name: 'Main step' }], catalog);
  assert.deepEqual(box('SubProcess_1'), subBefore, 'the subprocess does not move when the main row grows');
  applyEdits(doc, [{ op: 'remove_step', step: mainLog[0]!.match(/inserted (\S+)/)![1]! }], catalog);
  assert.throws(() => applyEdits(doc, [{ op: 'add_exception_subprocess' }], catalog), /already has an exception subprocess/);
  assert.throws(() => applyEdits(doc, [{ op: 'insert_step', after: 'Call', type: 'Exception Subprocess' }], catalog), /add_exception_subprocess/);
  // a step inside with an adapter blocks the removal
  const withCall = parseIflw(serializeIflw(doc));
  applyEdits(withCall, [{ op: 'insert_step', after: 'Error header', type: 'Request Reply', name: 'Notify' }, { op: 'add_adapter', step: 'Notify', type: 'HTTP' }], catalog);
  assert.throws(() => applyEdits(withCall, [{ op: 'remove_exception_subprocess' }], catalog), /has an adapter.*remove_adapter/);

  applyEdits(doc, [{ op: 'remove_exception_subprocess' }], catalog);
  assert.deepEqual(describe(doc, { maxLen: 0 }), before, 'the model is as before');
  assert.deepEqual(validate(doc), []);
});

test('exception subprocess that replies: Error Start -> End (message end)', () => {
  const doc = parseIflw(EMPTY);
  applyEdits(doc, [{ op: 'add_exception_subprocess', end: 'message' }], catalog);
  const end = findElement(doc, 'End 1');
  assert.equal(end.localName, 'endEvent');
  assert.equal(children(end, 'messageEventDefinition').length, 1);
  assert.equal(readProps(end).cmdVariantUri, 'ctype::FlowstepVariant/cname::MessageEndEvent/version::1.1.0');
  assert.deepEqual(validate(doc), []);
});

test('router and multicast: build, steps on routes and branches, layout in rows, edit routes, remove again', () => {
  const doc = parseIflw(EMPTY);
  applyEdits(doc, [
    { op: 'add_adapter', step: 'StartEvent_2', type: 'HTTPS', settings: { urlPath: '/branches' } },
    { op: 'insert_step', after: 'StartEvent_2', type: 'Content Modifier', name: 'Prepare' },
    { op: 'add_router', after: 'Prepare', routes: [{ name: 'EU', condition: "${header.region} = 'EU'" }, { name: 'Other' }], expressionType: 'NonXML' },
    { op: 'insert_step', route: 'EU', type: 'Content Modifier', name: 'Mark EU' },
    { op: 'insert_step', route: 'Other', type: 'Content Modifier', name: 'Mark other' },
    { op: 'add_multicast', after: 'Prepare', branches: ['A', 'B'] },
    { op: 'insert_step', route: 'A', type: 'Content Modifier', name: 'Do A' },
    { op: 'insert_step', route: 'B', type: 'Content Modifier', name: 'Do B' },
  ], catalog);
  const log = applyEdits(doc, [{ op: 'insert_step', after: 'Join', type: 'Gather', name: 'Gather' }, { op: 'layout' }], catalog);
  assert.match(log.at(-1)!, /laid out 11 elements in 9 columns and 2 rows/, 'branches far apart share the second row');
  assert.deepEqual(validate(doc), []);
  assert.deepEqual(overlapping(doc), []);

  // the router as the designer writes it: default attribute, route settings, a condition on the other route
  const router = findElement(doc, 'Router 1');
  const eu = byTag(doc, 'sequenceFlow').find((f) => f.getAttribute('name') === 'EU')!;
  const other = byTag(doc, 'sequenceFlow').find((f) => f.getAttribute('name') === 'Other')!;
  assert.equal(router.getAttribute('default'), other.getAttribute('id'));
  assert.equal(readProps(eu).expressionType, 'NonXML');
  assert.equal(readProps(eu).cmdVariantUri, 'ctype::FlowstepVariant/cname::GatewayRoute/version::1.0.0');
  assert.equal(children(eu, 'conditionExpression')[0]!.textContent, "${header.region} = 'EU'");
  assert.equal(children(other, 'conditionExpression').length, 0);
  assert.equal(children(findElement(doc, 'Join'), 'incoming').length, 2);

  // routes: rename, new condition, swap the default (the old default takes the condition)
  applyEdits(doc, [
    { op: 'set_route', route: 'EU', name: 'Europe', condition: "${header.region} in 'EU,EEA'" },
    { op: 'set_route', route: 'Europe', default: true },
  ], catalog);
  assert.equal(router.getAttribute('default'), eu.getAttribute('id'));
  assert.equal(children(eu, 'conditionExpression').length, 0);
  assert.equal(children(other, 'conditionExpression')[0]!.textContent, "${header.region} in 'EU,EEA'", 'the old default takes the condition');
  applyEdits(doc, [{ op: 'set_route', route: 'Other', condition: "${header.region} = 'US'" }], catalog);
  assert.equal(children(other, 'conditionExpression')[0]!.textContent, "${header.region} = 'US'");
  assert.throws(() => applyEdits(doc, [{ op: 'set_route', route: 'Europe', condition: '1 = 1' }], catalog), /default route and has no condition/);
  assert.deepEqual(validate(doc), []);

  // removing: refused while routes have steps; then everything back to Prepare -> Gather -> End
  assert.throws(() => applyEdits(doc, [{ op: 'remove_gateway', gateway: 'Router 1' }], catalog), /still have steps: .*Mark/);
  applyEdits(doc, [
    { op: 'remove_step', step: 'Mark EU' }, { op: 'remove_step', step: 'Mark other' }, { op: 'remove_gateway', gateway: 'Router 1' },
    { op: 'remove_step', step: 'Do A' }, { op: 'remove_step', step: 'Do B' }, { op: 'remove_gateway', gateway: 'Parallel Multicast 1' },
  ], catalog);
  const text = textconv(describe(doc, { maxLen: 0 }));
  assert.match(text, /flow "Prepare" -> "Gather"/);
  assert.match(text, /flow "Gather" -> "End"/);
  assert.equal(byTag(doc, 'exclusiveGateway').length + byTag(doc, 'parallelGateway').length, 0);
  assert.deepEqual(validate(doc), []);
  assert.deepEqual(overlapping(doc), []);
});

test('sequential multicast without join, a router route with its own End, and refusals', () => {
  const doc = parseIflw(EMPTY);
  applyEdits(doc, [
    { op: 'insert_step', after: 'StartEvent_2', type: 'Content Modifier', name: 'Prepare' },
    { op: 'add_multicast', after: 'Prepare', kind: 'sequential', branches: ['First', 'Second', 'Third'], join: false },
  ], catalog);
  const mc = findElement(doc, 'Sequential Multicast 1');
  const ids = byTag(doc, 'sequenceFlow').filter((f) => f.getAttribute('sourceRef') === mc.getAttribute('id')).map((f) => f.getAttribute('id'));
  assert.equal(readProps(mc).routingSequenceTable, ids.map((id, i) => `<row><cell>${i + 1}</cell><cell>${id}</cell></row>`).join(''));
  assert.equal(byTag(doc, 'endEvent').length, 3, 'the first branch leads on, the others end in their own End event');
  assert.deepEqual(validate(doc), []);
  assert.deepEqual(overlapping(doc), []);

  const r = parseIflw(EMPTY);
  applyEdits(r, [{ op: 'add_router', after: 'StartEvent_2', routes: [{ name: 'Reject', condition: "//status = 'X'", end: true }, { name: 'Go on' }] }], catalog);
  assert.equal(findElement(r, 'End Reject').localName, 'endEvent');
  assert.deepEqual(validate(r), []);
  // the route ends on its own: removing the router takes that End event along
  applyEdits(r, [{ op: 'remove_gateway', gateway: 'Router 1' }], catalog);
  assert.equal(byTag(r, 'endEvent').length, 1);
  assert.deepEqual(validate(r), []);

  const refused = (ops: object[], re: RegExp) => assert.throws(() => applyEdits(parseIflw(EMPTY), ops as never, catalog), re);
  refused([{ op: 'add_router', after: 'StartEvent_2', routes: [{ name: 'A' }, { name: 'B' }] }], /exactly one route must have no condition/);
  refused([{ op: 'add_router', after: 'StartEvent_2', routes: [{ name: 'A' }] }], /at least two routes/);
  refused([{ op: 'add_multicast', after: 'StartEvent_2', branches: ['A', 'A'] }], /must be different/);
  refused([{ op: 'insert_step', after: 'StartEvent_2', route: 'x', type: 'Content Modifier' }], /either "after".*or "route"/);
  refused([{ op: 'set_route', route: 'SequenceFlow_3', name: 'x' }], /not a route of a router/);
});

test('script collection reference: insert_step scriptCollection, manifest requirement as the designer writes it', () => {
  const doc = fresh();
  const log = applyEdits(doc, [{ op: 'insert_step', after: 'CallActivity_10', type: 'Groovy Script', version: '1.1.2', scriptCollection: 'Z01_SC01_Probe', settings: { script: 'ProbeUtil.groovy' } }], catalog);
  const id = log[0]!.match(/inserted (\S+)/)![1]!;
  const p = readProps(findElement(doc, id));
  assert.deepEqual([p.scriptBundleId, p.script], ['Z01_SC01_Probe', 'ProbeUtil.groovy']);
  assert.deepEqual(scriptCollectionRefs(doc), [{ step: id, collection: 'Z01_SC01_Probe', script: 'ProbeUtil.groovy' }]);
  assert.deepEqual(validate(doc, { resourceFiles: new Set() }).filter((i) => i.code === 'MISSING_RESOURCE' && i.msg.includes(id)), [], 'the script lives in the collection');
  assert.throws(() => applyEdits(fresh(), [{ op: 'insert_step', after: 'CallActivity_10', type: 'Groovy Script', scriptCollection: 'X' }], catalog), /needs settings\.script: its file name/);
  assert.throws(() => applyEdits(fresh(), [{ op: 'insert_step', after: 'CallActivity_10', type: 'Content Modifier', scriptCollection: 'X', settings: {} }], catalog), /Groovy Script and JavaScript steps only/);

  // the designer's line (measured), kept when it is already right; other capabilities stay; removed when unused
  const designer = 'Manifest-Version: 1.0\nBundle-Version: 1.4.2\nRequire-Capability: scriptcollection.Z01_SC01_Probe;resolution:=optional\n ;bundleType:String="ScriptCollection";source:String="reference"\n\n';
  const expected = 'Require-Capability: scriptcollection.Z01_SC01_Probe;resolution:=optional;bundleType:String="ScriptCollection";source:String="reference"';
  const flat = (m: string) => m.replace(/\r\n/g, '\n').replace(/\n /g, '');
  assert.ok(flat(withCollectionRequirements(designer, ['Z01_SC01_Probe'])).includes(expected));
  const added = flat(withCollectionRequirements('Manifest-Version: 1.0\nBundle-Version: 1.0.0\n\n', ['B', 'A', 'B']));
  assert.match(added, /^Require-Capability: scriptcollection\.A;.*,scriptcollection\.B;resolution:=optional;bundleType:String="ScriptCollection";source:String="reference"$/m);
  const mixed = flat(withCollectionRequirements('Require-Capability: osgi.ee;filter:="(osgi.ee=JavaSE)",scriptcollection.Old;resolution:=optional\n', ['New']));
  assert.match(mixed, /^Require-Capability: osgi\.ee;filter:="\(osgi\.ee=JavaSE\)",scriptcollection\.New;/m);
  assert.doesNotMatch(mixed, /scriptcollection\.Old/);
  assert.doesNotMatch(withCollectionRequirements(designer, []), /Require-Capability/);

  // JAR format (tester report: an unwrapped 1,900-character Import-Package line was refused, "line too long")
  const longImport = `Import-Package: ${Array.from({ length: 60 }, (_, i) => `com.sap.package${i}`).join(',')}`;
  const written = withCollectionRequirements(`Manifest-Version: 1.0\n${longImport}\nBundle-Version: 1.0.0\n`, ['SC_Long_Collection_Name']);
  assert.deepEqual(manifestLongLines(written), []);
  assert.ok(written.split('\r\n').every((l, i) => i === 0 || !l || l.startsWith(' ') || /^[A-Za-z-]+: /.test(l)), 'continuations start with a space');
  assert.match(written, /\r\n\r\n$/);
  assert.ok(!/[^\r]\n/.test(written), 'CRLF only');
  assert.equal(flat(written).includes(longImport), true, 'nothing lost when wrapping');
  assert.deepEqual(manifestLongLines(`${longImport}\n`), [1]);
  // unicode stays whole: wrapping counts bytes but never splits a character
  assert.ok(flat(formatManifest([`X-Name: ${'ż'.repeat(80)}`])).includes('ż'.repeat(80)));
});

test('tester report checks: 2.x scripts from a collection under v2/, splitter XPath, manifest line length, SAP RM hint', () => {
  // a Groovy Script 2.x step reads a collection's script from script/v2/ (runtime: "Script file not found: v2/<name>")
  const v2 = fresh();
  const log = applyEdits(v2, [{ op: 'insert_step', after: 'CallActivity_10', type: 'Groovy Script', version: '2.0.0', scriptCollection: 'SC_X', settings: { script: 'Norm.groovy' } }], catalog);
  const id = log[0]!.match(/inserted (\S+)/)![1]!;
  assert.deepEqual([readProps(findElement(v2, id)).script, readProps(findElement(v2, id)).scriptBundleId], ['v2/Norm.groovy', 'SC_X']);
  const v1 = fresh();
  const id1 = applyEdits(v1, [{ op: 'insert_step', after: 'CallActivity_10', type: 'Groovy Script', version: '1.1.2', scriptCollection: 'SC_X', settings: { script: 'Norm.groovy' } }], catalog)[0]!.match(/inserted (\S+)/)![1]!;
  assert.equal(readProps(findElement(v1, id1)).script, 'Norm.groovy', '1.x keeps script/');
  assert.throws(() => applyEdits(fresh(), [{ op: 'insert_step', after: 'CallActivity_10', type: 'Groovy Script', version: '1.1.2', scriptCollection: 'SC_X', settings: { script: 'v2/Norm.groovy' } }], catalog), /needs settings\.script: its file name/);
  // an existing 2.x step without v2/ (as the old version wrote it) is an error
  applyEdits(v2, [{ op: 'set', element: id, settings: { script: 'Norm.groovy' } }], catalog);
  assert.match(validate(v2).map((i) => i.msg).join(), /reads script collection SC_X's scripts from script\/v2\/ too; set script to "v2\/Norm\.groovy"/);

  // General Splitter XPath as SAP's model check accepts it
  const split = (expr: string) => {
    const d = fresh();
    const sid = applyEdits(d, [{ op: 'insert_step', after: 'CallActivity_10', type: 'General Splitter', settings: { splitExprValue: expr } }], catalog)[0]!.match(/inserted (\S+)/)![1]!;
    return validate(d).filter((i) => i.msg.includes(sid) && /split XPath/.test(i.msg)).map((i) => i.msg).join();
  };
  assert.match(split('/Suppliers/*'), /wildcards \(\*\) are not supported/);
  assert.match(split('//Item[1]'), /predicates/);
  assert.match(split('//Item/@id'), /attributes/);
  assert.match(split('Items/Item'), /must start with \/ or \/\//);
  assert.equal(split('//Supplier'), '');
  assert.equal(split('{{split_xpath}}'), '', 'externalized: checked by the tenant with the configured value');

  // a manifest line over 72 bytes is refused by the tenant ("line too long")
  assert.match(validate(fresh(), { manifest: `Manifest-Version: 1.0\nImport-Package: ${'x'.repeat(100)}\n` }).map((i) => `${i.code} ${i.msg}`).join(), /MANIFEST_FORMAT .*line 2 longer than 72 bytes/);
  assert.deepEqual(validate(fresh(), { manifest: 'Manifest-Version: 1.0\r\nImport-Package: a,\r\n b\r\n\r\n' }).filter((i) => i.code === 'MANIFEST_FORMAT'), []);

  // an asynchronous SAP proxy on SOAP 1.x: hint at SAP RM
  const soap = fresh();
  const rr = applyEdits(soap, [{ op: 'insert_step', after: 'CallActivity_10', type: 'Request Reply', name: 'To S4' }], catalog);
  void rr;
  applyEdits(soap, [{ op: 'add_adapter', step: 'To S4', type: 'ctype::AdapterVariant/cname::sap:SOAP/tp::HTTP/mp::SOAP 1.x/direction::Receiver', settings: { address: 'https://s4.example.com/sap/bc/srt/xip/sap/bp/100/x/y' } }], catalog);
  assert.match(validate(soap).map((i) => `${i.code} ${i.msg}`).join(), /SOAP_RM .*asynchronous SAP proxy.*"SAP RM"/);
});

test('validate: allowed headers separated by commas', () => {
  const doc = parseIflw(EMPTY);
  applyEdits(doc, [{ op: 'set', element: 'integrationFlow', settings: { allowedHeaderList: 'entryId,fail' }, allowNewKeys: true }], catalog);
  assert.match(validate(doc).map((i) => i.msg).join(), /separated by \| .*"entryId\|fail"/);
  applyEdits(doc, [{ op: 'set', element: 'integrationFlow', settings: { allowedHeaderList: 'entryId|fail' } }], catalog);
  assert.deepEqual(validate(doc).filter((i) => i.code === 'ALLOWED_HEADERS'), []);
});

test('validate: Groovy 2.x scripts under script/v2/, == in Camel conditions, header names (tester report)', () => {
  // insert_step refuses a 2.x step whose script is not under v2/, and accepts the right path
  assert.throws(() => applyEdits(parseIflw(EMPTY), [{ op: 'insert_step', after: 'StartEvent_2', type: 'Groovy Script', version: '2.0.0', settings: { script: 'helper.groovy' } }], catalog),
    /script\/v2\/: use settings\.script "v2\/helper\.groovy"/);
  const doc = parseIflw(EMPTY);
  const log = applyEdits(doc, [{ op: 'insert_step', after: 'StartEvent_2', type: 'Groovy Script', version: '2.0.0', settings: { script: 'v2/helper.groovy' } }], catalog);
  assert.deepEqual(validate(doc).filter((i) => i.code === 'INVALID_SETTING'), []);
  // a 2.x step edited to the wrong path is reported
  applyEdits(doc, [{ op: 'set', element: log[0]!.match(/inserted (\S+)/)![1]!, settings: { script: 'helper.groovy' } }], catalog);
  assert.match(validate(doc).map((i) => i.msg).join(), /takes its script from script\/v2\/; set script to "v2\/helper\.groovy"/);

  const r = parseIflw(EMPTY);
  applyEdits(r, [
    { op: 'add_router', after: 'StartEvent_2', expressionType: 'NonXML', routes: [{ name: 'EU', condition: "${header.region} == 'EU'" }, { name: 'Other' }] },
    { op: 'insert_step', route: 'Other', type: 'Content Modifier', name: 'Mark', headers: [{ name: '2', value: 'x' }, { name: 'X-Region', value: 'EU' }] },
  ], catalog);
  const msgs = validate(r).map((i) => `${i.severity} ${i.msg}`);
  assert.ok(msgs.some((m) => /^error route .*uses ==; Camel Simple compares with =/.test(m)), msgs.join('\n'));
  assert.ok(msgs.some((m) => /^warning .*header name "2" starts with a digit/.test(m)), msgs.join('\n'));
  assert.ok(!msgs.some((m) => /X-Region/.test(m)), 'normal names pass');
});

test('local integration processes: add, steps inside, Process Call and Looping Process Call, layout, refusals, removal', () => {
  const doc = parseIflw(EMPTY);
  const box = (id: string) => {
    const s = byTag(doc, 'BPMNShape', NS.bpmndi).find((x) => x.getAttribute('bpmnElement') === id)!;
    const b = children(s, 'Bounds', NS.dc)[0]!;
    return ['x', 'y', 'width', 'height'].map((k) => Number(b.getAttribute(k)));
  };
  const log = applyEdits(doc, [
    { op: 'add_adapter', step: 'StartEvent_2', type: 'HTTPS', settings: { urlPath: '/local' } },
    { op: 'add_local_process', name: 'Enrich order' },
  ], catalog);
  assert.match(log[1]!, /added local integration process (Process_\d+) "Enrich order": (StartEvent_\d+) -> (EndEvent_\d+)/);
  const local = byTag(doc, 'process').find((x) => x.getAttribute('name') === 'Enrich order')!;
  const pid = local.getAttribute('id')!;
  assert.equal(readProps(local).processType, 'directCall');
  assert.equal(readProps(local).cmdVariantUri, 'ctype::FlowElementVariant/cname::LocalIntegrationProcess/version::1.1.3');
  assert.deepEqual(box(`Participant_${pid}`), [250, 340, 540, 220], 'below the main pool (bottom 280) + 60, same size as the designer');
  // a new local process is empty until a step goes in: allowed while editing, refused by cpi_push (WORK_IN_PROGRESS)
  assert.deepEqual(validate(doc).map((i) => i.code), ['EMPTY_PROCESS']);
  assert.ok(WORK_IN_PROGRESS.has('EMPTY_PROCESS'));

  // an empty Content Modifier does not count as a step (SAP: "cannot have an empty sequence")
  const emptyCm = parseIflw(serializeIflw(doc));
  applyEdits(emptyCm, [{ op: 'insert_step', after: 'Start Enrich order', type: 'Content Modifier' }], catalog);
  assert.match(validate(emptyCm).map((i) => `${i.code} ${i.msg}`).join(), /EMPTY_PROCESS .*only steps are Content Modifiers without headers, properties or body/);

  applyEdits(doc, [
    { op: 'insert_step', after: 'Start Enrich order', type: 'Content Modifier', name: 'Add details', headers: [{ name: 'Enriched', value: 'yes' }] },
    { op: 'insert_step', after: 'StartEvent_2', type: 'Process Call', name: 'Call enrich', process: 'Enrich order' },
    { op: 'insert_step', after: 'Call enrich', type: 'Looping Process Call', name: 'Repeat enrich', process: pid, loop: { condition: "${property.more} = 'true'", max: 5 } },
  ], catalog);
  assert.equal(readProps(findElement(doc, 'Call enrich')).processId, pid);
  const looping = findElement(doc, 'Repeat enrich');
  const loop = children(looping, 'standardLoopCharacteristics')[0]!;
  assert.equal(readProps(looping).loopId, loop.getAttribute('id'));
  assert.equal(loop.getAttribute('loopMaximum'), '5');
  assert.equal(children(loop, 'loopCondition')[0]!.textContent, "${property.more} = 'true'");
  assert.equal(readProps(looping).expressionType, 'Non XML');
  assert.deepEqual(validate(doc), []);

  // layout stacks the pools; a router in the local process moves nothing in the main pool
  assert.match(applyEdits(doc, [{ op: 'layout' }], catalog)[0]!, /"Integration Process": .*; "Enrich order": /);
  assert.deepEqual(overlapping(doc), []);
  const mainEnd = box('EndEvent_2');
  applyEdits(doc, [{ op: 'add_router', after: 'Add details', routes: [{ name: 'Big', condition: '//amount > 100' }, { name: 'Small' }] }], catalog);
  assert.deepEqual(box('EndEvent_2'), mainEnd);
  assert.deepEqual(overlapping(doc), []);
  assert.deepEqual(validate(doc), []);

  const refused = (ops: object[], re: RegExp) => assert.throws(() => applyEdits(parseIflw(serializeIflw(doc)), ops as never, catalog), re);
  refused([{ op: 'insert_step', after: 'StartEvent_2', type: 'Process Call' }], /needs "process"/);
  refused([{ op: 'insert_step', after: 'StartEvent_2', type: 'Process Call', process: 'Integration Process' }], /not a local integration process/);
  refused([{ op: 'insert_step', after: 'StartEvent_2', type: 'Looping Process Call', process: pid }], /needs "loop"/);
  refused([{ op: 'insert_step', after: 'Add details', type: 'Process Call', process: pid }], /cannot call its own process/);
  refused([{ op: 'insert_step', after: 'StartEvent_2', type: 'Content Modifier', process: pid }], /Process Call and Looping Process Call steps only/);
  refused([{ op: 'remove_local_process', process: 'Enrich order' }], /called by .*Call enrich.*Repeat enrich/);

  // an unquoted value in a Camel loop condition is refused by SAP's model check (measured)
  const unquoted = parseIflw(serializeIflw(doc));
  applyEdits(unquoted, [{ op: 'insert_step', after: 'Repeat enrich', type: 'Looping Process Call', name: 'Count', process: pid, loop: { condition: '${property.i} < 3' } }], catalog);
  assert.match(validate(unquoted).map((i) => i.msg).join(), /loop condition "\$\{property\.i\} < 3": put the compared value in quotes/);

  // a call pointing nowhere is reported
  const broken = parseIflw(serializeIflw(doc));
  applyEdits(broken, [{ op: 'set', element: 'Call enrich', settings: { processId: 'Process_999' } }], catalog);
  assert.match(validate(broken).map((i) => i.msg).join(), /calls Process_999, which is not a process of this iFlow/);

  applyEdits(doc, [{ op: 'remove_step', step: 'Call enrich' }, { op: 'remove_step', step: 'Repeat enrich' }, { op: 'remove_local_process', process: 'Enrich order' }], catalog);
  assert.equal(byTag(doc, 'process').length, 1);
  assert.deepEqual(validate(doc), []);
});

test('timer start: always externalized (scheduleKey {{parameter}}, table for parameters.prop); refusals; back to a message start', () => {
  const doc = parseIflw(EMPTY);
  const before = describe(doc, { maxLen: 0 });
  const effects = { params: [] as Array<{ name: string; value: string; type: string; description: string }> };
  assert.match(applyEdits(doc, [{ op: 'set_start', kind: 'timer' }], catalog, effects)[0]!, /timer start, runs once after deploy, externalized as parameter timer_schedule/);
  const start = findElement(doc, 'StartEvent_2');
  const timer = children(start, 'timerEventDefinition')[0]!;
  const p = readProps(timer);
  assert.deepEqual([p.scheduleKey, p.cmdVariantUri, p.activityType, p.componentVersion], ['{{timer_schedule}}', 'ctype::FlowstepVariant/cname::intermediatetimer/version::1.4.0', 'StartTimerEvent', '1.4']);
  assert.equal(effects.params[0]!.type, 'custom:schedule');
  assert.match(effects.params[0]!.value, /<cell>triggerType<\/cell><cell>simple<\/cell>.*<cell>schedule1<\/cell><cell>fireNow=true<\/cell><\/row>$/);
  assert.equal(children(start, 'messageEventDefinition').length, 0);
  assert.deepEqual(validate(doc), []);

  // a new schedule keeps the parameter's name
  const again = { params: [] as typeof effects.params };
  applyEdits(doc, [{ op: 'set_start', kind: 'timer', schedule: { cron: '0 15 8 ? * MON-FRI', timeZone: 'Europe/Warsaw' } }], catalog, again);
  assert.equal(again.params[0]!.name, 'timer_schedule');
  assert.match(again.params[0]!.value, /<cell>schedule1<\/cell><cell>0\+15\+8\+\?\+\*\+MON-FRI\+\*&amp;trigger\.timeZone=Europe\/Warsaw<\/cell>/);

  const withSender = parseIflw(EMPTY);
  applyEdits(withSender, [{ op: 'add_adapter', step: 'StartEvent_2', type: 'HTTPS' }], catalog);
  assert.throws(() => applyEdits(withSender, [{ op: 'set_start', kind: 'timer' }], catalog), /has a sender adapter .*remove it first/);
  const withLocal = parseIflw(EMPTY);
  applyEdits(withLocal, [{ op: 'add_local_process', name: 'Sub' }], catalog);
  assert.throws(() => applyEdits(withLocal, [{ op: 'set_start', process: 'Sub', kind: 'timer' }], catalog), /started by a Process Call/);
  // a timer made in the designer without externalizing is reported
  const inline = parseIflw(serializeIflw(doc));
  applyEdits(inline, [{ op: 'set', element: 'TimerEventDefinition_1', settings: { scheduleKey: '<row><cell>triggerType</cell><cell>simple</cell></row>' } }], catalog);
  assert.match(validate(inline).map((i) => i.code).join(), /SCHEDULE_NOT_EXTERNALIZED/);

  applyEdits(doc, [{ op: 'set_start', kind: 'message' }], catalog);
  assert.deepEqual(describe(doc, { maxLen: 0 }), before, 'back to the model it had');
  assert.deepEqual(validate(doc), []);
});

test('schedules recorded from the designer and the tenant: tables, API short form, time zones, checks', () => {
  // simple, every hour, with a time range (recorded)
  const hourly = { every: 1, unit: 'hours' as const, from: '2026-11-05T08:00:00', until: '2026-12-31T18:00:00' };
  assert.match(scheduleTable(hourly), /<cell>startAt<\/cell><cell>2026-11-05T08:00:00<\/cell>.*<cell>endAt<\/cell><cell>2026-12-31T18:00:00<\/cell>/);
  assert.match(scheduleTable(hourly), /<cell>schedule1<\/cell><cell>simple\.repeat=HOURS&amp;simple\.every=1&amp;trigger\.timeZone=Etc\/GMT&amp;trigger\.startAt=2026-11-05T08:00:00&amp;trigger\.endAt=2026-12-31T18:00:00<\/cell>/);
  assert.equal(scheduleConfigValue(hourly), 'simple.repeat=HOURS --simple.every=1 --tz=Etc/GMT --startAt=2026-11-05T08:00:00 --endAt=2026-12-31T18:00:00');
  // advanced (recorded): the cron fields in their rows and in schedule1
  const adv = { cron: '* 0/15 0/8 ? * MON,TUE,THU,WED,FRI *', from: '2026-11-05T08:00:00', until: '2026-12-31T18:00:00' };
  const t = scheduleTable(adv);
  assert.match(t, /^<row><cell>dateType<\/cell><cell>ADVANCED<\/cell>/);
  assert.match(t, /<cell>minute<\/cell><cell>0\/15<\/cell><\/row><row><cell>hour<\/cell><cell>0\/8<\/cell>.*<cell>dayOfWeek<\/cell><cell>MON,TUE,THU,WED,FRI<\/cell>/);
  assert.match(t, /<cell>schedule1<\/cell><cell>\*\+0\/15\+0\/8\+\?\+\*\+MON,TUE,THU,WED,FRI\+\*&amp;trigger\.timeZone=Etc\/GMT&amp;trigger\.startAt=/);
  assert.equal(scheduleConfigValue(adv), '* 0/15 0/8 ? * MON,TUE,THU,WED,FRI * --tz=Etc/GMT --startAt=2026-11-05T08:00:00 --endAt=2026-12-31T18:00:00');
  // time zones (recorded label for NST; others built in the same form)
  assert.match(scheduleTable({ every: 30, unit: 'minutes', timeZone: 'NST' }), /<cell>timeZone<\/cell><cell>\( UTC 12:00 \) New Zealand Standard Time\(NST\)<\/cell>.*trigger\.timeZone=NST/);
  assert.equal(zoneLabel('Pacific/Auckland'), '( UTC 12:00 ) New Zealand Standard Time(Pacific/Auckland)');
  assert.match(zoneLabel('Europe/Warsaw'), /^\( UTC 1:00 \) .+\(Europe\/Warsaw\)$/);
  assert.match(zoneLabel('America/St_Johns'), /^\( UTC -3:30 \) /);
  // checks
  assert.throws(() => scheduleTable({ cron: '0 15 8 * * MON-FRI' }), /exactly one of day-of-month and day-of-week must be "\?"/);
  assert.throws(() => scheduleTable({ cron: '0 61 8 ? * *' }), /"61" is not a valid minute/);
  assert.throws(() => scheduleTable({ cron: '0 15 8 ? *' }), /needs 6 or 7 fields/);
  assert.throws(() => scheduleTable({ every: 5, unit: 'minutes', timeZone: 'Mars/Olympus' }), /not a time zone id/);
  assert.throws(() => scheduleTable({ every: 5, unit: 'minutes', from: '2026-11-05 08:00' }), /must look like/);
  assert.throws(() => scheduleTable({ every: 5 } as never), /unit "minutes" or "hours"/);
  assert.equal(cronFields('0 0/5 * ? * * 2027').length, 7);
});

test('timer start: the designer\'s simple schedule, character for character (recorded every 30 minutes)', () => {
  const recorded = '<row><cell>dateType</cell><cell>SIMPLE</cell></row><row><cell>secondValue</cell><cell>0</cell></row><row><cell>minutesValue</cell><cell></cell></row>' +
    '<row><cell>hourValue</cell><cell></cell></row><row><cell>toInterval</cell><cell>1</cell></row><row><cell>fromInterval</cell><cell>0</cell></row>' +
    '<row><cell>OnEveryMinute</cell><cell>1</cell></row><row><cell>timeType</cell><cell>TIME_INTERVAL</cell></row>' +
    '<row><cell>timeZone</cell><cell>( UTC 0:00 ) Greenwich Mean Time(Etc/GMT)</cell></row><row><cell>throwExceptionOnExpiry</cell><cell>true</cell></row>' +
    '<row><cell>second</cell><cell>*</cell></row><row><cell>minute</cell><cell>*</cell></row><row><cell>hour</cell><cell>*</cell></row>' +
    '<row><cell>day_of_month</cell><cell>?</cell></row><row><cell>month</cell><cell>*</cell></row><row><cell>dayOfWeek</cell><cell>*</cell></row>' +
    '<row><cell>year</cell><cell>*</cell></row><row><cell>startAt</cell><cell></cell></row><row><cell>endAt</cell><cell></cell></row>' +
    '<row><cell>attributeBehaviour</cell><cell>isThrowExceptionOnExpiryVisible,isScheduleAdvancedVisible,isScheduleAdvancedStartEndVisible,isScheduleSimpleVisible</cell></row>' +
    '<row><cell>triggerType</cell><cell>cron</cell></row><row><cell>noOfSchedules</cell><cell>1</cell></row>' +
    '<row><cell>schedule1</cell><cell>simple.repeat=MINUTES&amp;simple.every=30&amp;trigger.timeZone=Etc/GMT</cell></row>';
  assert.equal(scheduleTable({ every: 30, unit: 'minutes' }), recorded);
  assert.match(scheduleTable({ every: 2, unit: 'hours' }), /simple\.repeat=HOURS&amp;simple\.every=2&amp;/);
  assert.throws(() => scheduleTable({ every: 60, unit: 'minutes' }), /1 to 59/);
  assert.throws(() => scheduleTable({ every: 0, unit: 'hours' }), /1 to 23/);
  const doc = parseIflw(EMPTY);
  assert.match(applyEdits(doc, [{ op: 'set_start', kind: 'timer', schedule: { every: 15, unit: 'minutes' } }], catalog)[0]!, /every 15 minutes \(UTC\)/);
  assert.deepEqual(validate(doc), []);
});
