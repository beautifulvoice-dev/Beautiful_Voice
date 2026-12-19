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
  assert.deepEqual(Object.keys(doc.paths), ['/api/app/contacts', '/api/app/calls', '/api/app/calls/recordings', '/api/app/heartbeat', '/api/app/diagnostics', '/api/app/policy']);
  for (const [path, item] of Object.entries(doc.paths).filter(([p]) => !/diagnostics|policy/.test(p))) {
    assert.deepEqual(item.post.parameters, [{ $ref: '#/components/parameters/IdempotencyKey' }], path);
    const ok = item.post.responses['200'];
    assert.ok(ok.content['application/json'] && ok.content[ENVELOPE], path);
    if (path.endsWith('/recordings')) assert.ok(item.post.requestBody.content['multipart/form-data'], '녹음은 multipart');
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

test('생존 신호·진단·정책: 앱 모양을 받고, 한글 문구·배열·모르는 칸은 거절', () => {
  const beat = {
    appVersion: '2.6.2', versionCode: 25, edition: 'full', osRelease: '14',
    permissions: { notificationListener: true, smsRead: true, contacts: true, phoneState: true, callScreeningRole: false, batteryOptimizationExempt: true, overlay: false },
    capture: { notificationEnabled: true, kakaoEnabled: true, recordingUploadEnabled: false, lastNotificationAt: '2026-12-14T03:00:00Z', lastCallSyncAt: null, outboxBacklog: 0 },
    smsInbox: { lastSweepAt: null, inbound24h: 3, outbound24h: 1, lastErrorCode: null },
    rcs: { storeState: 'locked', fallbackState: 'none', readEnabled: false, lastReadAt: null, inbound24h: 0, outbound24h: 0, lastErrorCode: 'SECURITY_EXCEPTION' },
  };
  const heartbeat = schema('AppHeartbeat');
  assert.ok(heartbeat(beat), JSON.stringify(heartbeat.errors));
  assert.equal(heartbeat({ ...beat, rcs: { ...beat.rcs, lastErrorCode: '권한 없음' } }), false);
  assert.equal(heartbeat({ ...beat, appVersion: '2.6.2-p1' }), false);
  const diagnostics = schema('AppDiagnostics');
  assert.ok(diagnostics({ day: '2026-12-14', counts: [{ category: 'capture.notification', reasonCode: 'sent', seen: 5, dropped: 1, sent: 4 }] }));
  assert.equal(diagnostics({ day: '2026-12-14', counts: [] }), false);
  assert.deepEqual(Object.keys(doc.paths['/api/app/diagnostics'].post.responses).filter((s) => s.startsWith('2')), ['204']);
  assert.ok(schema('AppPolicy')({ minSupportedVersion: '2.6.2', latest: null, rcsStoreReadEnabled: false, overlayShadowEnabled: false }));
  assert.equal(doc.paths['/api/app/policy'].get.parameters, undefined, '조회는 멱등 키 없음');
});

test('녹음: meta는 해시 64자·audio 형식, 결과는 accepted·duplicate·erased', () => {
  const meta = schema('AppRecordingMeta');
  assert.ok(meta({ clientContactId: 'call:0001', fileSha256: 'b'.repeat(64), mimeType: 'audio/mp4', durationMs: 95_000 }));
  assert.equal(meta({ clientContactId: 'call:0001', fileSha256: 'B'.repeat(64), mimeType: 'audio/mp4', durationMs: 1 }), false);
  assert.equal(meta({ clientContactId: 'call:0001', fileSha256: 'b'.repeat(64), mimeType: 'video/mp4', durationMs: 1 }), false);
  assert.equal(schema('AppRecordingResponse')({ result: 'rejected', contactId: null }), false);
  assert.ok(doc.paths['/api/app/calls/recordings'].post.responses['503'], '저장소 없음·실패');
});
