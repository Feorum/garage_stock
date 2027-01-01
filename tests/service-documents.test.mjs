import test from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import { vite } from './app-modules.mjs';

const load = name => vite.ssrLoadModule('/src/service-documents/' + name + '.ts');
const { customOrder, standardOrder, customerQuote } = await load('order');
const { initialDraft, calculate, validateDocument, reviewKey, reconciliation } = await load('model');
const { makeDocument } = await load('export');
const { profileFields, writeProfile, workshopFields, blankProfile } = await load('profiles');
const { workshopDay } = await vite.ssrLoadModule('/src/workspace-types.ts');
const shop = {
  name: 'СТО «Тест»', fullName: 'Учебная мастерская', address: 'Город, дом 1', site: 'Цех 2', city: 'Город',
  taxId: '000000001', account: 'SHOP-ACCOUNT', bic: 'TEST', bank: 'Демо Банк', bankAddress: 'Город, дом 2',
  phone: 'TEST-PHONE', email: 'test@example.invalid', title: 'директора', representative: 'Тестового Т. Т.',
  basis: 'Устава', signature: 'Т. Т. Тестовый',
};
const person = { ...blankProfile, name: 'Клиент <Тест> & Ко', signature: 'Клиент Т. Т.', address: 'Демо, 2' };
const company = { ...person, kind: 'company', name: 'Фирма', unp: '000000002', postal: 'а/я 1',
  representative: 'директора Образца', basis: 'Доверенности' };
const once = { passport: 'PRIVATE-PASSPORT', personalId: 'PRIVATE-ID', bankLines: 'PRIVATE-ACCOUNT-1\nPRIVATE-ACCOUNT-2' };
const services = [
  { id: 'a', work_name: 'Покрытие & защита', work_code: 'W01', status: 'completed', instructions: 'PRIVATE-NOTE' },
  { id: 'b', work_name: 'Тонировка (5%,15%)', work_code: 'W19', options: { tint_percent: 5 }, status: 'completed' },
  { id: 'c', work_name: 'REMOVED', work_code: 'W02', status: 'cancelled' },
  { id: 'd', work_name: 'INTERNAL', work_code: 'OPS_PREP', status: 'completed' },
];
const order = { id: 'visit', vehicle: 'S50', vehicle_group_code: 'VG02', status: 'closed', version: 3,
  vin: 'SYNTH000000000001', tasks: services, manager_comment: 'PRIVATE-MANAGER' };
const prices = { tasks: [{ task_id: 'b', effective_kopeks: 0, listed_kopeks: 100 },
  { task_id: 'a', effective_kopeks: 72121, payout: { name: 'PRIVATE-PAY' }, private_comment: 'PRIVATE-COMMENT' }],
  commercial: { agreed_total_kopeks: 72121, internal_total_kopeks: 98765 } };
const source = standardOrder(order, prices);
function data(kind, profile = person, docOrder = source) {
  const draft = initialDraft(docOrder, kind, '2026-12-26');
  if (kind === 'invoice') draft.number = '11/12';
  return { order: docOrder, profile, workshop: shop, once, draft };
}
function approve(input) {
  input.draft.confirmed = true;
  input.draft.reviewed = reviewKey(input.order, input.draft);
}
async function contents(input) {
  const { bytes, filename } = await makeDocument(input);
  const zip = await JSZip.loadAsync(bytes, { checkCRC32: true });
  const excel = filename.endsWith('.xlsx');
  const xml = await zip.file(excel ? 'xl/worksheets/sheet1.xml' : 'word/document.xml').async('string');
  assert.doesNotMatch(Object.keys(zip.files).join(','), /customXml|external|embeddings|vbaProject|printerSettings/);
  const properties = Object.keys(zip.files).filter(key => key.startsWith('docProps/') && !zip.files[key].dir);
  assert.deepEqual(properties, excel ? ['docProps/app.xml'] : []);
  if (excel) assert.match(await zip.file(properties[0]).async('string'),
    /^<\?xml [^>]+><Properties xmlns="[^"]+"><Application>Microsoft Excel template · Garage<\/Application><\/Properties>$/);
  const all = (await Promise.all(Object.values(zip.files).map(entry => entry.async('string')))).join('');
  assert.doesNotMatch(all, /TargetMode="External"|PRIVATE-(NOTE|PAY|COMMENT|MANAGER)|REMOVED|INTERNAL|98765/);
  assert.doesNotMatch(filename, /[<>:"/\\|?*]|PRIVATE-|SYNTH/);
  // Word may split a line into several text runs with different formatting.
  const text = xml.replaceAll('</w:p>', '\n').replace(/<[^>]+>/g, '');
  return { xml, all, filename, text, zip };
}

test('profiles and documents use separate field lists, even on an accidental spread', async () => {
  const calls = [];
  const client = { rpc(name, args) { calls.push({ name, args }); return { data: 2 }; } };
  const full = { ...company, ...once, kind: 'person', account: 'PRIVATE-ACCOUNT', note: 'PRIVATE-NOTE' };
  const profile = profileFields(full);
  assert.deepEqual(profile, { ...person, name: company.name });
  await writeProfile(client, { id: 'fixture', version: 1, profile: full, ...once });
  assert.deepEqual(calls, [{ name: 'garage_save_document_client', args: {
    p_id: 'fixture', p_expected_version: 1, p_profile: profile,
  } }]);
  assert.deepEqual(workshopFields(shop), shop);
  for (const bad of [null, {}, { ...shop, account: null }, { ...shop, ...once }, { ...shop, bic: 'x\ny' }]) {
    assert.throws(() => workshopFields(bad));
  }
  assert.equal(workshopDay('2026-12-31T21:30:00Z'), '2027-01-01');
});

test('the two contracts retain their own expiry terms and never mix one-use fields', async () => {
  const individual = data('contract');
  const corporate = data('contract', company);
  const first = await contents(individual);
  const second = await contents(corporate);
  assert.equal(first.filename, 'Договор № 26-12-26 от 26.12.2026.docx');
  assert.match(first.xml, /Клиент &lt;Тест&gt; &amp; Ко/);
  assert.match(first.xml, /Паспорт: PRIVATE-PASSPORT/);
  assert.match(first.xml, /Инд\. Номер: PRIVATE-ID/);
  assert.match(first.text, /31 декабря 2026 г\./);
  assert.doesNotMatch(first.all, /автоматически продлевается|PRIVATE-ACCOUNT/);
  assert.match(second.xml, /автоматически продлевается/);
  assert.match(second.xml, /директора Образца, действующего на основании Доверенности/);
  assert.match(second.xml, /PRIVATE-ACCOUNT-1[\s\S]+PRIVATE-ACCOUNT-2/);
  assert.doesNotMatch(second.all, /PRIVATE-PASSPORT|PRIVATE-ID/);
  for (const out of [first, second]) {
    for (const key of ['name','fullName','city','address','taxId','account','bic','bank','bankAddress',
      'phone','email','title','representative','basis','signature']) assert.ok(out.xml.includes(shop[key]), key);
    assert.match(out.xml, /100%/);
    assert.match(out.xml, /7\. ЮРИДИЧЕСКИЕ АДРЕСА СТОРОН/);
  }
  await assert.rejects(makeDocument({ ...individual, once: { ...once, passport: '' } }), /паспорт/);
  await assert.rejects(makeDocument({ ...individual, once: { ...once, personalId: '' } }), /личный номер/);
  await assert.rejects(makeDocument({ ...corporate, once: { ...once, bankLines: ' ' } }), /банковские/);
  individual.draft.endDate = '2026-02-29';
  assert.throws(() => validateDocument(individual), /даты/);
});

test('invoice uses effective customer prices keyed by task and carries the correct BYN wording', async () => {
  const input = data('invoice', company);
  input.draft.plate = 'TEST-0';
  assert.equal(input.draft.vehicle, 'BELGEE S50');
  assert.deepEqual(input.draft.works.map(w => w.price), ['721,21', '0,00']);
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE|REMOVED|INTERNAL/);
  const { all, xml, text } = await contents(input);
  assert.match(text, /Счет № 11\/12/);
  assert.match(xml, /гос. номер: TEST-0/);
  assert.match(xml, /Тонировка · 5%/);
  assert.match(text, /Семьсот двадцать один белорусский рубль, 21 копейка без НДС/);
  assert.match(xml, /ИТОГО: 721,21\sBYN/);
  assert.match(xml, /0,00\sBYN/);
  assert.doesNotMatch(all, /PRIVATE-|15%|SYNTH/);
  input.draft.combineInvoice = true;
  const combined = (await contents(input)).text;
  assert.equal(combined.match(/на автомобиле/g).length, 1);
  assert.match(combined, /Покрытие &amp; защита, Тонировка · 5% на автомобиле BELGEE S50/);
  assert.match(combined, /ИТОГО: 721,21\sBYN/);
  input.draft.works[0].price = '721,20';
  input.draft.confirmed = true;
  await assert.rejects(makeDocument(input), /Сверьте итог/);
  input.draft.works[0].price = '721,21';
  input.draft.number = 'x\u0001';
  await assert.rejects(makeDocument(input), /символы/);
});

test('work order separates both kinds of materials, rounds half a kopek and requires a review for added cost', async () => {
  const input = data('workOrder');
  const d = input.draft;
  d.works[0].count = '4';
  d.supplies.push({ name: 'Плёнка', unit: 'м²', count: '1,5', price: '10,01' });
  d.parts.push({ name: '=2+2', unit: 'шт.', count: '2', condition: 'Новые' });
  assert.equal(calculate(d).supplyKopeks, 1502);
  assert.equal(reconciliation(source, d, calculate(d)).delta, 1502);
  await assert.rejects(makeDocument(input), /подтвердите разницу/);
  d.works[0].price = '706,19';
  await assert.rejects(makeDocument(input), /Подтвердите/);
  approve(input);
  const { all, xml } = await contents(input);
  assert.doesNotMatch(all, /PRIVATE-|SHOP-ACCOUNT|Контроль качества/);
  assert.match(xml, /r="BB21"[^>]+ t="inlineStr"[^]+?SYNTH000000000001/);
  assert.match(xml, /r="BR33"[^>]*><f>IF\(AND\(COUNT\(BR27:BR32\)[^<]+SUMPRODUCT\(--\(E27:E32&lt;&gt;""\),--ISNUMBER\(BR27:BR32\)\)[^<]+,"Уточнить"\)<\/f><v>706\.19<\/v>/);
  assert.match(xml, /r="BR39"[^>]*><f>[^<]*AO39\*BA39[^<]*<\/f><v>15.02<\/v>/);
  assert.match(xml, /r="BD55"[^>]*><f>W55<\/f><v>721.21<\/v>/);
  assert.match(xml, /r="E47"[^>]* t="inlineStr"><is><t[^>]*>=2\+2</);
  assert.doesNotMatch(xml, /<f>.*?=2\+2<\/f>/);
  assert.match(xml, /Семьсот двадцать один белорусский рубль, 21 копейка/);
  d.supplies[0].price = '';
  await assert.rejects(makeDocument(input), /цены/);
  d.supplies[0].price = d.supplies[0].count = '9999999999,99';
  assert.throws(() => calculate(d), /превышает/);
});

test('an unfinished visit cannot transfer the whole manual quote to completed work', async () => {
  const partial = standardOrder({ ...order, status: 'published', tasks: [services[0], { ...services[1], status: 'pending' }] },
    { commercial: { agreed_total_kopeks: 70000 }, tasks: [{ task_id: 'a', effective_kopeks: null, catalogue_kopeks: 20000 }] });
  const partialQuote = customerQuote(partial, 'workOrder');
  assert.deepEqual(partialQuote, { partial: true, target: null, grouped: false,
    lines: [{ name: services[0].work_name, count: '1', price: '' }] });
  assert.deepEqual(customerQuote(partial, 'invoice').lines, partialQuote.lines);
  const invoice = customerQuote(partial, 'invoice', true);
  assert.equal(invoice.grouped, true);
  assert.equal(invoice.lines[0].price, '700,00');
  const input = data('workOrder', person, partial);
  await assert.rejects(makeDocument(input), /цены/);
  input.draft.works[0].price = '250,12';
  await assert.rejects(makeDocument(input), /подтвердите разницу/);
  approve(input);
  const { xml } = await contents(input);
  assert.match(xml, /<f>W55<\/f><v>250.12<\/v>/);
  assert.doesNotMatch(xml, /Тонировка|<v>700<\/v>/);
});

test('custom orders omit internal steps and unreviewed private text and expand all Excel regions', async () => {
  const custom = { id: 'custom', version: 1, vehicle: 'TEST ZX', services: 'PRIVATE-NOTE', status: 'closed',
    customer_kopeks: 1200, customer_price_mode: 'works',
    works: [{ kind: 'heat', name: 'INTERNAL' }, ...Array.from({ length: 12 }, (_, i) =>
      ({ kind: 'work', name: 'Услуга ' + (i + 1), id: 'w' + i, price_kopeks: 100 }))] };
  const selected = customOrder(custom);
  assert.equal(selected.jobs.length, 12);
  assert.doesNotMatch(JSON.stringify(selected), /INTERNAL|PRIVATE/);
  assert.equal(customerQuote(customOrder({ ...custom, status: 'open' }), 'workOrder').lines.length, 0);
  const input = data('workOrder', person, selected);
  const d = input.draft;
  d.vin = 'SYNTH000000000003';
  d.inspected = true;
  for (let i = 0; i < 4; ++i) {
    d.supplies.push({ name: 'Материал ' + i, count: '1', unit: 'м', price: '0,00' });
    d.parts.push({ name: 'Деталь ' + i, count: '1', unit: 'шт.', condition: 'Новая' });
  }
  approve(input);
  const { xml, all } = await contents(input);
  assert.match(xml, /Услуга 12/);
  assert.match(xml, /SUM\(BR27:BR38\)/);
  assert.match(xml, /SUM\(BR45:BR48\)/);
  assert.match(xml, /<f>W63<\/f><v>12<\/v>/);
  assert.match(xml, /Контроль качества/);
  assert.match(all, /\$CY\$74/);
  assert.match(xml, /Деталь 3/);
});

test('a private service note cannot stand in for customer work on a calculated-price order', async () => {
  const empty = { id: 'custom', version: 1, vehicle: 'Model T', status: 'closed', services: 'PRIVATE-NOTE',
    customer_price_mode: 'works', works: [{ kind: 'heat', name: 'INTERNAL' }], customer_kopeks: null };
  for (const kind of ['invoice', 'workOrder']) {
    const input = data(kind, person, customOrder(empty));
    assert.deepEqual(input.draft.works, []);
    input.draft.vin = 'SYNTH000000000003';
    input.draft.works = [{ name: 'Подставленная строка', count: '1', price: '900' }];
    approve(input);
    await assert.rejects(makeDocument(input), /нет подходящих работ/);
  }
  const older = customOrder({ ...empty, customer_price_mode: 'manual', customer_kopeks: 10000 });
  assert.deepEqual(customerQuote(older, 'workOrder').lines, [{ name: '', count: '1', price: '100,00' }]);
});

test('common pasted identifiers fail before RPC without blocking a legitimate bank as a client', async () => {
  const { writeWorkshop } = await load('profiles');
  let calls = 0;
  const client = { rpc() { ++calls; return { data: 1 }; } };
  for (const address of ['Паспорт: EXAMPLE', 'BY00 TEST 0000 0000 0000 0000 0000', 'Р/с 123', 'XX0000000',
    'Личный номер: SYNTHETIC', '0000000A000BB0', 'Улица, 1, БИК: TEST', 'Адрес;БИК: TEST', 'Адрес (БИК) TEST']) {
    assert.throws(() => writeProfile(client, { id: 's', version: 0, profile: { ...company, address } }),
      e => e.code === 'PRIVATE_INPUT');
    assert.throws(() => writeWorkshop(client, 0, { ...shop, address }), e => e.code === 'PRIVATE_INPUT');
  }
  assert.throws(() => writeWorkshop(client, 0, { ...shop, bankAddress: 'Паспорт: EXAMPLE' }), e => e.code === 'PRIVATE_INPUT');
  assert.equal(calls, 0);
  await writeProfile(client, { id: 's', version: 0, profile: { ...company, name: 'Банк Тест' } });
  assert.equal(calls, 1);
  await writeWorkshop(client, 0, { ...shop, account: 'BY00 TEST 0000 0000 0000 0000 0000' });
  assert.equal(calls, 2);
});

test('partial work never inherits an unsafe price and always requires explicit review of the edited amount', async () => {
  for (const remainder of [null, 10000, 0]) {
    const current = standardOrder({ ...order, status: 'published',
      tasks: [services[0], { ...services[1], status: 'pending' }] }, {
      commercial: { agreed_total_kopeks: 70000 },
      tasks: [{ task_id: 'a', effective_kopeks: null }, { task_id: 'b', effective_kopeks: remainder }],
    });
    const input = data('workOrder', person, current);
    assert.equal(input.draft.works[0].price, '');
    input.draft.works[0].price = '900';
    await assert.rejects(makeDocument(input), /подтвердите разницу/);
    assert.equal(reconciliation(current, input.draft, calculate(input.draft)).delta, 20000);
    approve(input);
    assert.match((await contents(input)).xml, /<f>W55<\/f><v>900<\/v>/);
    input.draft.works[0].price = '700';
    await assert.rejects(makeDocument(input), /Подтвердите/);
    input.draft.works[0].price = '600';
    approve(input);
    assert.match((await contents(input)).xml, /<f>W55<\/f><v>600<\/v>/);
  }
});

test('custom manual unknown is not the sum of list prices and cannot become a free job implicitly', async () => {
  const unknown = customOrder({ id: 'custom', version: 1, vehicle: 'Model T', status: 'closed',
    customer_kopeks: null, customer_price_mode: 'manual', works: [{ kind: 'work', name: 'Ремонт', price_kopeks: 12500 }] });
  const input = data('invoice', person, unknown);
  assert.equal(input.draft.works[0].price, '');
  assert.equal(customerQuote(unknown, 'invoice').target, null);
  await assert.rejects(makeDocument(input), /цены/);
  input.draft.works[0].price = '105';
  await assert.rejects(makeDocument(input), /Подтвердите/);
  approve(input);
  assert.match((await contents(input)).xml, /ИТОГО: 105,00/);
});

test('contracts check that the saved visit still exists without loading prices', async () => {
  const { orderStillCurrent } = await load('order');
  const standard = { rpc(name) { assert.equal(name, 'garage_list_orders'); return { data: [{ ...order, status: 'cancelled' }] }; } };
  const custom = { rpc(name) { assert.equal(name, 'garage_custom_orders'); return { data: null }; } };
  assert.equal(await orderStillCurrent(standard, source, 'contract'), false);
  assert.equal(await orderStillCurrent(custom, { ...source, custom: true }, 'contract'), false);
});

test('known allocations must reconcile even under a negotiated price', async () => {
  const mismatch = standardOrder(order, { ...prices, commercial: { agreed_total_kopeks: 72120 } });
  assert.equal(customerQuote(mismatch, 'invoice').grouped, false);
  await assert.rejects(makeDocument(data('invoice', person, mismatch)), /Сверьте итог/);
});

test('new customer documents show the agreed charge as part of the price', async () => {
  const created = { ...order, tasks: [services[0]], owner_creation: { customer_id: 'linked-customer' } };
  const amount = { effective_total_kopeks: 10000, effective_tax_kopeks: 2000, effective_gross_kopeks: 12000,
    tasks: [{ task_id: 'a', effective_kopeks: 10000, effective_tax_kopeks: 2000, effective_gross_kopeks: 12000 }] };
  const quote = standardOrder(created, amount);
  assert.equal(quote.customerId, 'linked-customer');
  const invoice = await contents(data('invoice', person, quote));
  assert.match(invoice.text, /ИТОГО: 120,00/);
  assert.match(invoice.text, /надбавка 20,00 BYN/);
  const sheet = await contents(data('workOrder', person, quote));
  assert.match(sheet.xml, /включая надбавку 20,00 BYN/);
  const greyQuote = standardOrder(created, { ...amount, effective_tax_kopeks: 0, effective_gross_kopeks: 10000,
    tasks: [{ ...amount.tasks[0], effective_tax_kopeks: 0, effective_gross_kopeks: 10000 }] });
  assert.doesNotMatch((await contents(data('invoice', person, greyQuote))).text, /надбавка/);
});

test('completed work documents retain a known charge while a planned service is unpriced', async () => {
  const partial = standardOrder({ ...order, status: 'published', owner_creation: { customer_id: 'linked-customer' },
    tasks: [services[0], { ...services[1], status: 'pending' }] },
  { effective_gross_kopeks: null, effective_tax_kopeks: null, tasks: [
    { task_id: 'a', effective_kopeks: 10000, effective_tax_kopeks: 2000, effective_gross_kopeks: 12000 },
    { task_id: 'b', effective_kopeks: null, effective_tax_kopeks: null, effective_gross_kopeks: null },
  ] });
  const invoiceInput = data('invoice', person, partial);
  approve(invoiceInput);
  const invoice = await contents(invoiceInput);
  assert.match(invoice.text, /ИТОГО: 120,00/);
  assert.match(invoice.text, /надбавка 20,00 BYN/);
  const sheetInput = data('workOrder', person, partial);
  approve(sheetInput);
  const sheet = await contents(sheetInput);
  assert.match(sheet.xml, /включая надбавку 20,00 BYN/);
});

test('confirmation binds the current amount, quantity, order of rows, and added/removed work', async () => {
  const x = data('invoice');
  const change = () => reconciliation(source, x.draft, calculate(x.draft));
  x.draft.works[0].price = '721,20';
  assert.equal(change().delta, -1);
  await assert.rejects(makeDocument(x), /подтвердите разницу/);
  approve(x);
  assert.match((await contents(x)).xml, /ИТОГО: 721,20/);
  x.draft.works[0].count = '2';
  assert.equal(change().delta, 72119);
  await assert.rejects(makeDocument(x), /подтвердите разницу/);
  x.draft.works.unshift({ name: 'Дополнительная позиция', price: '2,45', count: '1' });
  assert.equal(change().delta, 72364);
  approve(x);
  x.draft.works.reverse();
  await assert.rejects(makeDocument(x), /подтвердите разницу/);
  x.draft.works.splice(1,1);
  assert.equal(change().delta, -71876);
  approve(x);
  const { xml } = await contents(x);
  assert.match(xml, /ИТОГО: 2,45/);
  assert.doesNotMatch(xml, /Покрытие/);
  assert.equal(source.jobs[0].kopeks, 72121);
  const unknown = { ...source, total: null, manual: false, jobs: [source.jobs[0], { ...source.jobs[1], kopeks: null }] };
  const doc = data('invoice', person, unknown);
  doc.draft.works.pop();
  approve(doc);
  await assert.rejects(makeDocument(doc), /неизвестна/);
});

test('saved drafts are scoped, allow incomplete fields and cannot include one-use or review data', async () => {
  const { draftPayload, saveDraft, restore } = await load('drafts');
  const { baseTemplate } = await load('document-text');
  const ctx = { order: source, kind: 'workOrder', customer: { id: 'c', version: 3, profile: person }, workshop: { version: 4, details: shop } };
  const d = data('workOrder');
  const values = { draft: { ...d.draft, ...once, inspected: true, confirmed: true, reviewed: 'PRIVATE', mileage: '31000' },
    template: { version: 0, body: baseTemplate('person') }, once,
    workshop: { ...shop, site: 'Цех 5' }, customer: { ...person, name: 'Другое имя', ...once } };
  values.draft.works[0].price = '';
  values.draft.works[1].account = 'PRIVATE-ACCOUNT';
  values.draft.supplies = [{ name: 'Материал', unit: 'м', count: '0,5', price: '1,21', passport: 'PRIVATE' }];
  const stamp = 'a'.repeat(64);
  const payload = draftPayload(ctx,values,stamp);
  assert.doesNotMatch(JSON.stringify(payload), /PRIVATE|reviewed|inspected|confirmed|passport|bankLines|personalId|SHOP-ACCOUNT/);
  assert.deepEqual(payload.customer, { name: 'Другое имя' });
  assert.deepEqual(payload.shop, { site: 'Цех 5' });
  assert.deepEqual(payload.works.map(t=>t.kopeks), [null,0]);
  assert.equal(payload.supplies[0].kopeks,121);
  const restored = restore(ctx, { version: 1, payload, pinned: null, latest: null });
  assert.equal(restored.draft.mileage, '31000');
  assert.equal(restored.draft.inspected, false);
  assert.equal(restored.draft.confirmed, false);
  assert.equal(restored.draft.works[0].price, '');
  assert.equal(restored.workshop.site, 'Цех 5');
  let calls = 0;
  const client = { rpc(name,args) {
    ++calls;
    assert.equal(name,'garage_save_document_draft');
    assert.deepEqual(args,{ p_order_id:'visit',p_custom:false,p_id:'c',p_kind:'workOrder',p_expected_version:1,p_payload:payload });
    return {data:2};
  }};
  await saveDraft(client,ctx,values,stamp,1);
  for (const text of ['Паспорт EXAMPLE','BY00 TEST 0000 0000 0000 0000 0000','БИК: DEMO','0000000A000BB0']) {
    values.draft.works[0].name=text;
    await assert.rejects(saveDraft(client,ctx,values,stamp,2),/банковские/);
  }
  assert.equal(calls,1);
});

test('template revisions have dynamic dates and parties, plain-text substitutions, and pinned earlier drafts', async () => {
  const { baseTemplate, contractText, templateFields } = await load('document-text');
  const { saveTemplate, restore, draftPayload } = await load('drafts');
  for (const party of [person,company]) {
    const original = baseTemplate(party.kind);
    const revised = { ...original, terms:original.terms.replace('ремонт и обслуживание автомобилей','работы по заявке с защитой <А> & Б') };
    const x = { ...data('contract', { ...party, name:'Клиент {Срок}' }), template: revised };
    x.draft.endDate='2028-07-14';
    x.draft.number='ABC-9';
    const { xml } = await contents(x);
    assert.match(xml,/14 июля 2028/);
    assert.match(xml,/Клиент \{Срок\}/);
    assert.match(xml,/ABC-9/);
    assert.match(xml,/с защитой &lt;А&gt; &amp; Б/);
    assert.doesNotMatch(xml,/ремонт и обслуживание автомобилей/);
    const content = contractText(x);
    assert.equal(content.terms.find(row=>row.pieces[0].value.startsWith('6.1')).pieces[1].value, '14 июля 2028 г.');
    assert.throws(()=>templateFields({ ...original, opening:'{Заказчик}' },party.kind),/переменной/);
    assert.throws(()=>templateFields({ ...original, terms:'{Срок}{Срок}' },party.kind),/переменной/);
    let count=0;
    const client = { rpc(name,args) { ++count; assert.deepEqual(args.p_payload,revised); return { data:1 }; }};
    const current=await saveTemplate(client,party.kind,0,{...revised, ...once});
    for (const field of ['title','opening','terms']) {
      for (const value of ['Паспорт: EXAMPLE','БИК: TEST','0000000A000BB0','BY00 TEST 0000 0000 0000 0000 0000']) {
        await assert.rejects(saveTemplate(client,party.kind,1,{...revised,[field]:revised[field]+' '+value}),/реквизиты/);
      }
    }
    assert.equal(count,1);
    const ctx = { kind:'contract', order:source, customer:{ profile:party,version:1 }, workshop:{details:shop,version:1} };
    const blank={ version:0, payload:null, latest:current, pinned:null };
    const values=restore(ctx,blank);
    assert.equal(values.template.version,1);
    const payload=draftPayload(ctx,values,'b'.repeat(64));
    const later={version:2,body:original};
    assert.deepEqual(restore(ctx,{version:1,payload,latest:later,pinned:current}).template,current);
    assert.deepEqual(restore(ctx,{...blank,latest:later}).template,later);
  }
});

test('revision zero is immutable for saved contracts, including the original expiry clauses', async () => {
  const { createHash } = await import('node:crypto');
  const { baseTemplate } = await load('document-text');
  assert.deepEqual(['person','company'].map(kind => createHash('sha256').update(JSON.stringify(baseTemplate(kind))).digest('hex')), [
    '78405e13da35d182d8557f3fe2f6f174bd808870405b350fed5eee1875c1ff2d',
    '3749035df739bb2a121b97bde50cd2426598b0b432cb626153ec6d64eb17fe03',
  ]);
});

test('sensitive overrides, required workshop details and simultaneous access failures', async () => {
  for (const [kind, field] of [['invoice','account'],['invoice','bic'],['contract','representative'],['contract','fullName'],['workOrder','site']]) {
    const doc = data(kind);
    doc.workshop = { ...shop, [field]: ' ' };
    await assert.rejects(makeDocument(doc), /мастерской/);
  }
  const { orderStillCurrent, checkedReads } = await load('order');
  const client = { rpc(name) { return name === 'garage_list_orders'
    ? Promise.resolve({error:{code:'NETWORK'}}) : Promise.resolve({error:{code:'42501'}}); } };
  await assert.rejects(checkedReads([Promise.reject({code:'NETWORK'}),orderStillCurrent(client,source,'invoice')]),
    err => err.code === '42501');
  const stalled = new Promise(() => {});
  const denial = checkedReads([stalled,Promise.reject({code:'42501'})]).catch(err => err.code);
  assert.equal(await Promise.race([denial, new Promise(resolve => setImmediate(() => resolve('blocked')))]), '42501');
});

test('printed multiline jobs use Word breaks and sufficient Excel row height', async () => {
  for (const kind of ['invoice', 'workOrder']) {
    const input = data(kind);
    input.draft.works[0].name='Часть 1\nЧасть 2\nЧасть 3';
    approve(input);
    const { xml } = await contents(input);
    if (kind === 'workOrder') assert.match(xml, /<row r="27" ht="46"/);
    else assert.match(xml, /Часть 1<\/w:t><w:br\/><w:t xml:space="preserve">Часть 2/);
  }
});

test('live refresh keeps manual document edits, updates untouched fields and invalidates confirmation', async () => {
  const { refreshValues, restore } = await load('drafts');
  const ctx = { order: source, kind: 'workOrder', customer: { id: 'one', version: 1, profile: person }, workshop: { version: 1, details: shop } };
  const editor = {version:0,payload:null,pinned:null,latest:null};
  const current = restore(ctx,editor);
  current.draft.works.push({ name:'Новая работа',price:'12,01',count:'1' });
  current.draft.brand='Другая марка';
  current.draft.confirmed = true;
  current.draft.inspected = true;
  current.customer.name='Правка';
  const next = { ...ctx, order:{...source,vin:'SYNTH000000000022',brand:'Обновление'},
    customer:{...ctx.customer, version:2, profile:{...person,address:'Другой адрес'}},
    workshop:{version:2,details:{...shop,site:'Мастерская 3'}} };
  const updated=refreshValues(ctx,next,current,editor);
  assert.equal(updated.customer.name,'Правка');
  assert.equal(updated.customer.address,'Другой адрес');
  assert.equal(updated.workshop.site,'Мастерская 3');
  assert.equal(updated.draft.vin,next.order.vin);
  assert.equal(updated.draft.brand,'Другая марка');
  assert.equal(updated.draft.works.at(-1).name,'Новая работа');
  assert.equal(updated.draft.confirmed,false);
  assert.equal(updated.draft.inspected,false);
});

test('Word forms keep the original page, tabs, outline, column grid and row prototypes', async () => {
  const { baseTemplate } = await load('document-text');
  for (const profile of [person, company]) {
    const input = data('contract', profile);
    if (profile.kind === 'company') input.once = { ...once, bankLines: Array.from({ length: 8 }, (_, i) => 'Строка ' + i).join('\n') };
    const { xml, zip, all } = await contents(input);
    assert.equal((xml.match(/<w:p>/g) ?? []).length, profile.kind === 'company' ? 60 : 51);
    assert.equal((xml.match(/<w:numPr>/g) ?? []).length, 6);
    assert.equal((xml.match(/<w:tab\/>/g) ?? []).length, 20);
    assert.ok(zip.file('word/numbering.xml') && zip.file('word/settings.xml') && zip.file('word/fontTable.xml'));
    assert.match(xml, /<w:pgSz w:w="11906" w:h="16838"/);
    assert.match(xml, /<w:pgMar w:top="567" w:right="567" w:bottom="142" w:left="851"/);
    assert.match(xml, /<w:tblInd w:w="-180"/);
    assert.match(xml, /<w:trHeight w:val="3711"/);
    assert.deepEqual([...xml.matchAll(/<w:gridCol w:w="(\d+)"/g)].map(m => Number(m[1])), [5425, 4907]);
    assert.doesNotMatch(all, /w:author=|<w:del>|<w:ins>|w:rsid|<w:instrText|<w:fldSimple|<w:hyperlink|<w:embed/);
    const original = baseTemplate(profile.kind);
    const expanded = await contents({ ...input, template: { ...original, terms: original.terms + '\nДополнительный пункт' } });
    assert.equal((expanded.xml.match(/<w:numPr>/g) ?? []).length, 6);
    assert.match(expanded.text, /Дополнительный пункт/);
    const changed = { ...original, terms: 'Вводное положение\n' + original.terms.replace('1.1.    ', '1.1а. ') };
    const revision = await contents({ ...input, template: changed });
    assert.doesNotMatch(revision.xml, /<w:numPr>/);
    assert.match(revision.text, /Вводное положение\n1\.    ПРЕДМЕТ ДОГОВОРА\n1\.1а\. Заказчик/);
  }

  const input = data('invoice');
  input.draft.combineInvoice = true;
  approve(input);
  const { xml, text, all } = await contents(input);
  assert.equal((xml.match(/<w:p>/g) ?? []).length, 40);
  assert.equal((xml.match(/<w:tab\/>/g) ?? []).length, 26);
  assert.match(xml, /<w:pgSz w:h="15840" w:w="12240"/);
  assert.match(xml, /<w:trHeight w:val="1220" w:hRule="atLeast"/);
  assert.deepEqual([...xml.matchAll(/<w:gridCol w:w="(\d+)"/g)].map(m => Number(m[1])), [603, 5042, 791, 812, 1687, 1805]);
  assert.match(text, /Испольнитель:  /);
  assert.doesNotMatch(all, /w:tblGridChange|w:author=|w:rsid|<w:hyperlink/);
  input.draft.combineInvoice = false;
  input.draft.works[0].count = '2';
  approve(input);
  const extra = await contents(input);
  assert.equal((extra.xml.match(/<w:trHeight w:val="1220"/g) ?? []).length, 2);
  assert.match(extra.text, /\n2\n0\n721,21 BYN\n1 442,42 BYN/);
});

test('Excel retains the fine grid, printing geometry, formula caches and original currency slot', async () => {
  const input = data('workOrder');
  input.draft.works[0].price = '1250';
  approve(input);
  const { xml, all, zip } = await contents(input);
  assert.match(xml, /<dimension ref="A1:CV66"/);
  assert.equal((xml.match(/<col min=/g) ?? []).length, 27);
  assert.equal((xml.match(/<row r=/g) ?? []).length, 63);
  assert.equal((xml.match(/<c r=/g) ?? []).length, 4511);
  assert.equal((xml.match(/<mergeCell ref=/g) ?? []).length, 192);
  assert.match(xml, /min="29" max="32" width="1" style="1" hidden="1"/);
  assert.match(xml, /<row r="39" ht="28.05"/);
  assert.match(xml, /<mergeCell ref="BQ55:CV57"/);
  assert.match(xml, /<mergeCell ref="A59:BI59"/);
  assert.match(xml, /<pageSetup paperSize="9" orientation="portrait"/);
  assert.match(xml, /<pageMargins left="0.23622047244094491" right="0.23622047244094491" top="0" bottom="0"/);
  assert.match(xml, /<c r="A59" [^>]+><f>[^<]+<\/f><v>Одна тысяча двести пятьдесят<\/v>/);
  assert.match(xml, /<c r="BK59" [^>]+><is><t[^>]*>руб\.<\/t>/);
  assert.match(all, /<sheet name="стр\. 1" sheetId="1".*<sheet name="Лист1" sheetId="2"/);
  assert.match(all, /'стр\. 1'!\$A\$1:\$CY\$66/);
  assert.match(all, /<cellXfs count="90">/);
  assert.doesNotMatch(all, /sharedStrings|<Author|<Company|lastModifiedBy|<absPath/);
  assert.ok(zip.file('xl/theme/theme1.xml'));
  assert.doesNotMatch(await zip.file('xl/worksheets/sheet2.xml').async('string'), /<c |<v>|<f>/);

  input.draft.works[0].price = '9999999999,99';
  approve(input);
  const max = await contents(input);
  assert.match(max.all, /shrinkToFit="1"/);
  assert.match(max.xml, /<f>W55<\/f><v>9999999999\.99<\/v>/);
  assert.match(max.xml, /99 копеек/);
  assert.match(max.xml, /<c r="BK59" s="49"\/>/);
});

test('paper layout uses print points and paginates without viewport or DOM measurements', async () => {
  const { contractPages, invoicePages } = await load('word-pages');
  const { orderPages } = await load('order-pages');
  const contract = data('contract');
  const first = contractPages(contract);
  assert.equal(first.length, 1);
  assert.deepEqual([first[0].width, first[0].height], [595.28, 841.89]);
  assert.equal(first[0].ink[0].text, 'ДОГОВОР № 26/12/26');
  assert.equal(first[0].ink[0].y, 37.7);
  const party = first[0].ink.find(line => line.text === 'ИСПОЛНИТЕЛЬ');
  assert.equal(first[0].ink.find(line => line.text === 'ЗАКАЗЧИК').y, party.y);
  assert.ok(first[0].ink.some(line => line.text.includes(once.personalId)));
  contract.profile = company;
  contract.once = { ...once, bankLines: Array.from({ length: 26 }, (_, i) => 'Разовая строка ' + i).join('\n') };
  const long = contractPages(contract);
  assert.equal(long.length, 2);
  assert.ok(long[1].ink.some(line => line.text.includes(company.signature)));
  assert.ok(long.flatMap(p => p.targets).some(t => t.field === 'document.endDate' && t.label === '31 декабря 2026 г'));
  const { baseTemplate } = await load('document-text');
  const edited = { ...baseTemplate('company'), terms: 'Срок заключения: {Срок}.' };
  const custom = contractPages({ ...contract, template: edited });
  assert.ok(custom.flatMap(p => p.targets).some(t => t.field === 'document.endDate' && t.label === '31 декабря 2026 г.'));

  const invoice = data('invoice');
  invoice.draft.works = Array.from({ length: 10 }, (_, i) => ({ name: 'Позиция ' + (i + 1), count: '1', price: '2,45' }));
  const pages = invoicePages(invoice, calculate(invoice.draft));
  assert.equal(pages.length, 2);
  assert.deepEqual([pages[0].width, pages[0].height], [612, 792]);
  assert.equal(pages.flatMap(p => p.ink).filter(line => line.text.startsWith('Позиция')).length, 10);
  assert.ok(pages[1].ink.some(line => line.text === 'ИТОГО: 24,50 BYN'));

  const order = data('workOrder');
  const paper = orderPages(order, calculate(order.draft));
  assert.equal(paper.length, 1);
  assert.ok(paper[0].ink.some(line => line.text === '721,21' && line.x > 300));
  assert.ok(paper[0].rules.some(line => line.x === 16.95));
  for (const p of [...long, ...pages, ...paper]) {
    assert.ok(p.ink.every(line => line.y > 0 && line.y <= p.height && line.x >= 0 && line.x < p.width));
  }
  for (const kind of ['invoice', 'workOrder', 'contract']) {
    await assert.rejects(makeDocument({ ...data(kind), workshop: { ...shop, taxId: 'X' } }), /УНП/);
  }
});

test('existing pinned template and price edits reopen, render and export without storing a review or one-use values', async () => {
  const { baseTemplate } = await load('document-text');
  const { contractPages } = await load('word-pages');
  const { orderPages } = await load('order-pages');
  const { draftPayload, restore } = await load('drafts');
  const current = { version: 3, body: baseTemplate('person') };
  const old = { version: 2, body: { ...current.body, terms: '1. Постоянное условие прежней редакции\nДействует до {Срок}' } };
  const stamp = 'a'.repeat(64);
  const ctx = { order: source, kind: 'contract', customer: { id: 'existing', version: 1, profile: person },
    workshop: { version: 1, details: shop } };
  const payload = {
    templateVersion: 2, source: stamp, clientVersion: 1, shopVersion: 1, customer: { name: 'Имя в документе' },
    shop: { city: 'Город в документе' }, includePlanned: false, combineInvoice: false, works: [], parts: [], supplies: [],
    fields: { date: '2026-04-04', endDate: '2026-12-31', number: '04/04' },
  };
  const saved = { source: stamp, version: 4, pinned: old, latest: current, payload };
  const previous = restore(ctx, saved);
  assert.deepEqual(draftPayload(ctx, previous, stamp), payload);
  const contract = { ...data('contract'), draft: previous.draft, profile: previous.customer,
    workshop: previous.workshop, template: previous.template.body };
  assert.ok(contractPages(contract)[0].ink.some(line => line.text.includes('прежней редакции')));
  const doc = await contents(contract);
  assert.match(doc.text, /прежней редакции/);
  assert.match(doc.text, /Имя в документе/);
  assert.doesNotMatch(doc.text, /ремонт и обслуживание автомобилей/);

  const workContext = { ...ctx, kind: 'workOrder' };
  const orderPayload = { ...payload, templateVersion: 0, shop: {}, fields: {
    number: 'Н-2', date: '2026-04-04', endDate: '2026-04-05', plate: 'TEST', brand: 'TEST', model: 'ZX',
    vin: 'SYNTH000000000003', year: '2025', mileage: '', carOwner: '', preparedBy: '',
  }, works: [{ name: 'Уточнённая работа', count: '1', kopeks: 10000 }] };
  const values = restore(workContext, { ...saved, payload: orderPayload });
  values.draft.works[0].price = '101,05';
  const revised = draftPayload(workContext, values, stamp);
  const reopened = restore(workContext, { ...saved, version: 5, payload: revised });
  assert.equal(reopened.draft.confirmed, false);
  assert.equal(reopened.draft.inspected, false);
  const input = { ...data('workOrder'), draft: reopened.draft, profile: reopened.customer, workshop: reopened.workshop };
  assert.equal(reconciliation(source, input.draft, calculate(input.draft)).delta, -62016);
  await assert.rejects(makeDocument(input), /подтвердите разницу/);
  approve(input);
  assert.ok(orderPages(input, calculate(input.draft))[0].ink.some(line => line.text === '101,05'));
  assert.match((await contents(input)).xml, /<f>W55<\/f><v>101\.05<\/v>/);
  assert.deepEqual(draftPayload(workContext, reopened, stamp), revised);
  assert.doesNotMatch(JSON.stringify(revised), /PRIVATE-|confirmed|reviewed|inspected/);
});
