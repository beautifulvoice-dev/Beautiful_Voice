// 앱 수집 올리기 계약(app-uplink.openapi.yaml, #297 가4·가5). 앱(v2.6.2)이 이미 보내는 모양과 맞는지 본다.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import yaml from 'js-yaml';
import Ajv from 'ajv';

const doc = yaml.load(readFileSync(new URL('../app-uplink.openapi.yaml', import.meta.url), 'utf8'));
const ajv = new Ajv({ strict: false });
ajv.addSchema({ $id: 'app', components: doc.components });
const schema = (name) => ajv.compile({ $ref: `app#/components/schemas/${name}` });
const ENVELOPE = 'application/vnd.beautifulvoice.envelope+json';

const text = {
  clientContactId: 'ntf:0001', channel: 'sms', transport: 'rcs', direction: 'inbound', capturePath: 'notification',
  occurredAt: '2026-12-14T03:00:00Z', counterpartPhone: '01000000101', senderLabel: '합성 손님', text: '[합성] 내일 2시 되나요?',
  isSavedContact: false,
};
const call = {
  clientContactId: 'call:0001', direction: 'inbound', outcome: 'missed', occurredAt: '2026-12-14T03:00:00Z', durationMs: 0,
  counterpartPhone: null, senderLabel: null, isSavedContact: false,
};

test('앱 주소는 모두 앱 Bearer·Idempotency-Key 쓰기이고, 맨몸 JSON과 공통 응답을 함께 적는다', () => {
  assert.deepEqual(doc.security, [{ AppBearer: [] }]);
  assert.deepEqual(Object.keys(doc.paths), ['/api/app/contacts', '/api/app/calls']);
  for (const [path, item] of Object.entries(doc.paths)) {
    assert.deepEqual(item.post.parameters, [{ $ref: '#/components/parameters/IdempotencyKey' }], path);
    const ok = item.post.responses['200'];
    assert.ok(ok.content['application/json'] && ok.content[ENVELOPE], path);
    assert.ok(item.post.responses['403'], `${path}: 웹 쿠키 거절`);
  }
});

test('글 연락 요청: 앱 모양을 받고, 1~50건·모르는 칸은 거절', () => {
  const request = schema('AppContactsRequest');
  assert.ok(request({ contacts: [text] }), JSON.stringify(request.errors));
  assert.ok(request({ contacts: [{ ...text, channel: 'kakao', transport: null, counterpartPhone: null }] }));
  assert.equal(request({ contacts: [] }), false);
  assert.equal(request({ contacts: Array(51).fill(text) }), false);
  assert.equal(request({ contacts: [{ ...text, shopId: 'x' }] }), false, '매장은 토큰이 정한다');
  assert.equal(request({ contacts: [{ ...text, capturePath: 'call_event' }] }), false);
});

test('결과: 건마다 clientContactId·result·contactId, 거절은 rejectCode', () => {
  const response = schema('AppContactsResponse');
  assert.ok(response({ results: [
    { clientContactId: 'a', result: 'accepted', contactId: '00000000-0000-4000-8000-000000000001' },
    { clientContactId: 'b', result: 'erased', contactId: null },
    { clientContactId: 'c', result: 'rejected', contactId: null, rejectCode: 'PHONE_FORMAT' },
  ] }), JSON.stringify(response.errors));
  assert.equal(response({ results: [{ clientContactId: 'a', result: 'saved', contactId: null }] }), false);
});

test('통화: 앱 모양을 받고, 새로 받으면 201·아니면 200', () => {
  const request = schema('AppCall');
  assert.ok(request(call), JSON.stringify(request.errors));
  assert.equal(request({ ...call, durationMs: -1 }), false);
  assert.equal(request({ ...call, outcome: 'ringing' }), false);
  const { responses } = doc.paths['/api/app/calls'].post;
  assert.ok(responses['201'] && responses['200']);
  assert.ok(schema('AppCallResponse')({ result: 'duplicate', contactId: '00000000-0000-4000-8000-000000000001' }));
});
