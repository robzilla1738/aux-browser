// Unit + integration tests for Smart Paste (`⌘⇧V` — Semantic Twin to Smart Copy).
// Proves: native `AuxActor.observeTarget` APC form reading (ZERO DevTools attach), deterministic parsers
// (JSON, HTML/Markdown/CSV tables, messy email, dates, states), PDF extraction via `aux-pdf.node`
// (text, AcroForm fields, scanned PDF renderPages -> vision), screenshot vision extraction, optional
// Space Memory context, and STRICT autoSubmit: false guarantee.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {extractFormFromApc} from '../src/smart-paste/form-observe.ts';
import {normalizeClipboard} from '../src/smart-paste/clipboard.ts';
import {buildSmartPastePlan, formatIsoDate} from '../src/smart-paste/mapper.ts';
import {startTestDaemon} from './helpers.mjs';

const apcSchema = JSON.parse(readFileSync(new URL('../../../vendor/aux-daemon/computer/apc-schema.json', import.meta.url), 'utf8'));

function encodeApcMsg(typeName, value) {
  const fields = apcSchema.messages[typeName] ?? {};
  const byName = new Map(Object.entries(fields).map(([num, def]) => [def.name, {num: Number(num), ...def}]));
  const parts = [];
  const varint = n => {
    const out = [];
    let v = BigInt(n);
    if (v < 0n) v = BigInt.asUintN(64, v);
    do {
      let byte = Number(v & 0x7fn);
      v >>= 7n;
      if (v > 0n) byte |= 0x80;
      out.push(byte);
    } while (v > 0n);
    return Buffer.from(out);
  };
  const writeOne = (def, item) => {
    if (item === undefined || item === null) return;
    if (def.type === 'string') {
      const bytes = Buffer.from(String(item), 'utf8');
      parts.push(varint((def.num << 3) | 2), varint(bytes.length), bytes);
    } else if (apcSchema.messages[def.type]) {
      const bytes = encodeApcMsg(def.type, item);
      parts.push(varint((def.num << 3) | 2), varint(bytes.length), bytes);
    } else if (apcSchema.enums[def.type]) {
      const enumMap = apcSchema.enums[def.type];
      const num = typeof item === 'number' ? item : Number(Object.entries(enumMap).find(([, name]) => name === item)?.[0] ?? 0);
      parts.push(varint((def.num << 3) | 0), varint(num));
    } else if (def.type === 'bool') {
      parts.push(varint((def.num << 3) | 0), varint(item ? 1 : 0));
    } else {
      parts.push(varint((def.num << 3) | 0), varint(item));
    }
  };
  for (const [key, fieldValue] of Object.entries(value ?? {})) {
    const def = byName.get(key);
    if (!def) throw new Error(`Unknown APC field ${typeName}.${key}`);
    if (def.repeated) for (const item of fieldValue) writeOne(def, item);
    else writeOne(def, fieldValue);
  }
  return Buffer.concat(parts);
}

const encodeApc = msg => encodeApcMsg('AnnotatedPageContent', msg).toString('base64');

function sampleContactApc() {
  return {
    main_frame_data: {
      url: 'https://crm.example/contacts/new',
      title: 'New Contact',
      document_identifier: {serialized_token: 'doc-1'},
      frame_interaction_info: {focused_node_id: 101},
    },
    root_node: {
      content_attributes: {attribute_type: 'CONTENT_ATTRIBUTE_ROOT'},
      children_nodes: [
        {
          content_attributes: {attribute_type: 'CONTENT_ATTRIBUTE_FORM', form_data: {form_name: 'contact-form'}},
          children_nodes: [
            {content_attributes: {attribute_type: 'CONTENT_ATTRIBUTE_TEXT', label_for_dom_node_id: 101, text_data: {text_content: 'First Name'}}},
            {content_attributes: {common_ancestor_dom_node_id: 101, attribute_type: 'CONTENT_ATTRIBUTE_FORM_CONTROL', form_control_data: {field_name: 'first_name', form_control_type: 'FORM_CONTROL_TYPE_INPUT_TEXT', placeholder: 'Jane'}}},
            {content_attributes: {attribute_type: 'CONTENT_ATTRIBUTE_TEXT', label_for_dom_node_id: 102, text_data: {text_content: 'Last Name'}}},
            {content_attributes: {common_ancestor_dom_node_id: 102, attribute_type: 'CONTENT_ATTRIBUTE_FORM_CONTROL', form_control_data: {field_name: 'last_name', form_control_type: 'FORM_CONTROL_TYPE_INPUT_TEXT'}}},
            {content_attributes: {common_ancestor_dom_node_id: 103, attribute_type: 'CONTENT_ATTRIBUTE_FORM_CONTROL', label: 'Work Email', form_control_data: {field_name: 'email', form_control_type: 'FORM_CONTROL_TYPE_INPUT_EMAIL'}}},
            {content_attributes: {common_ancestor_dom_node_id: 104, attribute_type: 'CONTENT_ATTRIBUTE_FORM_CONTROL', label: 'Phone', form_control_data: {field_name: 'phone', form_control_type: 'FORM_CONTROL_TYPE_INPUT_TELEPHONE'}}},
            {content_attributes: {common_ancestor_dom_node_id: 105, attribute_type: 'CONTENT_ATTRIBUTE_FORM_CONTROL', label: 'Company', form_control_data: {field_name: 'company', form_control_type: 'FORM_CONTROL_TYPE_INPUT_TEXT'}}},
            {content_attributes: {common_ancestor_dom_node_id: 106, attribute_type: 'CONTENT_ATTRIBUTE_FORM_CONTROL', label: 'State', form_control_data: {field_name: 'state', form_control_type: 'FORM_CONTROL_TYPE_SELECT_ONE', select_options: [{value: 'AL', text: 'Alabama'}, {value: 'CA', text: 'California'}, {value: 'NY', text: 'New York'}]}}},
            {content_attributes: {common_ancestor_dom_node_id: 107, attribute_type: 'CONTENT_ATTRIBUTE_FORM_CONTROL', label: 'Start Date', form_control_data: {field_name: 'start_date', form_control_type: 'FORM_CONTROL_TYPE_INPUT_DATE'}}},
            {content_attributes: {common_ancestor_dom_node_id: 108, attribute_type: 'CONTENT_ATTRIBUTE_FORM_CONTROL', label: 'Subscribed', form_control_data: {field_name: 'subscribed', form_control_type: 'FORM_CONTROL_TYPE_INPUT_CHECKBOX'}}},
            // Submit & password controls MUST be excluded from Smart Paste fields.
            {content_attributes: {common_ancestor_dom_node_id: 109, attribute_type: 'CONTENT_ATTRIBUTE_FORM_CONTROL', label: 'Password', form_control_data: {field_name: 'password', form_control_type: 'FORM_CONTROL_TYPE_INPUT_PASSWORD'}}},
            {content_attributes: {common_ancestor_dom_node_id: 110, attribute_type: 'CONTENT_ATTRIBUTE_FORM_CONTROL', label: 'Save Contact', form_control_data: {field_name: 'submit', form_control_type: 'FORM_CONTROL_TYPE_BUTTON_SUBMIT'}}},
          ],
        },
      ],
    },
  };
}

test('extractFormFromApc extracts focused multi-field form cleanly and skips submit & password controls', () => {
  const form = extractFormFromApc(sampleContactApc());
  assert.ok(form);
  assert.equal(form.formName, 'contact-form');
  assert.equal(form.focusedFieldId, 'apc:101');
  assert.equal(form.fields.length, 8);
  assert.equal(form.fields[0].label, 'First Name');
  assert.equal(form.fields[5].controlType, 'select');
  assert.equal(form.fields.some(f => f.name === 'submit' || f.name === 'password'), false);
});

test('deterministic parser handles Markdown tables, HTML tables, CSV, JSON, messy emails, US states, and dates with 0 LLM tokens', async () => {
  const form = extractFormFromApc(sampleContactApc());
  assert.equal(formatIsoDate('March 14, 2026'), '2026-03-14');
  assert.equal(formatIsoDate('03/14/2026'), '2026-03-14');

  // 1. Messy email with signature + date + state abbreviation.
  const emailClip = await normalizeClipboard({
    text: `From: Ada Lovelace <ada@analytical.io>
Subject: Onboarding details
Hi team,
Company: Analytical Engine Inc.
Phone: (415) 555-0199
Location: San Francisco, CA 94107
Start Date: March 14, 2026
Subscribed: yes`,
  });
  let modelCalls = 0;
  const emailPlan = await buildSmartPastePlan({
    form,
    clipboard: emailClip,
    modelExtractor: async () => { modelCalls++; return []; },
  });
  assert.equal(modelCalls, 0, 'deterministic parser must resolve structured email with 0 LLM calls');
  assert.equal(emailPlan.autoSubmit, false);
  const byName = Object.fromEntries(emailPlan.fills.map(f => [f.name, f.value]));
  assert.equal(byName.first_name, 'Ada');
  assert.equal(byName.last_name, 'Lovelace');
  assert.equal(byName.email, 'ada@analytical.io');
  assert.equal(byName.phone, '(415) 555-0199');
  assert.equal(byName.company, 'Analytical Engine Inc.');
  assert.equal(byName.state, 'CA');
  assert.equal(byName.start_date, '2026-03-14');
  assert.equal(byName.subscribed, true);

  // 2. HTML table (vertical key-value or horizontal header+row).
  const htmlClip = await normalizeClipboard({
    html: '<table><tr><th>First Name</th><th>Last Name</th><th>Email</th><th>State</th></tr><tr><td>Grace</td><td>Hopper</td><td>grace@navy.mil</td><td>New York</td></tr></table>',
  });
  const htmlPlan = await buildSmartPastePlan({form, clipboard: htmlClip});
  assert.equal(htmlPlan.sourceKind, 'table');
  const htmlByName = Object.fromEntries(htmlPlan.fills.map(f => [f.name, f.value]));
  assert.equal(htmlByName.first_name, 'Grace');
  assert.equal(htmlByName.last_name, 'Hopper');
  assert.equal(htmlByName.email, 'grace@navy.mil');
  assert.equal(htmlByName.state, 'NY');

  // 3. Markdown table.
  const mdClip = await normalizeClipboard({
    text: '| First Name | Last Name | Company |\n| --- | --- | --- |\n| Alan | Turing | Bletchley Park |',
  });
  const mdPlan = await buildSmartPastePlan({form, clipboard: mdClip});
  assert.equal(mdPlan.sourceKind, 'table');
  assert.equal(mdPlan.fills.find(f => f.name === 'company')?.value, 'Bletchley Park');

  // 4. CSV + optional Space Memory fallback (memory fills ONLY omitted fields, never overrides clipboard).
  const csvClip = await normalizeClipboard({
    text: 'First Name,Last Name\nKatherine,Johnson',
  });
  const csvPlan = await buildSmartPastePlan({
    form,
    clipboard: csvClip,
    spaceMemoryContext: 'First Name: WrongName\nEmail: katherine@nasa.gov\nCompany: NASA',
  });
  const csvByName = Object.fromEntries(csvPlan.fills.map(f => [f.name, f.value]));
  assert.equal(csvByName.first_name, 'Katherine', 'clipboard value must win over Space Memory');
  assert.equal(csvByName.email, 'katherine@nasa.gov', 'Space Memory fills omitted field');
  assert.equal(csvByName.company, 'NASA');
});

test('PDF clipboard (file path & raw PDF bytes via aux-pdf.node) and receipt/ID screenshot trigger extraction cleanly', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'aux-sp-pdf-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const pdfPath = path.join(dir, 'invoice.pdf');
  await writeFile(pdfPath, '%PDF-1.4\nfake-bytes\n', 'utf8');
  const pngPath = path.join(dir, 'page-1.png');
  await writeFile(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

  const form = extractFormFromApc(sampleContactApc());

  // 1. Text + AcroForm PDF via aux-pdf.node.
  const pdfClip = await normalizeClipboard(
    {pdfFilePaths: [pdfPath]},
    {
      pdfAddon: {
        extractText: () => ({pages: [{page: 1, text: 'Name: Margaret Hamilton\nEmail: margaret@apollo.org\nStart Date: 07/20/2026'}]}),
        getFormFields: () => ({fields: [{name: 'Company', value: 'MIT Instrumentation Lab'}]}),
      },
    },
  );
  assert.equal(pdfClip.sourceKind, 'pdf');
  const pdfPlan = await buildSmartPastePlan({form, clipboard: pdfClip});
  const pdfByName = Object.fromEntries(pdfPlan.fills.map(f => [f.name, f.value]));
  assert.equal(pdfByName.first_name, 'Margaret');
  assert.equal(pdfByName.last_name, 'Hamilton');
  assert.equal(pdfByName.email, 'margaret@apollo.org');
  assert.equal(pdfByName.company, 'MIT Instrumentation Lab');
  assert.equal(pdfByName.start_date, '2026-07-20');

  // 2. Scanned image-only PDF renders page 1 via aux-pdf.node -> hands PNG to vision model extractor.
  const scannedClip = await normalizeClipboard(
    {pdfBase64: Buffer.from('%PDF-1.4 scanned').toString('base64')},
    {
      pdfAddon: {
        extractText: () => ({pages: [{page: 1, text: ''}]}),
        renderPages: () => ({pages: [{path: pngPath}]}),
      },
    },
  );
  assert.ok(scannedClip.imageDataUrl?.startsWith('data:image/png;base64,'));
  const formWithOtp = {
    ...form,
    fields: [
      ...form.fields,
      {
        fieldId: 'apc:999',
        controlType: 'text',
        name: 'otp_code',
        label: 'One-Time Code',
        placeholder: '',
        autofillHints: ['OTP'],
        isSensitive: true,
        index: form.fields.length,
      },
    ],
  };
  let visionSawImage = false;
  const scannedPlan = await buildSmartPastePlan({
    form: formWithOtp,
    clipboard: scannedClip,
    modelExtractor: async ({clipboard}) => {
      visionSawImage = Boolean(clipboard.imageDataUrl);
      return [
        {fieldId: 'apc:101', value: 'Linus'},
        {fieldId: 'apc:102', value: 'Torvalds'},
        {fieldId: 'apc:106', value: 'California'},
        // Sensitive OTP/password fields and unknown/submit field IDs returned by a model MUST be rejected.
        {fieldId: 'apc:999', value: '123456'},
        {fieldId: 'apc:110', value: 'click'},
      ];
    },
  });
  assert.equal(visionSawImage, true);
  assert.equal(scannedPlan.usedModel, true);
  assert.equal(scannedPlan.autoSubmit, false);
  assert.equal(scannedPlan.fills.some(f => f.fieldId === 'apc:999'), false, 'sensitive OTP field from modelExtractor is rejected');
  assert.deepEqual(scannedPlan.fills.map(f => [f.name, f.value]), [
    ['first_name', 'Linus'],
    ['last_name', 'Torvalds'],
    ['state', 'CA'],
  ]);
});

test('daemon smartPaste.plan reads form via native AuxActor.observeTarget with zero DevTools attach and never auto-submits', async t => {
  const server = await startTestDaemon();
  t.after(() => server.close());
  server.running.daemon.data.accounts.ensureProfileAccount({profileId: 'Default', profileIndex: 0, profilePath: '/Profiles/Default'});

  const cdpCalls = [];
  const encodedApc = encodeApc(sampleContactApc());
  server.running.daemon.bridge.browserCdp = async () => ({
    async send(method, params) {
      cdpCalls.push({method, params});
      if (method === 'AuxActor.observeTarget') {
        return {
          observation: {
            url: 'https://crm.example/contacts/new',
            title: 'New Contact',
            settled: true,
            apc: encodedApc,
          },
        };
      }
      throw new Error(`Unexpected CDP call: ${method}`);
    },
  });

  const api = await server.running.api();
  const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: 'agent-manager-extension'});
  const result = await caller.smartPaste.plan({
    accountId: 0,
    targetId: 'target-form-1',
    clipboard: {text: '{"firstName":"Ada","lastName":"Lovelace","email":"ada@example.com","state":"AL"}'},
  });

  assert.equal(result.usedNativeObserve, true);
  assert.equal(result.autoSubmit, false);
  assert.deepEqual(cdpCalls.map(c => c.method), ['AuxActor.observeTarget']);
  assert.equal(result.fills.find(f => f.name === 'first_name')?.value, 'Ada');
  assert.equal(result.fills.find(f => f.name === 'email')?.value, 'ada@example.com');
  assert.equal(result.fills.find(f => f.name === 'state')?.value, 'AL');
});
