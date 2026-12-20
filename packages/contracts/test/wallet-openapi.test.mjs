// 지갑 계약(S4) 검사: 세션 기준 주소(매장 ID 없음), 쓰기 = Idempotency-Key, 공통 오류, 웹 본문은 부호·예약을 받지 않는다.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import yaml from 'js-yaml';

const doc = yaml.load(readFileSync(new URL('../wallet.openapi.yaml', import.meta.url), 'utf8'));
const ops = Object.entries(doc.paths).flatMap(([path, item]) =>
  Object.entries(item).filter(([m]) => m !== 'parameters').map(([method, op]) => ({ path, method, op })));

test('지갑 주소는 세션 기준이다 — 경로·쿼리에 shopId가 없다(ADR-0009 A단계)', () => {
  for (const { path, op } of ops) {
    assert.doesNotMatch(path, /shop/i);
    assert.ok(!(op.parameters ?? []).some((p) => /shop/i.test(p.name ?? '')), path);
  }
});

test('쓰기는 Idempotency-Key를 받고, 모든 동작에 공통 오류 응답이 있다', () => {
  for (const { method, path, op } of ops) {
    const error = path.startsWith('/api/customers/') ? 'WalletReadError' : 'NegotiatedError';
    assert.equal(op.responses.default?.$ref, `#/components/responses/${error}`, `${method} ${path}`);
    if (method !== 'get') assert.ok(op.parameters.some((p) => p.$ref === '#/components/parameters/IdempotencyKey'), path);
  }
});

test('웹 기록 본문은 payment·deduct와 양수 value만 — signedDelta·예약·회차·opening_balance 없음', () => {
  const input = doc.components.schemas.WalletEntryInput;
  assert.equal(input.additionalProperties, false);
  assert.deepEqual(input.properties.label.enum, ['payment', 'deduct']);
  for (const field of ['signedDelta', 'appointmentId', 'cycleSeq', 'shopId']) assert.ok(!(field in input.properties), field);
  assert.equal(doc.components.schemas.Value.minimum, 1);
  assert.equal(doc.components.schemas.PassInput.additionalProperties, false);
});

test('응답 스키마는 모든 칸을 보낸다(값이 없으면 null)', () => {
  for (const name of ['PassSummary', 'CustomerWalletSummary', 'WalletEntry', 'CustomerWalletEntry']) {
    const schema = doc.components.schemas[name];
    assert.deepEqual(Object.keys(schema.properties).filter((k) => !schema.required.includes(k)), [], name);
  }
});

test('고객 하위 지갑 조회는 공통 응답과 경로의 고객 ID를 사용한다', () => {
  const paths = doc.paths;
  const summary = paths['/api/customers/{customerId}/wallet'].get;
  const history = paths['/api/customers/{customerId}/wallet/entries'].get;
  for (const operation of [summary, history]) {
    const reply = operation.responses['200'].content['application/json'].schema;
    const schema = reply.$ref ? doc.components.schemas[reply.$ref.split('/').at(-1)] : reply;
    assert.deepEqual(schema.required, ['success', 'data', 'error']);
    assert.equal(schema.properties.success.const, true);
  }
  assert.deepEqual(history.parameters.map(({ name }) => name), ['unitType', 'passId', 'cursor', 'limit']);
  for (const name of ['CustomerWalletSummary', 'CustomerWalletEntry']) {
    assert.ok(!('customerId' in doc.components.schemas[name].properties), name);
  }
  // 1단계 호환: wallet으로 감싸되 옛 웹이 읽는 칸(prepaidBalance·passes)을 함께 준다(2단계에서 뺀다).
  const data = doc.components.schemas.CustomerWalletSummaryResponse.properties.data;
  assert.deepEqual(data.required, ['wallet', 'prepaidBalance', 'passes']);
  assert.deepEqual([data.properties.prepaidBalance.deprecated, data.properties.passes.deprecated], [true, true]);
  assert.deepEqual(history.responses['200'].content['application/json'].schema.properties.data.required, ['walletEntries', 'nextCursor']);
});

test('옛 지갑 조회 2개는 없다 — 조회는 고객 아래 주소로만(쓰기 주소는 멱등 지문 때문에 그대로)', () => {
  assert.ok(!('/api/wallets/{customerId}' in doc.paths));
  assert.deepEqual(Object.keys(doc.paths['/api/wallet-entries']), ['post']);
  assert.deepEqual(ops.filter(({ method }) => method === 'get').map(({ path }) => path),
    ['/api/customers/{customerId}/wallet', '/api/customers/{customerId}/wallet/entries']);
  assert.ok(!('WalletSummary' in doc.components.schemas));
});

test('쓰기 2개는 주소를 그대로 두고 두 표현을 함께 적는다 — data 안은 walletEntry·pass', () => {
  const ENVELOPE = 'application/vnd.beautifulvoice.envelope+json';
  const expected = { '/api/wallet-entries': ['walletEntry', 'WalletEntryRecorded'], '/api/passes': ['pass', 'CustomerPass'] };
  for (const [path, [field, schema]] of Object.entries(expected)) {
    const { responses } = doc.paths[path].post;
    const content = responses['201'].content;
    assert.equal(content['application/json'].schema.$ref, `#/components/schemas/${schema}`, `${path}: 옛 표현 유지`);
    const [success, data] = content[ENVELOPE].schema.allOf;
    assert.equal(success.$ref, '#/components/schemas/JsonSuccess', path);
    assert.deepEqual(data.properties.data.required, [field], path);
    assert.equal(data.properties.data.properties[field].$ref, `#/components/schemas/${schema}`, path);
    for (const response of Object.values(responses).filter((r) => r.$ref)) {
      assert.equal(response.$ref, '#/components/responses/NegotiatedError', `${path}: 오류도 두 표현`);
    }
  }
  assert.equal(doc.components.responses.NegotiatedError.content[ENVELOPE].schema.$ref, '#/components/schemas/JsonFailure');
});

test('차감취소는 거래 하위 자원 — 본문은 version만, 두 표현, 경고 목록, 거래 목록에 연결 칸', () => {
  const ENVELOPE = 'application/vnd.beautifulvoice.envelope+json';
  const op = doc.paths['/api/wallet-entries/{entryId}/cancellations'].post;
  const input = doc.components.schemas.DeductCancelInput;
  assert.equal(input.additionalProperties, false);
  assert.deepEqual(Object.keys(input.properties), ['version']);
  assert.equal(op.responses['201'].content['application/json'].schema.$ref, '#/components/schemas/DeductCancelled');
  const [success, data] = op.responses['201'].content[ENVELOPE].schema.allOf;
  assert.equal(success.$ref, '#/components/schemas/JsonSuccess');
  assert.deepEqual(data.properties.data.required, ['walletEntry', 'warnings']);
  for (const status of ['400', '404', '409', '422', 'default']) {
    assert.equal(op.responses[status].$ref, '#/components/responses/NegotiatedError', status);
  }
  assert.deepEqual(doc.components.schemas.DeductCancelWarning.properties.code.enum,
    ['POST_VISIT_CANCELLED', 'POST_VISIT_FOLLOW_UP_DISMISSED', 'POST_VISIT_ALREADY_SENT', 'POST_VISIT_SEND_UNCONFIRMED']);
  for (const name of ['WalletEntry', 'CustomerWalletEntry']) {
    for (const field of ['reversesEntryId', 'cancellableUntil']) assert.ok(doc.components.schemas[name].required.includes(field), `${name}.${field}`);
  }
});

test('거래 고치기·지움은 고객 아래 PATCH 하나 — 본문 두 모양, 늘 공통 응답', () => {
  const op = doc.paths['/api/customers/{customerId}/wallet/entries/{entryId}'].patch;
  const [edit, voided] = doc.components.schemas.WalletEntryPatch.oneOf;
  assert.deepEqual([edit.additionalProperties, voided.additionalProperties], [false, false]);
  assert.deepEqual([edit.required, Object.keys(edit.properties)], [['version'], ['version', 'value', 'label', 'memo']]);
  // 종류는 같은 부호끼리만 바꾼다 — 장부에서 옮김·차감취소로는 못 바꾼다.
  assert.deepEqual(edit.properties.label.enum, ['payment', 'refund', 'deduct', 'payment_cancel']);
  assert.deepEqual([voided.required, voided.properties.voided.const], [['version', 'voided'], true]);
  const reply = op.responses['200'].content['application/json'].schema;
  assert.deepEqual([reply.required, reply.properties.success.const], [['success', 'data', 'error'], true]);
  assert.deepEqual(doc.components.schemas.WalletEntryPatched.required, ['walletEntry', 'balanceAfter', 'warnings']);
  for (const status of ['400', '404', '409', '422']) assert.equal(op.responses[status].$ref, '#/components/responses/WalletReadError', status);
});

test('대표 횟수권 바꾸기·횟수권 지우기는 고객 지갑 아래 PATCH 하나 — 본문 두 모양(한 칸씩), 늘 공통 응답, data.pass', () => {
  const op = doc.paths['/api/customers/{customerId}/wallet/passes/{passId}'].patch;
  const [primary, hidden] = doc.components.schemas.CustomerPassPatch.oneOf;
  assert.deepEqual([primary.additionalProperties, hidden.additionalProperties], [false, false]);
  assert.deepEqual([primary.required, primary.properties.isPrimary.const], [['version', 'isPrimary'], true]);
  assert.deepEqual([hidden.required, hidden.properties.active.const], [['version', 'active'], false]);
  const reply = op.responses['200'].content['application/json'].schema;
  assert.deepEqual([reply.required, reply.properties.data.required], [['success', 'data', 'error'], ['pass']]);
  assert.equal(reply.properties.data.properties.pass.$ref, '#/components/schemas/PassSummary');
  for (const status of ['400', '404', '409', '422']) assert.equal(op.responses[status].$ref, '#/components/responses/WalletReadError', status);
});
