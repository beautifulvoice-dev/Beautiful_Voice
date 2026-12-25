// 계약 파일 검사: yaml이 읽히고, $ref가 모두 풀리고, F-05 공통 규약(쓰기 = Idempotency-Key, 오류 응답, shop 범위)을 지키는지.
// 서버 구현 후에는 실제 요청·응답을 이 스키마로 검증하는 계약 테스트를 apps/server에 붙인다.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import yaml from 'js-yaml';
import Ajv from 'ajv';

const load = (f) => yaml.load(readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'));
const crm = load('crm.openapi.yaml');
const ENVELOPE = 'application/vnd.beautifulvoice.envelope+json';
const resolve = (doc, ref) => ref.slice(2).split('/').reduce((o, k) => o?.[k], doc);
const ops = (doc) =>
  Object.entries(doc.paths).flatMap(([path, item]) =>
    Object.entries(item).filter(([m]) => m !== 'parameters').map(([method, op]) => ({ path, method, op })),
  );

test('모든 $ref가 풀린다', () => {
  for (const f of ['crm.openapi.yaml', 'auth.openapi.yaml', 'actions.openapi.yaml', 'wallet.openapi.yaml', 'sms.openapi.yaml', 'imports.openapi.yaml', 'contact-imports.openapi.yaml', 'ledger-import.openapi.yaml', 'ops-logs.openapi.yaml', 'app-uplink.openapi.yaml']) {
    const doc = load(f);
    const refs = [];
    (function walk(o) {
      if (!o || typeof o !== 'object') return;
      for (const [k, v] of Object.entries(o)) {
        if (k === '$ref') refs.push(v);
        else walk(v);
      }
    })(doc);
    assert.deepEqual(refs.filter((r) => resolve(doc, r) === undefined), [], f);
  }
});

test('CRM 주소는 모두 세션 주소다 — 웹과 앱 인증을 명시하고, 옛 /api/shops/{shopId} 주소·캘린더 묶음·상태 PUT은 없다(ADR-0009)', () => {
  const all = ops(crm);
  assert.equal(all.length, 35, '고객 11(예정 예약 목록·합치기 포함)·예약 5·차단 4·설정 6·휴무 3·메뉴 3·담당자 3');
  for (const { path, method, op } of all) {
    assert.ok(!path.startsWith('/api/shops/'), path);
    assert.deepEqual(op.security, [{ ownerSession: [] }, { appBearer: [] }], `${method} ${path}`);
    assert.ok(!(op.parameters ?? []).concat(crm.paths[path].parameters ?? []).some((p) => p.name === 'shopId' || p.$ref?.endsWith('/ShopId')), `${method} ${path}`);
  }
  assert.equal(crm.components.parameters.ShopId, undefined);
  assert.equal(crm.paths['/api/calendar'], undefined);
  assert.equal(crm.paths['/api/appointments/{appointmentId}/status'], undefined);
});

test('예약 세션 주소 5개는 공통 응답을 함께 적는다', () => {
  assert.deepEqual(ops(crm).filter(({ path }) => path.startsWith('/api/appointments')).map(({ method, path }) => `${method} ${path}`), [
    'get /api/appointments', 'post /api/appointments', 'post /api/appointments/preview-warnings',
    'get /api/appointments/{appointmentId}', 'patch /api/appointments/{appointmentId}',
  ]);
  const expected = {
    'post /api/appointments': ['201', ['appointment', 'warnings']],
    'post /api/appointments/preview-warnings': ['200', ['warnings']],
    'get /api/appointments/{appointmentId}': ['200', ['appointment']],
    'patch /api/appointments/{appointmentId}': ['200', ['appointment', 'warnings']],
  };
  for (const [name, [status, fields]] of Object.entries(expected)) {
    const [method, path] = name.split(' ');
    const { responses } = crm.paths[path][method];
    assert.ok(responses[status].content['application/json'], `${name}: 옛 표현 유지`);
    const [success, data] = responses[status].content[ENVELOPE].schema.allOf;
    assert.equal(success.$ref, '#/components/schemas/JsonSuccess', name);
    assert.deepEqual(data.properties.data.required, fields, name);
    for (const response of Object.values(responses).filter((r) => r.$ref)) {
      assert.equal(response.$ref, '#/components/responses/NegotiatedError', `${name}: 오류도 두 표현`);
    }
  }
});

test('관리 불가 시간 세션 주소 4개는 공통 응답을 함께 적는다', () => {
  const sessionOps = ops(crm).filter(({ path }) => path.startsWith('/api/calendar-blocks'));
  assert.deepEqual(sessionOps.map(({ method, path }) => `${method} ${path}`), [
    'get /api/calendar-blocks', 'post /api/calendar-blocks', 'patch /api/calendar-blocks/{blockId}', 'delete /api/calendar-blocks/{blockId}',
  ]);
  for (const { path, method, op } of sessionOps) {
    for (const response of Object.values(op.responses).filter((r) => r.$ref)) {
      assert.equal(response.$ref, '#/components/responses/NegotiatedError', `${method} ${path}: 오류도 두 표현`);
    }
  }
  const data = (method, path, status) => crm.paths[path][method].responses[status].content[ENVELOPE].schema.allOf[1].properties.data.required;
  assert.deepEqual(data('get', '/api/calendar-blocks', '200'), ['calendarBlocks', 'nextCursor']);
  assert.deepEqual(data('post', '/api/calendar-blocks', '201'), ['calendarBlock']);
  assert.deepEqual(data('patch', '/api/calendar-blocks/{blockId}', '200'), ['calendarBlock']);
  assert.equal(crm.paths['/api/calendar-blocks/{blockId}'].delete.responses['204'].content, undefined, '204는 빈 본문');
});

test('차단 목록은 날짜 범위로 조회하고 다음 페이지 커서를 반환한다', () => {
  const list = crm.paths['/api/calendar-blocks'].get;
  assert.deepEqual(list.parameters.map(({ name, required }) => [name, required === true]),
    [['from', true], ['to', true], ['cursor', false], ['limit', false]]);
  const page = list.responses['200'].content['application/json'].schema;
  assert.deepEqual(page.required, ['items', 'nextCursor']);
  assert.equal(page.properties.items.items.$ref, '#/components/schemas/CalendarBlock');
});

test('예약 목록은 날짜·커서로 조회하고 공통 JSON으로 성공·오류를 돌려준다', () => {
  const list = crm.paths['/api/appointments'].get;
  assert.deepEqual(list.parameters.map((p) => p.$ref ? resolve(crm, p.$ref) : p).map(({ name, required }) => [name, required === true]),
    [['includeUnlinked', false], ['from', false], ['to', false], ['revertible', false], ['cursor', false], ['limit', false]]);
  assert.deepEqual(list.parameters.find(({ name }) => name === 'revertible').schema.enum, [true]);
  const schema = list.responses['200'].content['application/json'].schema;
  assert.deepEqual(schema.required, ['success', 'data', 'error']);
  assert.deepEqual(schema.properties.data.required, ['appointments', 'nextCursor']);
  assert.equal(schema.properties.success.const, true);
  const failure = resolve(crm, list.responses.default.$ref).content['application/json'].schema.properties;
  assert.equal(failure.success.const, false);
  assert.equal(failure.error.$ref, '#/components/schemas/Error');
});

test('영업시간 요일 배열은 GET 응답에만 추가한다', () => {
  const hours = crm.paths['/api/settings/business-hours'];
  const readRef = hours.get.responses['200'].content['application/json'].schema.$ref;
  assert.equal(readRef, '#/components/schemas/BusinessHoursResponse');
  const [legacy, byDay] = resolve(crm, readRef).allOf;
  assert.equal(legacy.$ref, hours.put.requestBody.content['application/json'].schema.anyOf[1].$ref);
  assert.equal(legacy.$ref, hours.put.responses['200'].content['application/json'].schema.$ref);
  assert.deepEqual(byDay.required, ['businessHoursByDay']);
  assert.deepEqual(byDay.properties.businessHoursByDay.type, ['array', 'null']);
});

test('영업시간 2단계: 공통 응답은 요일 배열 하나, 옛 JSON은 그대로, PUT 본문은 요일 배열과 옛 객체를 둘 다 받는다', () => {
  const hours = crm.paths['/api/settings/business-hours'];
  const dataOf = (op) => op.responses['200'].content[ENVELOPE].schema.allOf[1].properties.data.$ref;
  assert.equal(dataOf(hours.get), '#/components/schemas/BusinessHoursData');
  assert.equal(dataOf(hours.put), '#/components/schemas/BusinessHoursData');
  const data = crm.components.schemas.BusinessHoursData;
  assert.deepEqual(data.required, ['businessHours']);
  assert.equal(data.properties.businessHours.items.$ref, '#/components/schemas/BusinessHoursDay');
  assert.deepEqual(hours.put.requestBody.content['application/json'].schema.anyOf.map((s) => s.$ref),
    ['#/components/schemas/BusinessHoursData', '#/components/schemas/BusinessHoursBody']);
});

test('쓰기(POST·PUT·PATCH·DELETE)는 Idempotency-Key를 받는다 — 저장하지 않는 조회 same-name-check·preview-warnings만 예외', () => {
  const missing = ops(crm)
    .filter(({ method }) => ['post', 'put', 'patch', 'delete'].includes(method))
    .filter(({ path }) => !path.endsWith('/same-name-check') && !path.endsWith('/preview-warnings'))
    .filter(({ op }) => !(op.parameters ?? []).some((p) => p.$ref === '#/components/parameters/IdempotencyKey'))
    .map(({ method, path }) => `${method} ${path}`);
  assert.deepEqual(missing, []);
});

test('고객의 예약 목록은 when=upcoming·past를 받고, 예약 목록처럼 늘 공통 응답이다(M6-R9·R13)', () => {
  const list = crm.paths['/api/customers/{customerId}/appointments'].get;
  assert.deepEqual(list.parameters.map(({ name, required }) => [name, required === true]),
    [['when', true], ['cursor', false], ['limit', false]]);
  assert.deepEqual(list.parameters[0].schema.enum, ['upcoming', 'past']);
  const schema = list.responses['200'].content['application/json'].schema;
  assert.deepEqual(schema.required, ['success', 'data', 'error']);
  assert.deepEqual(schema.properties.data.required, ['appointments', 'nextCursor']);
  assert.equal(schema.properties.data.properties.appointments.items.$ref, '#/components/schemas/CustomerAppointment');
  assert.deepEqual(Object.keys(list.responses).sort(), ['200', '400', '401', '404', '422', 'default']);
  const item = crm.components.schemas.CustomerAppointment;
  assert.equal(item.allOf[0].$ref, '#/components/schemas/Appointment');
  assert.deepEqual(crm.components.schemas.VisitDeduction.required, ['entryId', 'unitType', 'passName', 'amount', 'cancelled']);
});

test('번호 합치기는 고객 아래 POST merges, 멱등 키·두 version 필수, 늘 공통 응답이다(M6-R10)', () => {
  const merge = crm.paths['/api/customers/{customerId}/merges'].post;
  assert.equal(merge.parameters[0].$ref, '#/components/parameters/IdempotencyKey');
  const body = merge.requestBody.content['application/json'].schema;
  assert.deepEqual(body.required, ['fromCustomerId', 'fromCustomerVersion', 'customerVersion']);
  assert.ok(body.properties.actionCardId);
  const ok = merge.responses['200'].content['application/json'].schema;
  assert.deepEqual(ok.properties.data.required, ['customer', 'moved']);
  assert.deepEqual(crm.components.schemas.CustomerMergeMoved.required, ['appointments', 'notes', 'walletEntries', 'passes', 'smsMessages', 'cards']);
});

const ENVELOPE_ONLY = new Set(['get /api/appointments', 'get /api/customers/{customerId}/appointments', 'post /api/customers/{customerId}/merges']);
test('모든 동작에 공통 오류 응답이 있다 — 공통 응답으로 옮긴 동작은 두 표현을 함께 적는다', () => {
  const missing = ops(crm).filter(({ path, method, op }) => op.responses.default?.$ref !== (
    ENVELOPE_ONLY.has(`${method} ${path}`) ? '#/components/responses/AppointmentListError' : '#/components/responses/NegotiatedError'));
  assert.deepEqual(missing.map(({ method, path }) => `${method} ${path}`), []);
  assert.deepEqual(crm.components.schemas.Error.required, ['code', 'message', 'details']);
  const negotiated = crm.components.responses.NegotiatedError.content;
  assert.equal(negotiated['application/json'].schema.$ref, '#/components/schemas/Error');
  assert.equal(negotiated[ENVELOPE].schema.$ref, '#/components/schemas/JsonFailure');
});

test('고객·메모 9개(조회 4 + 쓰기 5)는 공통 응답(success·data·error)을 함께 적고, data 안은 리소스 이름이다', () => {
  const expected = {
    'get /api/customers': ['200', ['customers', 'nextCursor']],
    'post /api/customers': ['201', ['customer']],
    'post /api/customers/same-name-check': ['200', ['needsReview', 'candidates']],
    'get /api/customers/{customerId}': ['200', ['customer']],
    'patch /api/customers/{customerId}': ['200', ['customer']],
    'put /api/customers/{customerId}/active': ['200', ['customer']],
    'put /api/customers/{customerId}/sms-opt-out': ['200', ['customer']],
    'get /api/customers/{customerId}/notes': ['200', ['notes', 'nextCursor']],
    'post /api/customers/{customerId}/notes': ['201', ['note']],
  };
  for (const [name, [status, fields]] of Object.entries(expected)) {
    const [method, path] = name.split(' ');
    const { responses } = crm.paths[path][method];
    const content = responses[status].content;
    assert.ok(content['application/json'], `${name}: 옛 표현 유지`);
    const [success, data] = content[ENVELOPE].schema.allOf;
    assert.equal(success.$ref, '#/components/schemas/JsonSuccess', name);
    const schema = data.properties.data.$ref ? resolve(crm, data.properties.data.$ref) : data.properties.data;
    assert.deepEqual(schema.required, fields, name);
    for (const response of Object.values(responses).filter((r) => r.$ref)) {
      assert.equal(response.$ref, '#/components/responses/NegotiatedError', `${name}: 오류도 두 표현`);
    }
  }
  assert.deepEqual(crm.components.schemas.JsonSuccess.required, ['success', 'data', 'error']);
  assert.deepEqual(crm.components.schemas.JsonFailure.required, ['success', 'data', 'error']);
});

test('설정 6개(영업시간·매장 정보·예약 규칙 GET·PUT)와 휴무 목록·추가, 메뉴·담당자 6개는 공통 응답을 함께 적고, data 안은 지금 본문 또는 리소스 이름이다', () => {
  const expected = {
    'get /api/settings/business-hours': ['businessHours'],
    'put /api/settings/business-hours': ['businessHours'],
    'get /api/settings/shop-info': ['shopInfo'],
    'put /api/settings/shop-info': ['shopInfo'],
    'get /api/settings/appointment-rules': ['requireStaffSelection', 'ledgerMoveUntil'],
    'put /api/settings/appointment-rules': ['requireStaffSelection', 'ledgerMoveUntil'],
    'get /api/closures': ['closures'],
    'post /api/closures': ['closure'],
    'get /api/menus': ['menus'],
    'post /api/menus': ['menu'],
    'patch /api/menus/{menuId}': ['menu'],
    'get /api/staff': ['staff'],
    // 1단계 호환: 하나도 staff로 감싸되 옛 웹이 읽는 staffMember를 함께 준다(2단계에서 뺀다).
    'post /api/staff': ['staff', 'staffMember'],
    'patch /api/staff/{staffId}': ['staff', 'staffMember'],
  };
  const required = (schema) => schema.$ref ? required(resolve(crm, schema.$ref))
    : schema.allOf ? schema.allOf.flatMap(required) : schema.required;
  for (const [name, fields] of Object.entries(expected)) {
    const [method, path] = name.split(' ');
    const { responses } = crm.paths[path][method];
    const content = (responses['200'] ?? responses['201']).content;
    assert.ok(content['application/json'], `${name}: 옛 표현 유지`);
    const [success, data] = content[ENVELOPE].schema.allOf;
    assert.equal(success.$ref, '#/components/schemas/JsonSuccess', name);
    assert.deepEqual(required(data.properties.data), fields, name);
    for (const response of Object.values(responses).filter((r) => r.$ref)) {
      assert.equal(response.$ref, '#/components/responses/NegotiatedError', `${name}: 오류도 두 표현`);
    }
  }
  // 휴무 삭제는 204 본문 없음이라 위 목록에 없다 — 오류만 두 표현인지 본다(#182 리뷰).
  assert.equal(crm.paths['/api/closures/{closureId}'].delete.responses.default.$ref, '#/components/responses/NegotiatedError');
});

test('수정 요청은 version이 필수다(동시 수정 거부)', () => {
  for (const name of ['MenuPatch', 'CustomerPatch', 'AppointmentPatch']) {
    const parts = crm.components.schemas[name].allOf;
    assert.ok(parts.some((p) => p.required?.includes('version')), name);
    // 수정은 보낸 필드만 — Input(필수 필드 있음)이 아니라 Fields를 쓴다
    assert.ok(parts.some((p) => p.$ref?.endsWith('Fields')), name);
  }
});

test('예약 상태 값은 명세 5종, 상태 바꾸기(PATCH)는 되돌리기 voided까지 고를 수 있다', () => {
  assert.deepEqual(crm.components.schemas.AppointmentStatus.enum, ['scheduled', 'completed', 'cancelled', 'no_show', 'voided']);
  assert.deepEqual(crm.components.schemas.AppointmentStatusPatch.properties.status.enum, crm.components.schemas.AppointmentStatus.enum);
});

test('24시간 되돌리기: 목록 항목에만 revertibleUntil, 경고 셋, UNDO_BLOCKED 사유 셋', () => {
  const s = crm.components.schemas;
  const [base, extra] = s.RevertibleAppointment.allOf;
  assert.equal(base.$ref, '#/components/schemas/Appointment');
  assert.deepEqual(extra.required, ['revertibleUntil']);
  assert.equal(extra.properties.revertibleUntil.format, 'date-time');
  assert.ok(!s.Appointment.allOf.some((p) => p.properties?.revertibleUntil), 'Appointment는 그대로');
  const items = crm.paths['/api/appointments'].get.responses['200'].content['application/json'].schema.properties.data.properties.appointments.items;
  assert.equal(items.anyOf[0].$ref, '#/components/schemas/RevertibleAppointment');
  assert.ok(crm.paths['/api/appointments'].get.responses['422']);
  for (const code of ['BOOKING_SMS_CANCELLED', 'BOOKING_SMS_ALREADY_SENT', 'CANCEL_SMS_CARD_CREATED']) assert.ok(s.BookingWarning.properties.code.enum.includes(code), code);
  assert.deepEqual(s.UndoBlockedDetails.required, ['reason']);
  assert.deepEqual(s.UndoBlockedDetails.properties.reason.enum, ['NOT_REVERTIBLE', 'TARGET_CHANGED', 'EXPIRED']);
  assert.match(crm.paths['/api/appointments/{appointmentId}'].patch.description, /UNDO_BLOCKED/);
});

test('예약 상세 PATCH는 일반 수정과 상태 전용 요청을 분리하고 기존 응답을 유지한다', () => {
  const operation = crm.paths['/api/appointments/{appointmentId}'].patch;
  const [edit, change] = operation.requestBody.content['application/json'].schema.oneOf.map(({ $ref }) => resolve(crm, $ref));
  assert.deepEqual(edit.not.required, ['status']);
  assert.equal(change.additionalProperties, false);
  assert.deepEqual(change.required, ['version', 'status']);
  assert.deepEqual(Object.keys(change.properties), ['version', 'status']);
  assert.equal(change.properties.version.minimum, 1);
  assert.deepEqual(change.properties.status.enum, ['scheduled', 'completed', 'cancelled', 'no_show', 'voided']);
  assert.equal(operation.responses['200'].content['application/json'].schema.$ref, '#/components/schemas/AppointmentSaved');
});

test('응답 스키마는 모든 칸을 보낸다(값이 없으면 null) — crm.d.ts 응답 타입과 같은 뜻', () => {
  const pairs = [['Menu', 'MenuFields'], ['Customer', 'CustomerFields'], ['Appointment', 'AppointmentFields'], ['CalendarBlock', 'CalendarBlockPatchable']];
  for (const [res, fields] of pairs) {
    const required = crm.components.schemas[res].allOf.flatMap((p) => p.required ?? []);
    const definition = crm.components.schemas[fields];
    const props = [...Object.keys(definition.properties), ...(definition.allOf ?? []).flatMap((part) => Object.keys(resolve(crm, part.$ref).properties))];
    assert.deepEqual(props.filter((k) => !required.includes(k)), [], res);
  }
});

test('고객 미연결 예약은 명시한 읽기 계약에서만 customerId null을 허용한다', () => {
  const sch = crm.components.schemas;
  assert.deepEqual(sch.CalendarReadAppointment.allOf.at(-1).properties.customerId.type, ['string', 'null']);
  assert.equal(sch.AppointmentFields.properties.customerId.type, 'string');
  for (const path of ['/api/appointments', '/api/appointments/{appointmentId}']) {
    assert.ok(crm.paths[path].get.parameters.some((p) => p.$ref === '#/components/parameters/IncludeUnlinkedAppointments'));
  }
});

test('기록 응답 칸 = 계약 칸 — 출처(createdSource)는 응답에 없다(M12-R8)', () => {
  const note = crm.components.schemas.CustomerNote;
  const fields = ['id', 'content', 'createdAt'];
  assert.deepEqual(note.required, fields);
  assert.deepEqual(Object.keys(note.properties), fields);
});

test('매장 안내 정보(shop_settings)는 5칸 + 원장 연락 번호를 주고, 링크는 http·https만, PUT은 원장 번호를 빼도 된다', () => {
  const info = crm.components.schemas.ShopInfo;
  const fields = ['refundPolicy', 'naverPlaceUrl', 'instagramUrl', 'landingUrl', 'locationText'];
  assert.deepEqual([...info.required].sort(), [...fields, 'ownerContactPhone'].sort());
  assert.deepEqual(Object.keys(info.properties).sort(), [...fields, 'ownerContactPhone'].sort());
  const link = new RegExp(crm.components.schemas.WebLink.pattern);
  assert.ok(link.test('https://example.com/shop'));
  assert.ok(!link.test('javascript:alert(1)'));
  // 응답 번호는 숫자만 — DB CHECK(034)와 같은 모양.
  const digits = new RegExp(info.properties.ownerContactPhone.pattern);
  assert.ok(digits.test('01000000000') && digits.test('0200000000') && !digits.test('010-0000-0000'));
  const put = crm.paths['/api/settings/shop-info'].put;
  assert.equal(put.requestBody.content['application/json'].schema.$ref, '#/components/schemas/ShopInfoInput');
  const input = crm.components.schemas.ShopInfoInput;
  assert.deepEqual([...input.required].sort(), [...fields].sort());
  assert.ok('ownerContactPhone' in input.properties);
});

test('동명이인 후보는 비활성 고객도 active로 구분해 보낸다', () => {
  const res = resolve(crm, crm.paths['/api/customers/same-name-check'].post.responses['200'].content['application/json'].schema.$ref);
  const candidate = res.properties.candidates.items;
  assert.ok(candidate.required.includes('active'));
  assert.equal(candidate.properties.active.type, 'boolean');
});

test('메뉴 기본 시간·가격 범위는 서버 검사와 DB CHECK(015)와 같다 — 시술 5~600, 정리 0~180, 가격 0 이상', () => {
  const { defaultDurationMin: d, defaultCleanupMin: c, defaultPrice: p } = crm.components.schemas.MenuFields.properties;
  assert.deepEqual([d.minimum, d.maximum, c.minimum, c.maximum, p.minimum], [5, 600, 0, 180, 0]);
});

test('S3 rev.3.1: 예약 쓰기 응답은 warnings를 싣고, 시간 범위는 시술 5~600·정리 0~180', () => {
  const s = crm.components.schemas;
  const fields = s.AppointmentCommonFields.properties;
  assert.deepEqual([fields.durationMin.minimum, fields.durationMin.maximum, fields.cleanupMin.minimum, fields.cleanupMin.maximum], [5, 600, 0, 180]);
  assert.deepEqual(s.BookingWarning.properties.code.enum, ['OVERLAP_APPOINTMENT', 'OVERLAP_BLOCK', 'OUTSIDE_BUSINESS_HOURS', 'CLOSED_DAY',
    'PRE_VISIT_ALREADY_SENT', 'LINKED_DEDUCTION_REMAINS', 'POST_VISIT_ALREADY_SENT',
    'BOOKING_SMS_CANCELLED', 'BOOKING_SMS_ALREADY_SENT', 'CANCEL_SMS_CARD_CREATED']);
  const schemaOf = (path, method, status) => crm.paths[path][method].responses[status].content['application/json'].schema.$ref;
  const base = '/api/appointments';
  assert.equal(schemaOf(base, 'post', '201'), '#/components/schemas/AppointmentSaved');
  assert.equal(schemaOf(`${base}/{appointmentId}`, 'patch', '200'), '#/components/schemas/AppointmentSaved');
  assert.ok(!s.AppointmentInput.allOf[1].required.includes('staffId'), '담당자 미지정 허용');
});

test('완료 카드 계약은 세션 기준이며 승인만 멱등키를 요구한다', () => {
  const actions = load('actions.openapi.yaml');
  assert.deepEqual(actions.security, [{ SessionCookie: [] }, { AppBearer: [] }]);
  const list = actions.paths['/api/actions'].get;
  assert.deepEqual(list.parameters.map(({ name }) => name), ['status', 'cursor', 'limit']);
  const page = list.responses['200'].content['application/json'].schema;
  // 빈 목록 {items:[],nextCursor:null}은 두 페이지 모양을 모두 만족한다. oneOf면 정상 빈 응답이 계약 위반이 된다.
  assert.equal(page.oneOf, undefined);
  for (const { $ref } of page.anyOf) {
    assert.deepEqual(resolve(actions, $ref).required, ['items', 'nextCursor'], $ref);
  }
  const preview = actions.paths['/api/actions/{id}/preview'].post;
  const resolveAction = actions.paths['/api/actions/{id}/resolve'].post;
  assert.equal(preview.parameters, undefined);
  assert.deepEqual(resolveAction.parameters, [{ $ref: '#/components/parameters/IdempotencyKey' }]);
  assert.equal(actions.components.parameters.IdempotencyKey.required, true);
});

test('완료 카드 승인은 업무 결과와 재확인 충돌을 구분한다', () => {
  const actions = load('actions.openapi.yaml');
  const { schemas } = actions.components;
  const resolveAction = actions.paths['/api/actions/{id}/resolve'].post;
  assert.deepEqual(schemas.ResolveRequest.required, ['cardVersion', 'customerVersion', 'action', 'completionStep']);
  assert.deepEqual(schemas.WalletOverride.oneOf.map((variant) => variant.required),
    [['instrument', 'passId', 'sessions'], ['instrument', 'amount'], ['instrument']]);
  assert.equal(schemas.PreviewRequest.properties.expectedDeduction, undefined);
  assert.ok(schemas.ResolveRequest.properties.expectedDeduction.$ref.endsWith('/ExpectedDeduction'));
  assert.deepEqual(schemas.ExpectedDeduction.oneOf.map(({ properties, required, additionalProperties }) =>
    [properties.instrument.enum[0], properties.quantity.minimum, properties.quantity.maximum, required, additionalProperties]), [
    ['pass', 1, undefined, ['instrument', 'quantity', 'passId'], false],
    ['prepaid', 1, undefined, ['instrument', 'quantity'], false],
    ['skipped', 0, 0, ['instrument', 'quantity'], false],
  ]);
  const result = resolveAction.responses['200'].content['application/json'].schema;
  assert.deepEqual(result.oneOf.map(({ $ref }) => resolve(actions, $ref).properties.outcome.enum[0]),
    ['resolved', 'failed', 'needs_input', 'follow_up']);
  assert.equal(schemas.TargetChanged.properties.reason.enum[0], 'TARGET_CHANGED');
  assert.equal(schemas.NeedsInput.properties.cardStatus.enum[0], 'pending');
  assert.equal(schemas.PreviewRequired.allOf[1].properties.code.enum[0], 'COMPLETION_PREVIEW_REQUIRED');
  assert.deepEqual(schemas.PreviewRequired.allOf[1].properties.details.properties.reason.enum,
    ['INSTRUMENT_CHANGED', 'AMOUNT_CHANGED']);
  assert.ok(schemas.CompletionPreview.properties.deduction);
  assert.ok(!schemas.CompletionPreview.required.includes('deduction'));
});

test('S10 카드 동작: 보류 목록·치우기·실행 취소·다시 열기·일괄 승인·되돌리기', () => {
  const actions = load('actions.openapi.yaml');
  const { schemas } = actions.components;
  const status = actions.paths['/api/actions'].get.parameters.find(({ name }) => name === 'status');
  assert.deepEqual(status.schema.enum, ['pending', 'dismissed']);
  assert.equal(status.schema.default, 'pending');
  const writes = ['/api/actions/{id}/dismiss', '/api/actions/{id}/undismiss', '/api/actions/{id}/reopen',
    '/api/actions/resolve-batch', '/api/undo/{id}'];
  for (const path of writes) {
    const op = actions.paths[path].post;
    assert.deepEqual(op.parameters, [{ $ref: '#/components/parameters/IdempotencyKey' }], path);
    assert.equal(op.responses.default.$ref, '#/components/responses/NegotiatedError', path);
    assert.ok(op.responses['200'].headers['Idempotent-Replayed'], path);
  }
  assert.deepEqual(schemas.DismissRequest.required, ['mode', 'cardVersion']);
  assert.deepEqual(schemas.DismissRequest.properties.mode.enum, ['soft']);
  assert.deepEqual(schemas.DismissingResult.properties.status.enum, ['dismissing']);
  assert.deepEqual(schemas.CardVersionRequest.required, ['cardVersion']);
  assert.equal(actions.paths['/api/actions/{id}/reopen'].post.responses['200'].content['application/json'].schema.$ref,
    '#/components/schemas/CompletionAction');
  assert.deepEqual(schemas.CardActionConflict.allOf[1].properties.code.enum, ['VERSION_CONFLICT', 'INVALID_TRANSITION', 'UNDO_EXPIRED', 'CARD_EXPIRED', 'CARD_NOT_CLEAN', 'PHONE_IN_USE', 'TARGET_CHANGED', 'TARGET_CANCELLED']);
  assert.deepEqual(schemas.DismissedCompletion.properties.dismissReason.enum, ['user']);
  for (const s of ['CardVersionRequest', 'DismissRequest', 'ResolveBatchRequest']) assert.equal(schemas[s].additionalProperties, false, s);
  assert.deepEqual(schemas.ResolveBatchRequest.required, ['mode', 'dateScope']);
  assert.deepEqual(schemas.ResolveBatchRequest.properties.dateScope.enum, ['today', 'any']);
  assert.deepEqual(Object.keys(schemas.ResolveBatchResult.properties.skippedCounts.properties), schemas.BatchSkipReason.enum);
  assert.deepEqual(schemas.UndoBlocked.allOf[1].properties.code.enum, ['UNDO_BLOCKED']);
});

test('카드 12개 경로는 공통 응답을 함께 적는다 — 목록은 data.actions, 나머지는 본문 그대로 data, 오류는 두 표현', () => {
  const actions = load('actions.openapi.yaml');
  const { schemas, responses } = actions.components;
  const expected = {
    '/api/actions': ['get', '#/components/schemas/ActionListData'],
    '/api/actions/{id}/preview': ['post', null],
    '/api/actions/{id}/accept/preview': ['post', '#/components/schemas/BookingAcceptPreview'],
    '/api/actions/{id}/accept': ['post', '#/components/schemas/BookingCardAccepted'],
    '/api/actions/{id}/reply': ['post', '#/components/schemas/InquiryReplied'],
    '/api/actions/{id}/resolve': ['post', null],
    '/api/actions/resolve-batch': ['post', '#/components/schemas/ResolveBatchResult'],
    '/api/actions/{id}/dismiss': ['post', '#/components/schemas/DismissingResult'],
    '/api/actions/{id}/undismiss': ['post', '#/components/schemas/UndismissResult'],
    '/api/actions/{id}/reopen': ['post', '#/components/schemas/CompletionAction'],
    '/api/actions/{id}/link-customer': ['post', '#/components/schemas/LinkCustomerResult'],
    '/api/undo/{id}': ['post', '#/components/schemas/UndoResult'],
  };
  for (const [path, [method, dataRef]] of Object.entries(expected)) {
    const op = actions.paths[path][method];
    const content = op.responses['200'].content;
    assert.ok(content['application/json'], `${path}: 옛 표현 유지`);
    const [success, data] = content[ENVELOPE].schema.allOf;
    assert.equal(success.$ref, '#/components/schemas/JsonSuccess', path);
    if (dataRef) assert.equal(data.properties.data.$ref, dataRef, path);
    else assert.deepEqual(data.properties.data.oneOf, content['application/json'].schema.oneOf, path);
    assert.equal(op.responses.default.$ref, '#/components/responses/NegotiatedError', path);
    for (const [status, response] of Object.entries(op.responses)) {
      const body = response.$ref ? resolve(actions, response.$ref) : response;
      assert.ok(body.content[ENVELOPE], `${path} ${status}: 두 표현`);
    }
  }
  assert.deepEqual(schemas.ActionListData.required, ['actions', 'nextCursor']);
  assert.deepEqual(schemas.JsonSuccess.required, ['success', 'data', 'error']);
  assert.deepEqual(schemas.JsonFailure.required, ['success', 'data', 'error']);
  assert.equal(responses.NegotiatedError.content[ENVELOPE].schema.$ref, '#/components/schemas/JsonFailure');
  assert.equal(responses.CardConflict.content[ENVELOPE].schema.allOf[1].properties.error.$ref, '#/components/schemas/CardActionConflict');
});

test('대기 목록은 [빈칸 채우기]·병합 선택 카드도 kind로 구분해 내려 준다(S6-12)', () => {
  const actions = load('actions.openapi.yaml');
  const { schemas } = actions.components;
  const pending = resolve(actions, actions.paths['/api/actions'].get.responses['200'].content['application/json'].schema.anyOf[0].$ref);
  const items = pending.properties.items.items;
  assert.deepEqual(items.oneOf.map(({ $ref }) => $ref.split('/').pop()), ['CompletionAction', 'FollowUpAction', 'BookingCard', 'InquiryCard', 'BookingChangeCard', 'BookingCancelCard', 'CustomerLinkCard', 'CancelSmsCard', 'NaverFollowUpCard']);
  assert.deepEqual(Object.keys(items.discriminator.mapping), ['completion_cycle', 'sms_follow_up', 'choice', 'booking_registration', 'inquiry', 'booking_change', 'booking_cancel', 'customer_link', 'booking_revert_sms', 'follow_up']);
  assert.deepEqual(schemas.FollowUpAction.properties.kind.enum, ['sms_follow_up', 'choice']);
  assert.ok(schemas.FollowUpAction.required.includes('customerPhone'));
  const body = actions.paths['/api/actions/{id}/resolve'].post.requestBody.content['application/json'].schema;
  assert.deepEqual(body.oneOf.map(({ $ref }) => $ref.split('/').pop()), ['ResolveRequest', 'FillInRequest']);
  assert.deepEqual(schemas.FillInRequest.properties.action.enum, ['submit_fill_in']);
  assert.equal(schemas.FillInRequest.additionalProperties, false);
  const result = actions.paths['/api/actions/{id}/resolve'].post.responses['200'].content['application/json'].schema;
  assert.equal(result.discriminator.mapping.follow_up, '#/components/schemas/FollowUpSettled');
});

test('문자 양식 계약은 세션 기준이고, 고치기만 version·멱등키를 받는다(만들기·지우기 없음)', () => {
  const sms = load('sms.openapi.yaml');
  assert.deepEqual(sms.security, [{ SessionCookie: [] }, { AppBearer: [] }]);
  assert.deepEqual(Object.keys(sms.paths), ['/api/sms-templates', '/api/sms-templates/{templateId}']);
  assert.deepEqual(ops(sms).map(({ method, path }) => `${method} ${path}`),
    ['get /api/sms-templates', 'patch /api/sms-templates/{templateId}']);
  const patch = sms.paths['/api/sms-templates/{templateId}'].patch;
  assert.deepEqual(patch.parameters, [{ $ref: '#/components/parameters/IdempotencyKey' }]);
  assert.equal(sms.components.parameters.IdempotencyKey.required, true);
  for (const { op } of ops(sms)) assert.equal(op.responses.default.$ref, '#/components/responses/NegotiatedError');
  const { schemas } = sms.components;
  assert.deepEqual(schemas.SmsTemplatePatch.required, ['body', 'version']);
  assert.equal(schemas.SmsTemplatePatch.additionalProperties, false, '본문 말고는 못 고친다(종류·이름 고정)');
  assert.deepEqual(schemas.SmsTemplateKey.enum, ['pre_visit', 'post_session', 'post_amount', 'post_general']);
  const res = schemas.SmsTemplate;
  assert.deepEqual([...res.required].sort(), Object.keys(res.properties).sort(), '응답은 모든 칸을 보낸다');
});

test('문자 양식 오류: 본문 위반은 @bv/sms 코드와 위치, 동시 수정은 최신 양식을 준다', () => {
  const sms = load('sms.openapi.yaml');
  const { schemas } = sms.components;
  const invalid = schemas.TemplateInvalid.allOf[1].properties;
  assert.deepEqual(invalid.code.enum, ['TEMPLATE_INVALID']);
  assert.deepEqual(invalid.details.properties.reason.enum,
    ['EMPTY_BODY', 'INVALID_BRACES', 'UNSUPPORTED_CHAR', 'UNKNOWN_VARIABLE', 'DISALLOWED_VARIABLE', 'BODY_TOO_LONG']);
  const conflict = schemas.TemplateConflict.allOf[1].properties;
  assert.deepEqual(conflict.code.enum, ['VERSION_CONFLICT']);
  assert.equal(conflict.details.properties.current.$ref, '#/components/schemas/SmsTemplate');
  const patch = sms.paths['/api/sms-templates/{templateId}'].patch;
  assert.equal(patch.responses['409'].content['application/json'].schema.$ref, '#/components/schemas/TemplateConflict');
});

test('문자 양식 2개는 공통 응답을 함께 적는다 — 목록 smsTemplates·고치기 smsTemplate, 409·422 오류도 같은 갈래를 감싼다', () => {
  const sms = load('sms.openapi.yaml');
  const list = sms.paths['/api/sms-templates'].get.responses;
  const patch = sms.paths['/api/sms-templates/{templateId}'].patch.responses;
  for (const [content, name] of [[list['200'].content, 'smsTemplates'], [patch['200'].content, 'smsTemplate']]) {
    assert.ok(content['application/json'], `${name}: 옛 표현 유지`);
    const [success, data] = content[ENVELOPE].schema.allOf;
    assert.equal(success.$ref, '#/components/schemas/JsonSuccess');
    assert.deepEqual(data.properties.data.required, [name]);
  }
  for (const r of [list['401'], patch['404']]) assert.equal(r.$ref, '#/components/responses/NegotiatedError');
  const [failure, conflict] = patch['409'].content[ENVELOPE].schema.allOf;
  assert.equal(failure.$ref, '#/components/schemas/JsonFailure');
  assert.equal(conflict.properties.error.$ref, '#/components/schemas/TemplateConflict');
  const invalid = patch['422'].content[ENVELOPE].schema.allOf[1].properties.error.oneOf;
  assert.deepEqual(invalid, patch['422'].content['application/json'].schema.oneOf, '422 갈래는 두 표현이 같다');
  assert.deepEqual(sms.components.schemas.JsonFailure.required, ['success', 'data', 'error']);
});

test('장부 가져오기 계약: 세션 기준, 미리 보기는 저장 안 해 멱등키 없음, 가져오기는 멱등키 필수', () => {
  const imports = load('imports.openapi.yaml');
  assert.deepEqual(imports.security, [{ SessionCookie: [] }, { AppBearer: [] }]);
  assert.deepEqual(ops(imports).map(({ method, path }) => `${method} ${path}`),
    ['post /api/customer-imports/preview', 'post /api/customer-imports']);
  const preview = imports.paths['/api/customer-imports/preview'].post;
  const run = imports.paths['/api/customer-imports'].post;
  assert.equal(preview.parameters, undefined);
  assert.deepEqual(run.parameters, [{ $ref: '#/components/parameters/IdempotencyKey' }]);
  assert.equal(imports.components.parameters.IdempotencyKey.required, true);
  for (const { op } of ops(imports)) assert.equal(op.responses.default.$ref, '#/components/responses/NegotiatedError');
  assert.equal(run.responses['201'].content['application/json'].schema.$ref, '#/components/schemas/ImportJob');
  assert.equal(run.responses['200'].content['application/json'].schema.$ref, '#/components/schemas/ImportJob', '같은 파일 재업로드');
});

test('장부 가져오기 2개는 공통 응답을 함께 적는다 — 미리 보기 report·가져오기 customerImport, 413·422 오류도 감싼다', () => {
  const imports = load('imports.openapi.yaml');
  const preview = imports.paths['/api/customer-imports/preview'].post.responses;
  const run = imports.paths['/api/customer-imports'].post.responses;
  for (const [content, name] of [[preview['200'].content, 'report'], [run['201'].content, 'customerImport'], [run['200'].content, 'customerImport']]) {
    assert.ok(content['application/json'], `${name}: 옛 표현 유지`);
    const [success, data] = content[ENVELOPE].schema.allOf;
    assert.equal(success.$ref, '#/components/schemas/JsonSuccess');
    assert.deepEqual(data.properties.data.required, [name]);
  }
  for (const responses of [preview, run]) {
    assert.equal(responses['413'].$ref, '#/components/responses/NegotiatedError');
    const [failure, error] = responses['422'].content[ENVELOPE].schema.allOf;
    assert.equal(failure.$ref, '#/components/schemas/JsonFailure');
    assert.deepEqual(error.properties.error.oneOf, responses['422'].content['application/json'].schema.oneOf, '422 갈래는 두 표현이 같다');
  }
});

test('장부 가져오기 계약: 명세 §9의 지원 칸 8개와 엣지 규칙 코드', () => {
  const { schemas } = load('imports.openapi.yaml').components;
  assert.deepEqual(schemas.ImportColumn.enum, ['이름', '전화번호', '선불잔액', '횟수권명', '잔여횟수', '기록사항', '생년월일', '거주동네']);
  assert.deepEqual(schemas.ImportRowStatus.enum, ['created', 'merged', 'skipped_existing', 'error']);
  const codes = schemas.ImportIssue.properties.code.enum;
  // PHONE_MISSING: 번호 없는 단독 행도 경고를 받는다(AC-MS-28, #123 리뷰) — SAME_PERSON_SUSPECTED는 연속 행에만 붙는다.
  for (const code of ['TOO_MANY_CELLS', 'QUOTE_INVALID', 'MERGE_CONFLICT', 'DUPLICATE_PASS', 'RELATED_ROW_ERROR', 'PHONE_EXISTS', 'PHONE_MISSING', 'SAME_PERSON_SUSPECTED', 'EXISTING_SIMILAR']) {
    assert.ok(codes.includes(code), code);
  }
  assert.deepEqual(schemas.ImportIssue.properties.severity.enum, ['error', 'skip', 'warning']);
  const totals = schemas.ImportTotals;
  assert.deepEqual([...totals.required].sort(), Object.keys(totals.properties).sort(), '건수는 모든 칸을 보낸다');
  assert.deepEqual(schemas.ImportFile.required, ['fileName', 'content']);
  assert.equal(schemas.ImportFile.additionalProperties, false);
  assert.deepEqual(schemas.CsvInvalid.allOf[1].properties.code.enum, ['CSV_INVALID']);
});

test('연락처 가져오기 계약(A2): 세션·앱 Bearer, 멱등키 필수, 성공·실패 모두 공통 응답', () => {
  const doc = load('contact-imports.openapi.yaml');
  assert.deepEqual(doc.security, [{ SessionCookie: [] }, { AppBearer: [] }]);
  assert.deepEqual(ops(doc).map(({ method, path }) => `${method} ${path}`), ['post /api/contact-imports']);
  const run = doc.paths['/api/contact-imports'].post;
  assert.deepEqual(run.parameters, [{ $ref: '#/components/parameters/IdempotencyKey' }]);
  assert.equal(doc.components.parameters.IdempotencyKey.required, true);
  for (const status of ['400', '401', '403', '413', '422', 'default']) {
    assert.equal(run.responses[status].$ref, '#/components/responses/Error', status);
  }
  const failure = doc.components.responses.Error.content['application/json'].schema;
  assert.deepEqual(failure.required, ['success', 'data', 'error']);
  assert.equal(failure.properties.success.const, false);
  const ok = resolve(doc, run.responses['201'].content['application/json'].schema.$ref);
  assert.deepEqual(ok.required, ['success', 'data', 'error']);
  assert.equal(ok.properties.success.const, true);
  assert.deepEqual(ok.properties.data.required, ['contactImport'], 'data 안은 리소스 이름(R4)');
  assert.ok(run.responses['201'].headers['Idempotent-Replayed']);
});

test('연락처 가져오기 계약(A2): 고른 연락처만 받고, 응답에 이름·번호를 다시 넣지 않는다', () => {
  const { schemas } = load('contact-imports.openapi.yaml').components;
  assert.equal(schemas.ContactImportRequest.additionalProperties, false);
  assert.deepEqual(schemas.ContactImportRequest.required, ['contacts']);
  assert.equal(schemas.ContactImportRequest.properties.contacts.minItems, 1);
  assert.equal(schemas.ContactImportRequest.properties.contacts.maxItems, 2000, 'CSV 가져오기와 같은 한도');
  assert.equal(schemas.PhoneContact.additionalProperties, false);
  assert.deepEqual(Object.keys(schemas.PhoneContact.properties), ['name', 'phone']);
  for (const name of ['ContactImport', 'ContactImportTotals', 'ContactImportRow', 'ContactImportIssue']) {
    const schema = schemas[name];
    assert.equal(schema.additionalProperties, false, name);
    assert.deepEqual([...schema.required].sort(), Object.keys(schema.properties).sort(), `${name}: 모든 칸을 보낸다`);
  }
  for (const field of ['name', 'phone', 'customerId', 'shopId']) {
    assert.ok(!(field in schemas.ContactImportRow.properties), `rows에 ${field} 없음`);
  }
  assert.deepEqual(schemas.ContactImportRowStatus.enum, ['created', 'skipped', 'error']);
  assert.deepEqual(schemas.ContactImportIssueCode.enum,
    ['NAME_REQUIRED', 'PHONE_INVALID', 'PHONE_EXISTS', 'PHONE_REPEATED', 'PHONE_MISSING', 'LANDLINE']);
});

test('종이 장부 판독 계약(W10): 멱등키 필수, 사진 1~20장, 서약, 칸은 고객 장부 CSV와 같다', () => {
  const doc = load('ledger-import.openapi.yaml');
  assert.deepEqual(ops(doc).map(({ method, path }) => `${method} ${path}`), ['post /api/ledger-imports/extract']);
  const extract = doc.paths['/api/ledger-imports/extract'].post;
  assert.equal(doc.components.parameters.IdempotencyKey.required, true);
  for (const status of ['400', '401', '403', '422', '503', 'default']) assert.equal(extract.responses[status].$ref, '#/components/responses/Error', status);
  const { schemas } = doc.components;
  const photos = schemas.LedgerExtractRequest.properties.photos;
  assert.deepEqual([photos.minItems, photos.maxItems], [1, 20]);
  assert.equal(schemas.LedgerExtractRequest.properties.pledge.const, 'agreed');
  assert.deepEqual(schemas.TallyRule.enum, ['strokes_used', 'paren_remaining', 'paren_used', 'strike_last_remaining']);
  assert.deepEqual(schemas.LedgerExtractEnvelope.properties.data.required, ['ledgerExtract'], 'data 안은 리소스 이름(R4)');
  const row = schemas.LedgerRow;
  assert.deepEqual([...row.required].sort(), Object.keys(row.properties).sort(), '모든 칸을 보낸다');
  assert.deepEqual(schemas.LedgerField.enum, ['name', 'phone', 'prepaidBalance', 'passName', 'passRemaining', 'memo']);
});

/** oneOf의 각 갈래가 받는 code 목록. code에 enum이 없으면(공통 Error) 모든 code를 받는다 → null. */
function codesOf(doc, ref) {
  const schema = resolve(doc, ref);
  const parts = schema.allOf ? schema.allOf.map((p) => (p.$ref ? resolve(doc, p.$ref) : p)) : [schema];
  const enums = parts.map((p) => p.properties?.code?.enum).filter(Boolean);
  return enums.length ? enums.flat() : null;
}
/** 실제 응답 code 하나가 oneOf 갈래 중 몇 개에 맞는지. 정확히 1이어야 계약 검증을 통과한다. */
const matchingBranches = (doc, oneOf, code) => oneOf.filter(({ $ref }) => { const codes = codesOf(doc, $ref); return codes === null || codes.includes(code); }).length;

test('문자 양식 422: 실제 응답 code마다 oneOf 갈래가 정확히 하나만 맞는다(#116 리뷰)', () => {
  const sms = load('sms.openapi.yaml');
  const { oneOf } = sms.paths['/api/sms-templates/{templateId}'].patch.responses['422'].content['application/json'].schema;
  for (const code of ['TEMPLATE_INVALID', 'VALIDATION_FAILED', 'IDEMPOTENCY_KEY_REUSED']) {
    assert.equal(matchingBranches(sms, oneOf, code), 1, code);
  }
});

test('장부 가져오기 422: 실제 응답 code마다 oneOf 갈래가 정확히 하나만 맞는다', () => {
  const imports = load('imports.openapi.yaml');
  const schemaOf = (path) => imports.paths[path].post.responses['422'].content['application/json'].schema.oneOf;
  for (const code of ['CSV_INVALID', 'VALIDATION_FAILED']) {
    assert.equal(matchingBranches(imports, schemaOf('/api/customer-imports/preview'), code), 1, `preview ${code}`);
  }
  for (const code of ['CSV_INVALID', 'VALIDATION_FAILED', 'IDEMPOTENCY_KEY_REUSED']) {
    assert.equal(matchingBranches(imports, schemaOf('/api/customer-imports'), code), 1, `import ${code}`);
  }
});

test('운영 trace 조회는 전용 Bearer와 매장·추적 ID를 요구한다', () => {
  const doc = load('ops-logs.openapi.yaml');
  const get = doc.paths['/api/ops/logs'].get;
  assert.deepEqual(get.security, [{ OpsBearer: [] }]);
  assert.deepEqual(get.parameters.map(({ name, required }) => [name, required]),
    [['tool', true], ['shop_id', true], ['trace_id', true]]);
  assert.deepEqual(get.parameters[0].schema.enum, ['trace']);
});

test('운영 trace 사건 칸은 서버 응답 칸과 같고 모두 늘 온다 (B8, #185 리뷰)', () => {
  // apps/server/test/b8-action-log-db.test.cjs의 TRACE_EVENT_FIELDS와 같은 목록. 한쪽을 바꾸면 둘 다 바꾼다.
  const fields = ['event_id', 'causation_id', 'event_type', 'result_code', 'recorded_at', 'actor', 'channel',
    'target_kind', 'target_id', 'contact_id', 'before_ref', 'after_ref', 'reason_code', 'rule_version', 'elapsed_ms'];
  const doc = load('ops-logs.openapi.yaml');
  const ok = doc.paths['/api/ops/logs'].get.responses['200'].content;
  assert.deepEqual(ok['application/json'].schema.properties.events.items, { $ref: '#/components/schemas/TraceEvent' });
  const item = doc.components.schemas.TraceEvent;
  assert.deepEqual(Object.keys(item.properties).sort(), [...fields].sort());
  assert.deepEqual([...item.required].sort(), [...fields].sort());
  const ref = doc.components.schemas.Ref;
  assert.equal(ref.additionalProperties, false);
  assert.deepEqual(Object.keys(ref.properties).sort(), ['id', 'kind', 'version']);
});

test('운영 trace 조회도 공통 응답을 고를 수 있다 — data.events만, 실패는 같은 상태로 감싼다 (api-rules R4)', () => {
  const doc = load('ops-logs.openapi.yaml');
  const get = doc.paths['/api/ops/logs'].get;
  const ok = get.responses['200'].content;
  assert.deepEqual(ok['application/json'].schema.required, ['trace_id', 'events'], '고르지 않으면 지금 모양 그대로');
  const [success, shape] = ok[ENVELOPE].schema.allOf;
  assert.deepEqual(success, { $ref: '#/components/schemas/JsonSuccess' });
  assert.deepEqual(shape.properties.data.required, ['events']);
  assert.equal(shape.properties.data.properties.trace_id, undefined, '주소에 있는 trace_id는 되풀이하지 않는다');
  assert.deepEqual(shape.properties.data.properties.events.items, { $ref: '#/components/schemas/TraceEvent' });
  for (const status of ['401', '404', '422', '503']) assert.deepEqual(get.responses[status], { $ref: '#/components/responses/NegotiatedError' });
  assert.deepEqual(doc.components.responses.NegotiatedError.content[ENVELOPE].schema, { $ref: '#/components/schemas/JsonFailure' });
});

test('매장은 세션 주소 GET /api/shop으로만 읽는다 — 웹과 앱 인증, Shop을 공통 응답 data.shop으로도 준다', () => {
  const auth = load('auth.openapi.yaml');
  const op = auth.paths['/api/shop'].get;
  assert.deepEqual(op.security, [{ ownerSession: [] }, { appBearer: [] }]);
  assert.equal(op.parameters, undefined);
  const ok = op.responses['200'].content;
  assert.equal(auth.paths['/api/shops/{shopId}'], undefined);
  assert.deepEqual(ok['application/json'], { schema: { $ref: '#/components/schemas/Shop' } });
  assert.deepEqual(ok[ENVELOPE].schema.properties.data.properties.shop, { $ref: '#/components/schemas/Shop' });
  for (const status of ['401', '403', '404', '503']) assert.deepEqual(op.responses[status], { $ref: '#/components/responses/NegotiatedError' });
});

test('세션 확인·원장 동의도 공통 응답을 고를 수 있다 — 세션은 data.session, 동의 성공은 204 그대로, 실패는 같은 상태로 감싼다', () => {
  const auth = load('auth.openapi.yaml');
  const session = auth.paths['/api/auth/session'].get;
  const ok = session.responses['200'].content;
  assert.deepEqual(ok['application/json'], { schema: { $ref: '#/components/schemas/OwnerSession' } }, '고르지 않으면 지금 모양 그대로');
  assert.deepEqual(ok[ENVELOPE].schema.properties.data.required, ['session']);
  assert.deepEqual(ok[ENVELOPE].schema.properties.data.properties.session, { $ref: '#/components/schemas/OwnerSession' });
  assert.deepEqual(auth.components.schemas.OwnerSession.required, ['shopId']);
  for (const status of ['401', '503']) assert.deepEqual(session.responses[status], { $ref: '#/components/responses/NegotiatedError' });
  const consent = auth.paths['/api/auth/consent'].post;
  assert.equal(consent.responses['204'].content, undefined, '본문 없는 성공은 감싸지 않는다');
  for (const status of ['401', '403', '409', '503']) assert.deepEqual(consent.responses[status], { $ref: '#/components/responses/NegotiatedError' });
});

test('앱 연결 코드 로그인(설계 35): 코드는 웹 쿠키만, 세션 교환은 Bearer 없이 — 둘 다 늘 공통 응답, 매장 이름은 싣지 않는다', () => {
  const auth = load('auth.openapi.yaml');
  const pair = auth.paths['/api/auth/app-pairing-codes'].post;
  assert.deepEqual(pair.security, [{ ownerSession: [] }]);
  assert.deepEqual(pair.responses['201'].content['application/json'].schema.properties.data.properties.appPairingCode.required, ['code', 'expiresAt']);
  const devices = auth.paths['/api/auth/app-devices'].get;
  assert.deepEqual(devices.security, [{ ownerSession: [] }]);
  assert.deepEqual(devices.responses['200'].content['application/json'].schema.properties.data.properties.appDevices.items.required,
    ['id', 'appVersion', 'connectedAt', 'lastSeenAt', 'lastContactReceivedAt']);
  const session = auth.paths['/api/auth/app-sessions'].post;
  assert.deepEqual(session.security, [{}]);
  const body = session.requestBody.content['application/json'].schema;
  assert.deepEqual(body.required, ['code', 'installId', 'edition', 'appVersion', 'versionCode']);
  const appSession = session.responses['201'].content['application/json'].schema.properties.data.properties.appSession;
  assert.deepEqual(appSession.required, ['token', 'expiresAt', 'deviceId']);
  assert.equal('shopName' in appSession.properties, false);
  for (const op of [pair, session]) {
    for (const [status, response] of Object.entries(op.responses)) {
      if (status !== '201') assert.deepEqual(response, { $ref: '#/components/responses/EnvelopeError' }, status);
    }
  }
  assert.ok(session.responses['429'] && session.responses['422']);
});

test('고객 메모는 주소에 있는 부모 고객 id를 응답에 다시 싣지 않는다', () => {
  const note = crm.components.schemas.CustomerNote;
  assert.deepEqual(note.required, ['id', 'content', 'createdAt']);
  assert.equal('customerId' in note.properties, false);
});

test('고객 숨김·수신 거부는 PATCH 칸이고, 옛 PUT 동작 주소 둘은 deprecated다(api-rules R2)', () => {
  const extra = crm.components.schemas.CustomerPatch.allOf[1].properties;
  assert.deepEqual([extra.active.type, extra.smsOptOut.type], ['boolean', 'boolean']);
  assert.equal(crm.paths['/api/customers/{customerId}/active'].put.deprecated, true);
  assert.equal(crm.paths['/api/customers/{customerId}/sms-opt-out'].put.deprecated, true);
});

test('S05 예약·문의 카드: 같은 대기 목록에 섞이고, 수락·문의 완료는 멱등키를 받으며, 웹 가정과 같은 칸을 쓴다', () => {
  const actions = load('actions.openapi.yaml');
  const s = actions.components.schemas;
  const items = s.CompletionActionPage.properties.items.items;
  assert.equal(items.discriminator.mapping.booking_registration, '#/components/schemas/BookingCard');
  assert.equal(items.discriminator.mapping.inquiry, '#/components/schemas/InquiryCard');
  assert.ok(s.ActionListData.properties.actions.items.anyOf.some(({ $ref }) => $ref.endsWith('/BookingCard')));

  for (const path of ['/api/actions/{id}/accept', '/api/actions/{id}/reply']) {
    const op = actions.paths[path].post;
    assert.ok(op.parameters.some(({ $ref }) => $ref === '#/components/parameters/IdempotencyKey'), path);
    assert.equal(op.responses['409'].$ref, '#/components/responses/CardConflict', path);
  }
  assert.ok(s.CardActionConflict.allOf[1].properties.code.enum.includes('CARD_EXPIRED'));

  // 웹 가정(apps/web features/cards/api.ts)의 칸이 모두 있다. 서버가 더한 칸(expiresAt, hidden)은 추가뿐이다.
  const base = s.CardBase.required;
  for (const field of ['id', 'status', 'cardVersion', 'channel', 'receivedAt', 'summary', 'customer', 'expiresAt']) assert.ok(base.includes(field), field);
  // 알림 바로 수락은 예약 카드에만 뜻이 있다(#229 리뷰).
  assert.ok(s.BookingCard.allOf[1].required.includes('quickAcceptable'));
  assert.ok(!base.includes('quickAcceptable'));
  assert.deepEqual(s.BookingCard.allOf[1].required, ['kind', 'startAt', 'durationMin', 'menu', 'menuCheck', 'menuText', 'timeCheck', 'warnings', 'quickAcceptable', 'pastVisit', 'nameMismatch']);
  // 답장 문구 모양은 서버 구현 때 정한다 — 읽는 곳 없는 replyDraft는 뺐다(#229 리뷰).
  assert.deepEqual(s.InquiryCard.allOf[1].required, ['kind', 'askedStartAt', 'suggestedReply', 'relayed']);
  // 카드 경고는 CRM BookingWarning과 같은 모양(#229 리뷰)
  const crm = load('crm.openapi.yaml').components.schemas.BookingWarning;
  assert.deepEqual(s.BookingWarningItem.required, crm.required);
  for (const code of s.BookingWarningItem.properties.code.enum) assert.ok(crm.properties.code.enum.includes(code), code);
  for (const field of ['customerName', 'customerPhone', 'startAt']) assert.ok(s.BookingChanges.properties[field], field);
  assert.equal(s.BookingChanges.additionalProperties, false);
  assert.deepEqual(s.BookingAccepted.allOf[1].required, ['kind', 'outcome', 'appointmentId', 'appointmentVersion', 'customerId', 'startAt', 'warnings', 'confirmationSms']);

  // 빈 칸 확인(M5-R17)과 결과(M5-R19)
  assert.deepEqual(s.BlankField.enum, ['customerName', 'customerPhone', 'menu']);
  assert.deepEqual(s.AcceptResult.properties.result.enum, ['as_is', 'edited']);
  assert.match(actions.paths['/api/actions/{id}/accept'].post.description, /BLANKS_UNCONFIRMED/);

  // 미리 보기는 같은 주소에서 카드 종류로 나뉜다. 상태를 바꾸지 않아 멱등키가 없다.
  const preview = actions.paths['/api/actions/{id}/preview'].post;
  assert.deepEqual(preview.requestBody.content['application/json'].schema.oneOf.map(({ $ref }) => $ref.split('/').pop()),
    ['PreviewRequest', 'BookingAcceptPreviewRequest']);
  assert.equal(preview.parameters, undefined);
  assert.equal(preview.responses['409'].$ref, '#/components/responses/CardConflict');

  // v2.6.2 A7 주소 /accept/preview는 예약 등록 카드 미리 보기만 받는 별칭이다(본문·응답·충돌이 /preview의 예약 카드와 같다).
  const acceptPreview = actions.paths['/api/actions/{id}/accept/preview'].post;
  assert.equal(acceptPreview.requestBody.content['application/json'].schema.$ref, '#/components/schemas/BookingAcceptPreviewRequest');
  assert.equal(acceptPreview.responses['200'].content['application/json'].schema.$ref, '#/components/schemas/BookingAcceptPreview');
  assert.equal(acceptPreview.parameters, undefined);
  assert.equal(acceptPreview.responses['409'].$ref, '#/components/responses/CardConflict');
});

test('S05 수락 본문은 하나의 object라 빈 칸 확인(clearedBlanks)과 누른 곳(acceptSurface)을 실제 검증기로도 보낼 수 있다 (#229 리뷰)', () => {
  const actions = load('actions.openapi.yaml');
  const s = actions.components.schemas;
  // 3.0 $ref를 풀어 draft-07 스키마로 만든다(이 본문에는 nullable이 없다).
  const inline = (node) => {
    if (Array.isArray(node)) return node.map(inline);
    if (node && typeof node === 'object') {
      if (node.$ref) return inline(s[node.$ref.split('/').pop()]);
      return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, inline(v)]));
    }
    return node;
  };
  const ajv = new Ajv({ strict: false });
  const validate = ajv.compile(inline(s.BookingAcceptRequest));
  const id = '00000000-0000-4000-8000-000000000001';
  assert.ok(validate({ cardVersion: 3, changes: {}, acceptSurface: 'web', clearedBlanks: ['menu'] }), JSON.stringify(validate.errors));
  // 알림에서 메뉴만 고른 수락(ST-M5-33, AC-M5-12)도 본문으로 보낼 수 있다.
  assert.ok(validate({ cardVersion: 3, changes: { menuId: id }, acceptSurface: 'notification' }));
  assert.equal(validate({ cardVersion: 3, changes: {}, clearedBlanks: ['menu'] }), false, 'acceptSurface는 필수');
  assert.equal(validate({ cardVersion: 3, changes: {}, via: 'web' }), false, '옛 이름 via는 받지 않는다');
  assert.equal(validate({ cardVersion: 3, changes: {}, acceptSurface: 'web', extra: 1 }), false, '모르는 칸은 거절');
  assert.equal(validate({ cardVersion: 3, changes: { unknown: 1 }, acceptSurface: 'web' }), false);
  assert.equal(validate({ cardVersion: 3, changes: {}, acceptSurface: 'web', clearedBlanks: ['startAt'] }), false, '날짜·시각은 비울 수 없다');
  const accept = actions.paths['/api/actions/{id}/accept'].post;
  assert.deepEqual(accept.responses['422'].content['application/json'].schema.oneOf.map(({ $ref }) => $ref.split('/').pop()),
    ['BlanksUnconfirmed', 'NameUnconfirmed', 'AcceptValidationFailed', 'IdempotencyKeyReused']);
  // 422 입력 오류는 공통 R5 모양 details.fields[{field, code}]
  const fieldItem = s.AcceptValidationFailed.allOf[1].properties.details.properties.fields.items;
  assert.deepEqual(fieldItem.required, ['field', 'code']);
  for (const code of ['REQUIRED', 'NOT_BLANK', 'BOTH_FILLED_AND_CLEARED', 'CUSTOMER_LOCKED']) assert.ok(fieldItem.properties.code.enum.includes(code), code);
  // 알림 수락: 메뉴가 빈 카드는 menuId 하나 허용, 오류 판정 순서
  assert.match(accept.description, /menuId 하나만 허용/);
  // 판정 순서는 모든 수락·미리 보기 공통: 카드 값에 달린 422보다 버전·만료 409가 먼저(#229 리뷰).
  assert.match(accept.description, /수락과 \/preview 모두 같음\): 본문 형식 422\(INVALID\) → 409 VERSION_CONFLICT → 409 CARD_EXPIRED → \(알림만\) 409 CARD_NOT_CLEAN\n\s*→ 카드 값에 달린 422/);
  assert.ok(s.CardActionConflict.allOf[1].properties.code.enum.includes('PHONE_IN_USE'));
  // 이름은 #217 action_logs.accept_surface와 같다
  assert.deepEqual(s.AcceptSurface.enum, ['web', 'app', 'notification']);
});


test('S05 처음 보는 손님(customer.id null) 카드·미리 보기 응답이 스키마를 통과한다 (#229 리뷰)', () => {
  const actions = load('actions.openapi.yaml');
  const s = actions.components.schemas;
  // 3.0 → draft-07: $ref를 풀고 nullable을 type 배열로 바꾼다. type 없는 nullable은 3.0에서도 무효라 바로 실패시킨다.
  const inline = (node) => {
    if (Array.isArray(node)) return node.map(inline);
    if (!node || typeof node !== 'object') return node;
    if (node.$ref) return inline(s[node.$ref.split('/').pop()]);
    const { nullable, ...rest } = node;
    const out = Object.fromEntries(Object.entries(rest).map(([k, v]) => [k, inline(v)]));
    if (nullable === true) {
      assert.ok(out.type, `nullable에는 type이 필요하다: ${JSON.stringify(node).slice(0, 120)}`);
      out.type = [out.type, 'null'];
    }
    return out;
  };
  const ajv = new Ajv({ strict: false });
  const id = '00000000-0000-4000-8000-000000000001';
  const at = '2026-12-12T05:00:00.000Z';
  const newCustomer = { id: null, name: null, phone: '01000000000', hidden: false };
  const card = {
    id, status: 'pending', cardVersion: 1, channel: 'sms', receivedAt: at, expiresAt: at, summary: '예약 요청', customerDeclined: false,
    customer: newCustomer,
    kind: 'booking_registration', quickAcceptable: false, startAt: at, durationMin: null, menu: null, menuCheck: false, menuText: null, timeCheck: null, warnings: [], pastVisit: false, nameMismatch: null,
  };
  const bookingCard = ajv.compile(inline(s.BookingCard));
  assert.ok(bookingCard(card), JSON.stringify(bookingCard.errors));
  // 원장 명령으로 생긴 문의 카드는 channel도 null이다(ST-M5-2).
  const inquiryCard = ajv.compile(inline(s.InquiryCard));
  const inquiry = { ...card, channel: null, kind: 'inquiry', askedStartAt: null, suggestedReply: 'other_time', relayed: false };
  for (const k of ['startAt', 'durationMin', 'menu', 'menuCheck', 'menuText', 'timeCheck', 'warnings', 'quickAcceptable', 'pastVisit', 'nameMismatch']) delete inquiry[k];
  assert.ok(inquiryCard(inquiry), JSON.stringify(inquiryCard.errors));
  const preview = ajv.compile(inline(s.BookingAcceptPreview));
  const created = {
    kind: 'booking_registration', result: 'as_is', editedFields: [], cardVersion: 1, customer: { id: null, name: null, phone: '01000000000', action: 'create' },
    startAt: at, durationMin: 60, menu: null, blanks: ['customerName', 'menu'], warnings: [],
    confirmationSms: { willSend: true, reason: null, scheduledAt: at },
  };
  assert.ok(preview(created), JSON.stringify(preview.errors));
  assert.equal(preview({ ...created, customer: { ...created.customer, id: 'not-a-uuid', action: 'nope' } }), false);
});

test('A6 변경·취소 카드: 같은 목록·같은 수락 주소, 대상은 하나(target) 또는 후보 최대 5(D-146), 결과는 kind로 나뉜다', () => {
  const actions = load('actions.openapi.yaml');
  const s = actions.components.schemas;
  // 3.0 → draft-07(앞 테스트와 같음): $ref를 풀고 nullable을 type 배열로.
  const inline = (node) => {
    if (Array.isArray(node)) return node.map(inline);
    if (!node || typeof node !== 'object') return node;
    if (node.$ref) return inline(s[node.$ref.split('/').pop()]);
    const { nullable, discriminator: _d, ...rest } = node;
    const out = Object.fromEntries(Object.entries(rest).map(([k, v]) => [k, inline(v)]));
    if (nullable === true) {
      assert.ok(out.type, `nullable에는 type이 필요하다: ${JSON.stringify(node).slice(0, 120)}`);
      out.type = [out.type, 'null'];
    }
    return out;
  };
  const ajv = new Ajv({ strict: false });

  // 목록: 같은 대기 목록, 모르는 kind는 건너뛰기
  const items = s.CompletionActionPage.properties.items.items;
  assert.equal(items.discriminator.mapping.booking_change, '#/components/schemas/BookingChangeCard');
  assert.equal(items.discriminator.mapping.booking_cancel, '#/components/schemas/BookingCancelCard');
  for (const name of ['BookingChangeCard', 'BookingCancelCard']) {
    assert.ok(s.ActionListData.properties.actions.items.anyOf.some(({ $ref }) => $ref.endsWith(`/${name}`)), name);
  }

  const id = (n) => `00000000-0000-4000-8000-00000000000${n}`;
  const at = '2026-12-12T05:00:00.000Z';
  const later = '2026-12-13T05:00:00.000Z';
  const target = { appointmentId: id(2), version: 4, startAt: at, durationMin: 60, menu: null };
  const base = {
    id: id(1), status: 'pending', cardVersion: 1, channel: 'sms', receivedAt: at, expiresAt: at, summary: '예약 변경 요청', customerDeclined: false,
    customer: { id: id(3), name: '손님A', phone: '01000000000', hidden: false },
  };
  const change = ajv.compile(inline(s.BookingChangeCard));
  const one = { ...base, kind: 'booking_change', target, targetCandidates: [], candidateTotal: 1, targetChanged: false,
    startAt: later, durationMin: null, menu: null, menuCheck: false, menuText: null, timeCheck: null, warnings: [] };
  assert.ok(change(one), JSON.stringify(change.errors));
  // 대상을 못 정하면 후보(최대 5)와 전체 수
  const many = { ...one, target: null, targetCandidates: [target, { ...target, appointmentId: id(4), startAt: later }], candidateTotal: 7 };
  assert.ok(change(many), JSON.stringify(change.errors));
  assert.equal(change({ ...many, targetCandidates: Array(6).fill(target) }), false, '후보는 최대 5개');
  assert.equal(change({ ...one, kind: 'booking_registration' }), false);
  // 못 맞춘 시술명도 비우지 않고 적힌 이름 그대로 + 메뉴 확인(D-155, 옵마 리뷰)
  assert.ok(change({ ...one, menu: null, menuCheck: true, menuText: '속눈썹 연장' }), JSON.stringify(change.errors));
  assert.equal(change({ ...one, menuText: undefined }), false, 'menuText 칸은 늘 온다(없으면 null)');
  // 원장이 캘린더에서 시각을 바꾼 카드: 목록이 targetChanged로 알린다(옵마 리뷰)
  assert.ok(change({ ...one, targetChanged: true }));
  assert.equal(change({ ...one, targetChanged: undefined }), false);

  const cancel = ajv.compile(inline(s.BookingCancelCard));
  const cancelCard = { ...base, kind: 'booking_cancel', target, targetCandidates: [], candidateTotal: 1, targetChanged: false };
  assert.ok(cancel(cancelCard), JSON.stringify(cancel.errors));
  assert.equal(cancel({ ...cancelCard, target: undefined }), false, 'target 칸은 늘 온다(없으면 null)');

  // 수락·미리 보기 본문은 등록 카드와 같다 — 고른 후보만 더한다
  const accept = ajv.compile(inline(s.BookingAcceptRequest));
  assert.ok(accept({ cardVersion: 1, changes: {}, acceptSurface: 'web', targetAppointmentId: id(2) }), JSON.stringify(accept.errors));
  assert.ok(accept({ cardVersion: 1, changes: { sendConfirmation: false }, acceptSurface: 'app' }));
  assert.equal(accept({ cardVersion: 1, changes: {}, acceptSurface: 'web', targetAppointmentId: 5 }), false, '고른 예약은 id 문자열');
  assert.ok(s.BookingAcceptPreviewRequest.properties.targetAppointmentId);

  // 결과는 kind로 정확히 한 갈래만 맞는다
  const sms = { willSend: true, reason: null, scheduledAt: null };
  const accepted = ajv.compile(inline({ oneOf: s.BookingCardAccepted.oneOf }));
  const results = [
    { kind: 'booking_registration', result: 'as_is', editedFields: [], outcome: 'accepted', appointmentId: id(2), appointmentVersion: 1,
      customerId: id(3), startAt: at, warnings: [], confirmationSms: sms },
    { kind: 'booking_change', result: 'edited', editedFields: ['time'], outcome: 'accepted', appointmentId: id(2), appointmentVersion: 5,
      previousStartAt: at, startAt: later, warnings: [], confirmationSms: sms },
    { kind: 'booking_cancel', result: 'as_is', editedFields: [], outcome: 'accepted', appointmentId: id(2), appointmentVersion: 5, confirmationSms: sms },
    { kind: 'booking_revert_sms', outcome: 'accepted', confirmationSms: { willSend: false, reason: 'original_not_sent', scheduledAt: null } },
    { kind: 'follow_up', outcome: 'accepted', confirmationSms: sms },
  ];
  for (const r of results) assert.ok(accepted(r), `${r.kind} ${JSON.stringify(accepted.errors)}`);
  assert.equal(accepted({ ...results[2], kind: 'booking_change' }), false);
  assert.deepEqual(Object.keys(s.BookingCardAccepted.discriminator.mapping), ['booking_registration', 'booking_change', 'booking_cancel', 'booking_revert_sms', 'follow_up']);
  assert.equal(actions.paths['/api/actions/{id}/accept'].post.responses['200'].content['application/json'].schema.$ref, '#/components/schemas/BookingCardAccepted');

  const preview = actions.paths['/api/actions/{id}/preview'].post.responses['200'].content['application/json'].schema.oneOf.map(({ $ref }) => $ref.split('/').pop());
  assert.deepEqual(preview, ['CompletionPreview', 'BookingAcceptPreview', 'BookingChangePreview', 'BookingCancelPreview']);
  const cancelPreview = ajv.compile(inline(s.BookingCancelPreview));
  assert.ok(cancelPreview({ kind: 'booking_cancel', result: 'as_is', editedFields: [], cardVersion: 1, target, confirmationSms: sms }), JSON.stringify(cancelPreview.errors));

  // 오류: 대상 예약이 바뀜(409), 알림 바로 수락 안 함(KIND), 이 카드에서 못 고치는 칸(422 NOT_ALLOWED)
  const conflict = s.CardActionConflict;
  assert.ok(conflict.allOf[1].properties.code.enum.includes('TARGET_CHANGED'));
  for (const reason of ['KIND', 'MENU_CHECK']) assert.ok(conflict.allOf[1].properties.details.properties.reasons.items.enum.includes(reason), reason);
  const acceptDoc = actions.paths['/api/actions/{id}/accept'].post.description;
  // D-158: 취소됐으면 치우기만, 손으로 바꿨으면 한 번 막고 새 판으로 다시 수락.
  assert.match(acceptDoc, /예정이 아니면\(취소·되돌림\) 409 TARGET_CANCELLED/);
  assert.match(acceptDoc, /details\.cardVersion으로 알려 줍니다/);
  assert.match(acceptDoc, /메모만 고쳐도\) 409 TARGET_CHANGED/);
  assert.match(actions.paths['/api/actions/{id}/preview'].post.description, /targetAppointmentId가 없으면 422 REQUIRED/);
  assert.equal(s.BookingAcceptRequest.properties.targetAppointmentId.$ref, undefined, '$ref 옆 description은 3.0에서 무시돼 펼쳐 적는다');
  assert.match(conflict.description, /모르는 code·reason/);
  // 대상 고르기 422가 먼저, 잠금 안 대상 재확인 409가 마지막(리뷰 🟡2)
  assert.match(actions.paths['/api/actions/{id}/accept'].post.description, /409 PHONE_IN_USE\n\s*→ \(변경·취소 카드\) 잠금 안에서 대상 예약을 다시 읽어 409 TARGET_CANCELLED·TARGET_CHANGED/);
  assert.ok(s.AcceptValidationFailed.allOf[1].properties.details.properties.fields.items.properties.code.enum.includes('NOT_ALLOWED'));
  // 만료(D-144·D-157)
  assert.match(s.CardBase.properties.expiresAt.description, /취소 카드는 대상 예약 시각\(D-144\)/);
  assert.match(s.CardBase.properties.expiresAt.description, /늦은 시각입니다\(D-157\)/);
});
