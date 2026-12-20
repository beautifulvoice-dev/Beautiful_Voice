// BEA-176 예약 등록·상세·변경 API — 실제 PostgreSQL + Nest 앱으로 계약 #42의 appointments 동작을 확인한다.
// 수용 기준(설계 04): 같은 담당자 겹침 거부·다른 담당자 허용 / 영업시간·휴무(관리 구간만) / 매장 간 참조 거부 /
// 중복 전송 / 동시 저장(DB 제약이 최종 판정) / 오래된 version / 변경 때 D2 재검사 범위. 합성 데이터만 쓴다(절대 규칙 8).
require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test, before, after } = require('node:test');
const { Module } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const { Client } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');
const { ApiExceptionFilter } = require('../dist/common/api-exception.filter.js');
const { lockShopWrites } = require('../dist/common/shop-lock.js');
const { AppointmentM1Controller } = require('../dist/appointments-m1/appointment-m1.controller.js');
const { AppointmentM1Service } = require('../dist/appointments-m1/appointment-m1.service.js');
const { APP_SESSION_PURPOSE, signCookie } = require('../dist/owner-session.js');
const { SettingsController } = require('../dist/settings/settings.controller.js');
const { SettingsService } = require('../dist/settings/settings.service.js');

const SECRET = 'ef'.repeat(32);
const env = {
  KAKAO_CLIENT_ID: 'test-app', KAKAO_CLIENT_SECRET: 'test-secret',
  KAKAO_REDIRECT_URI: 'https://example.test/api/auth/kakao/callback', BV_SESSION_SECRET: SECRET,
};
const savedEnv = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const [shopA, shopB, userA, userB, customerA, customerOff, customerB, staff1, staff2, staffOff, staffB, menuA, menuB] =
  Array.from({ length: 13 }, () => randomUUID());
let app;
let base;

before(async () => {
  Object.assign(process.env, env);
  await admin.connect();
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, 'Synthetic A'), ($2, 'Synthetic B')", [shopA, shopB]);
  await admin.query('INSERT INTO crm.shop_member (shop_id, user_id) VALUES ($1, $2), ($3, $4)', [shopA, userA, shopB, userB]);
  await admin.query(`INSERT INTO crm.customer (id, shop_id, name, created_source, active, deactivated_at) VALUES
    ($1, $4, '합성 고객', 'web_manual', true, NULL), ($2, $4, '합성 휴면', 'web_manual', false, now()), ($3, $5, '합성 B', 'web_manual', true, NULL)`,
  [customerA, customerOff, customerB, shopA, shopB]);
  await admin.query(`INSERT INTO crm.staff (id, shop_id, name, active) VALUES
    ($1, $5, 'S1', true), ($2, $5, 'S2', true), ($3, $5, 'S-off', false), ($4, $6, 'SB', true)`,
  [staff1, staff2, staffOff, staffB, shopA, shopB]);
  await admin.query("INSERT INTO crm.menu (id, shop_id, name) VALUES ($1, $3, '합성 관리'), ($2, $4, 'B 관리')", [menuA, menuB, shopA, shopB]);
  // 월~토 10:00~20:00(서울), 일요일은 키 없음 = 휴무. 12/25(금)는 공휴일 휴무.
  // 토요일만 휴게 없이 맞닿은 구간 + 실제 휴게(15:00~16:00) — 설정 API가 이렇게 저장한다(#55 리뷰).
  const week = Object.fromEntries([1, 2, 3, 4, 5].map((d) => [d, [{ open: '10:00', close: '20:00' }]]));
  week[6] = [{ open: '10:00', close: '13:00' }, { open: '13:00', close: '15:00' }, { open: '16:00', close: '20:00' }];
  await admin.query('UPDATE crm.shop SET business_hours = $2 WHERE id = $1', [shopA, JSON.stringify(week)]);
  await admin.query("INSERT INTO crm.shop_closure (shop_id, kind, start_date, end_date) VALUES ($1, 'holiday', '2026-12-25', '2026-12-25')", [shopA]);

  class TestModule {}
  Module({ controllers: [AppointmentM1Controller, SettingsController], providers: [DatabaseService, AppointmentM1Service, SettingsService] })(TestModule);
  app = await NestFactory.create(TestModule, { logger: false });
  app.useGlobalFilters(new ApiExceptionFilter());
  await app.listen(0, '127.0.0.1');
  base = await app.getUrl();
});

after(async () => {
  await app?.close();
  try {
    for (const table of ['idempotency_key', 'event_log', 'appointment', 'staff', 'menu', 'customer', 'shop_closure', 'shop_member']) {
      await admin.query(`DELETE FROM crm.${table} WHERE shop_id IN ($1, $2)`, [shopA, shopB]);
    }
    await admin.query('DELETE FROM crm.shop WHERE id IN ($1, $2)', [shopA, shopB]);
  } finally {
    await admin.end();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

const cookieOf = (user, shop) => 'bv_session=' + signCookie(Buffer.from(SECRET, 'hex'), 'owner-session', `${user}:${shop}`, 600);
const ownerA = cookieOf(userA, shopA);
const ownerB = cookieOf(userB, shopB);
const A = '/api/appointments';

async function call(method, path, { cookie = ownerA, bearer, accept, body, key = randomUUID() } = {}) {
  const headers = cookie ? { Cookie: cookie } : {};
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
  if (accept) headers.Accept = accept;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (key && method !== 'GET') headers['Idempotency-Key'] = key;
  const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return {
    status: res.status, body: text ? JSON.parse(text) : null, replayed: res.headers.get('idempotent-replayed'),
    type: res.headers.get('content-type')?.split(';')[0],
  };
}
// 서울 시각으로 적는다. 2026-12-01은 화요일.
const at = (day, hhmm) => `2026-12-${day}T${hhmm}:00+09:00`;
const book = (overrides) => call('POST', A, { body: { customerId: customerA, staffId: staff1, startAt: at('01', '10:00'), durationMin: 60, ...overrides } });
const patch = (id, body, opts = {}) => call('PATCH', `${A}/${id}`, { body, ...opts });

const warn = (res) => res.body.warnings.map((w) => [w.code, ...w.relatedIds]);

test('등록 201 → 상세 조회가 같은 값(UTC 저장, 정리 기본 0, 메뉴 이름 스냅샷, 경고·차단·겹침 빈 배열)', async () => {
  const created = await book({ startAt: at('02', '10:00'), menuId: menuA, memo: ' 첫 방문 ' });
  assert.equal(created.status, 201);
  const { id, version, createdAt, updatedAt, warnings, ...rest } = created.body;
  assert.equal(version, 1);
  assert.ok(id && createdAt && updatedAt);
  assert.deepEqual(warnings, []);
  assert.deepEqual(rest, {
    customerId: customerA, menuId: menuA, staffId: staff1, startAt: '2026-12-02T01:00:00.000Z', durationMin: 60, cleanupMin: 0, prepMin: 0,
    memo: '첫 방문', status: 'scheduled', customerName: '합성 고객', menuName: '합성 관리', blockedBy: [], overlappingAppointmentIds: [],
  });
  const view = { ...created.body };
  delete view.warnings;
  assert.deepEqual((await call('GET', `${A}/${id}`)).body, view, '조회는 warnings 없이 같은 예약');
  // 메뉴 이름이 바뀌어도 예약에는 저장할 때의 이름이 남는다(015 스냅샷).
  await admin.query("UPDATE crm.menu SET name = '합성 관리(새 이름)' WHERE id = $1", [menuA]);
  assert.equal((await call('GET', `${A}/${id}`)).body.menuName, '합성 관리');
  await admin.query("UPDATE crm.menu SET name = '합성 관리' WHERE id = $1", [menuA]);
  // 다른 매장 원장이 남의 예약 id를 물으면 세션의 자기 매장 기준 404
  const foreign = await call('GET', `${A}/${id}`, { cookie: ownerB });
  assert.equal(foreign.status, 404);
  assert.equal(foreign.body.code, 'NOT_FOUND');
  assert.equal((await call('GET', `${A}/not-a-uuid`)).status, 404);
});

test('M1 API 등록·수정·상태 변경은 원자적으로 이력이 남고 앱은 직접 추가할 수 없다', async () => {
  const created = await book({ startAt: at('09', '10:00'), memo: '이전 메모' });
  assert.equal(created.status, 201);
  const { id } = created.body;
  const updated = await patch(id, { version: 1, memo: '수정한 메모' });
  assert.equal(updated.status, 200);
  const cancelled = await call('PATCH', `${A}/${id}`, { body: { version: 2, status: 'cancelled' } });
  assert.equal(cancelled.status, 200);

  const appDb = new DatabaseService();
  try {
    await appDb.withShop(shopA, async (client) => {
      const { rows } = await client.query(
        `SELECT (detail->>'version')::integer AS version, result_code AS event_type, detail->'before'->>'memo' AS old_memo,
                detail->'after'->>'status' AS status, expires_at
         FROM crm.event_log WHERE event_type = 'appointment_history' AND target_id = $1 ORDER BY 1`, [id],
      );
      assert.deepEqual(rows, [
        { version: 1, event_type: 'created', old_memo: null, status: 'scheduled', expires_at: null },
        { version: 2, event_type: 'updated', old_memo: '이전 메모', status: 'scheduled', expires_at: null },
        { version: 3, event_type: 'status_changed', old_memo: '수정한 메모', status: 'cancelled', expires_at: null },
      ]);
    });
    await appDb.withShop(shopB, async (client) => {
      assert.equal((await client.query("SELECT 1 FROM crm.event_log WHERE event_type = 'appointment_history' AND target_id = $1", [id])).rowCount, 0);
    });
    await assert.rejects(appDb.withShop(shopA, (client) =>
      client.query(`INSERT INTO crm.event_log (shop_id, trace_id, event_type, result_code, target_kind, target_id, expires_at, detail)
        VALUES ($1, gen_random_uuid(), 'appointment_history', 'created', 'appointment', $2, NULL, '{"version":9,"before":null,"after":{}}')`,
      [shopA, id])), { code: '42501' }, '예약 이력은 트리거만 쓴다');
  } finally {
    await appDb.onModuleDestroy();
  }
});

test('예약 겹침은 저장 + OVERLAP_APPOINTMENT: 같은 담당자·정리 시간 포함, 다른 담당자는 경고 없음, 맞닿으면 없음', async () => {
  const first = await book({ startAt: at('03', '11:00') });
  assert.deepEqual(warn(first), []);
  const clash = await book({ startAt: at('03', '10:00'), durationMin: 40, cleanupMin: 30 }); // 점유 ~11:10 → 11:00~12:00과 겹침
  assert.equal(clash.status, 201);
  assert.deepEqual(warn(clash), [['OVERLAP_APPOINTMENT', first.body.id]]);
  assert.deepEqual(clash.body.overlappingAppointmentIds, [first.body.id]);
  assert.deepEqual((await call('GET', `${A}/${first.body.id}`)).body.overlappingAppointmentIds, [clash.body.id], '상대 예약 상세에도 보인다');
  assert.deepEqual(warn(await book({ startAt: at('03', '11:00'), staffId: staff2 })), [], '다른 지정 담당자끼리는 경고 없음');
  const touching = await book({ startAt: at('03', '12:00'), durationMin: 30, cleanupMin: 10 });
  assert.deepEqual(warn(touching), [], '끝과 시작이 맞닿으면 겹침 아님');
});

test('담당자 미지정(생략·null)은 누구와도 겹친다, 옛 이름 prepMin도 정리 시간으로 받는다(S3 전환)', async () => {
  const unassigned = await call('POST', A, { body: { customerId: customerA, startAt: at('14', '10:00'), durationMin: 60, prepMin: 15 } });
  assert.equal(unassigned.status, 201);
  assert.deepEqual([unassigned.body.staffId, unassigned.body.cleanupMin, unassigned.body.prepMin], [null, 15, 15]);
  const s1 = await book({ startAt: at('14', '10:30') });
  const s2 = await book({ startAt: at('14', '11:00'), staffId: staff2 }); // 미지정 점유 ~11:15와 겹침
  assert.deepEqual(warn(s1), [['OVERLAP_APPOINTMENT', unassigned.body.id]]);
  assert.deepEqual(warn(s2), [['OVERLAP_APPOINTMENT', unassigned.body.id]], 's1과는 다른 담당자라 경고 없음');
  const both = await book({ startAt: at('14', '10:45'), staffId: null });
  assert.deepEqual(warn(both), [['OVERLAP_APPOINTMENT', unassigned.body.id, s1.body.id, s2.body.id]]);
  const dup = await call('POST', A, { body: { customerId: customerA, startAt: at('14', '15:00'), durationMin: 60, prepMin: 5, cleanupMin: 5 } });
  assert.deepEqual(dup.body.details.fields, [{ field: 'prepMin', code: 'DUPLICATE_FIELD' }]);
  // 수정: 생략은 그대로, null은 해제
  const kept = await patch(s1.body.id, { version: 1, memo: '담당자 그대로' });
  assert.equal(kept.body.staffId, staff1);
  const released = await patch(s1.body.id, { version: 2, staffId: null });
  assert.equal(released.body.staffId, null);
  assert.deepEqual(warn(released), [['OVERLAP_APPOINTMENT', unassigned.body.id, both.body.id, s2.body.id]]);
});

test('담당자 필수 설정: 새 예약·시간·담당자 변경에서 미지정이면 422 staffId REQUIRED, 기존 미지정 예약의 메모 수정은 허용', async () => {
  const old = await call('POST', A, { body: { customerId: customerA, startAt: at('15', '10:00'), durationMin: 60 } });
  await admin.query('UPDATE crm.shop SET require_staff_selection = true WHERE id = $1', [shopA]);
  try {
    const required = await call('POST', A, { body: { customerId: customerA, startAt: at('15', '12:00'), durationMin: 60 } });
    assert.equal(required.status, 422);
    assert.deepEqual(required.body, { code: 'VALIDATION_FAILED', message: '담당자를 선택해 주세요.', details: { fields: [{ field: 'staffId', code: 'REQUIRED' }] } });
    assert.equal((await patch(old.body.id, { version: 1, memo: '메모만' })).status, 200);
    assert.deepEqual((await patch(old.body.id, { version: 2, startAt: at('15', '11:00') })).body.details.fields, [{ field: 'staffId', code: 'REQUIRED' }]);
    const assigned = await book({ startAt: at('15', '14:00') });
    assert.deepEqual((await patch(assigned.body.id, { version: 1, staffId: null })).body.details.fields, [{ field: 'staffId', code: 'REQUIRED' }]);
    assert.equal((await patch(old.body.id, { version: 2, staffId: staff1, startAt: at('15', '11:00') })).status, 200, '담당자를 고르면 된다');
  } finally {
    await admin.query('UPDATE crm.shop SET require_staff_selection = false WHERE id = $1', [shopA]);
  }
});

test('담당자 필수 설정이 예약보다 먼저 잠금을 기다리면 뒤의 미지정 예약은 거부된다', async () => {
  const blocker = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
  const requests = [];
  await blocker.connect();
  try {
    await blocker.query('BEGIN');
    const { rows: [{ pid }] } = await blocker.query('SELECT pg_backend_pid() AS pid');
    await lockShopWrites(blocker, shopA);
    const waitForRequests = async (expected) => {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const { rows: [{ waiting }] } = await admin.query(
          `SELECT count(*)::int AS waiting
             FROM pg_locks held JOIN pg_locks waiter
               USING (locktype, database, classid, objid, objsubid)
            WHERE held.pid = $1 AND held.locktype = 'advisory' AND held.granted AND NOT waiter.granted`, [pid]);
        if (waiting === expected) return;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.fail(`같은 매장 쓰기 잠금에서 요청 ${expected}건이 대기해야 한다`);
    };

    requests.push(call('PUT', '/api/settings/appointment-rules', { body: { requireStaffSelection: true } }));
    await waitForRequests(1);
    requests.push(book({ staffId: null, startAt: at('17', '14:00') }));
    await waitForRequests(2);
    await blocker.query('COMMIT');

    const [rule, reservation] = await Promise.all(requests);
    assert.deepEqual([rule.status, rule.body], [200, { requireStaffSelection: true, ledgerMoveUntil: null }]);
    assert.deepEqual([reservation.status, reservation.body.details.fields], [422, [{ field: 'staffId', code: 'REQUIRED' }]]);
  } finally {
    await blocker.query('ROLLBACK').catch(() => {});
    await Promise.allSettled(requests);
    await blocker.end();
    await admin.query('UPDATE crm.shop SET require_staff_selection = false WHERE id = $1', [shopA]);
  }
});

test('영업시간 밖·휴무도 저장 + 경고(시술 구간 기준) — 정리만 마감 뒤로 넘어가면 경고 없음', async () => {
  const late = await book({ startAt: at('04', '19:30') });
  assert.deepEqual([late.status, ...warn(late)], [201, ['OUTSIDE_BUSINESS_HOURS']]);
  assert.deepEqual(warn(await book({ startAt: at('04', '09:30'), staffId: staff2 })), [['OUTSIDE_BUSINESS_HOURS']]);
  assert.deepEqual(warn(await book({ startAt: at('06', '12:00') })), [['CLOSED_DAY']], '일요일(영업시간 없음)');
  assert.deepEqual(warn(await book({ startAt: at('25', '12:00') })), [['CLOSED_DAY']], '공휴일 휴무');
  assert.deepEqual(warn(await book({ startAt: at('04', '12:00'), cleanupMin: 30 })), []);
  const cleanupAfterClose = await book({ startAt: at('04', '17:00'), durationMin: 180, cleanupMin: 30, staffId: staff2 });
  assert.deepEqual(warn(cleanupAfterClose), [], '20:00 마감에 시술이 끝나면 정리는 넘어가도 된다');
  // 겹침과 휴무가 동시에: 저장되고 둘 다 알린다
  const sunday = await book({ startAt: at('06', '12:30') });
  assert.deepEqual(warn(sunday).map((w) => w[0]), ['OVERLAP_APPOINTMENT', 'CLOSED_DAY']);
});

test('맞닿은 영업 구간에 걸친 시술은 경고 없음, 실제 휴게 공백에 걸치면 OUTSIDE_BUSINESS_HOURS(#55 리뷰)', async () => {
  assert.deepEqual(warn(await book({ startAt: at('12', '12:30') })), [], '13:00에 맞닿은 두 구간은 이어진 영업시간');
  const gap = await book({ startAt: at('12', '14:30'), staffId: staff2 });
  assert.deepEqual([gap.status, ...warn(gap)], [201, ['OUTSIDE_BUSINESS_HOURS']]);
});

test('다른 매장·비활성 참조와 형식 오류는 422 VALIDATION_FAILED(ASSUMPTION D3)', async () => {
  const foreign = await book({ customerId: customerB, staffId: staffB, menuId: menuB, startAt: at('05', '10:00') });
  assert.equal(foreign.status, 422);
  assert.deepEqual(foreign.body.details.fields, [
    { field: 'customerId', code: 'NOT_FOUND' }, { field: 'staffId', code: 'NOT_FOUND' }, { field: 'menuId', code: 'NOT_FOUND' }]);
  const inactive = await book({ customerId: customerOff, staffId: staffOff, startAt: at('05', '10:00') });
  assert.deepEqual(inactive.body.details.fields, [{ field: 'customerId', code: 'INACTIVE' }, { field: 'staffId', code: 'INACTIVE' }]);
  const bad = await call('POST', A, { body: { customerId: 'x', staffId: 1, startAt: '2026-12-05T10:00:00', durationMin: 4, cleanupMin: 181, status: 'completed' } });
  assert.equal(bad.status, 422);
  assert.deepEqual(bad.body.details.fields, [
    { field: 'status', code: 'UNKNOWN_FIELD' }, { field: 'customerId', code: 'INVALID_ID' }, { field: 'staffId', code: 'INVALID_ID' },
    { field: 'startAt', code: 'INVALID_DATETIME' }, { field: 'durationMin', code: 'INVALID_MINUTES' }, { field: 'cleanupMin', code: 'INVALID_MINUTES' }]);
  assert.equal((await book({ startAt: at('05', '10:00'), durationMin: 601 })).body.details.fields[0].code, 'INVALID_MINUTES');
  assert.equal((await book({ startAt: '2026-02-30T10:00:00+09:00' })).body.details.fields[0].code, 'INVALID_DATETIME');
  const { rows: [{ count }] } = await admin.query("SELECT count(*)::int FROM crm.appointment WHERE shop_id = $1 AND start_at::date = '2026-12-05'", [shopA]);
  assert.equal(count, 0);
});

test('같은 키·같은 요청은 같은 응답 재생, 같은 키·다른 요청은 422', async () => {
  const key = randomUUID();
  const body = { customerId: customerA, staffId: staff1, startAt: at('07', '10:00'), durationMin: 30 };
  const first = await call('POST', A, { body, key });
  const again = await call('POST', A, { body, key });
  assert.equal(again.status, 201);
  assert.equal(again.replayed, 'true');
  assert.deepEqual(again.body, first.body);
  const reused = await call('POST', A, { body: { ...body, durationMin: 45 }, key });
  assert.equal(reused.status, 422);
  assert.equal(reused.body.code, 'IDEMPOTENCY_KEY_REUSED');
  const { rows } = await admin.query("SELECT id FROM crm.appointment WHERE shop_id = $1 AND start_at = '2026-12-07T01:00:00Z'", [shopA]);
  assert.equal(rows.length, 1);
  assert.equal((await call('POST', A, { body, key: null })).body.code, 'INVALID_IDEMPOTENCY_KEY');
});

// 015에서 배타 제약을 없앴다 — 동시 저장은 매장 쓰기 잠금(lockShopWrites)이 줄 세우고, 뒤 요청은 먼저 커밋된 예약을 보고 판정한다.
test('동시 저장 8건: 모두 저장되고, 잠금 순서상 뒤 요청일수록 앞서 커밋된 예약을 경고로 받는다', async () => {
  const results = await Promise.all(Array.from({ length: 8 }, (_, i) =>
    book({ startAt: at('09', '10:00'), durationMin: 60 + i })));
  assert.ok(results.every((r) => r.status === 201));
  const counts = results.map((r) => r.body.warnings[0]?.relatedIds.length ?? 0).sort();
  assert.deepEqual(counts, [0, 1, 2, 3, 4, 5, 6, 7], '각 요청은 자기보다 먼저 커밋된 예약을 모두 본다');
});

test('미리 보기: 저장과 같은 경고, 아무것도 쓰지 않는다, 수정은 현재 값에 합치고 자신은 뺀다, 오래된 version 409', async () => {
  const preview = (body, opts = {}) => call('POST', `${A}/preview-warnings`, { body, key: null, ...opts });
  const base = await book({ startAt: at('16', '10:00') });
  const draft = { customerId: customerA, staffId: staff1, startAt: at('16', '10:30'), durationMin: 60 };
  const before = (await admin.query('SELECT (SELECT count(*) FROM crm.appointment WHERE shop_id = $1)::int AS a, (SELECT count(*) FROM crm.idempotency_key WHERE shop_id = $1)::int AS k', [shopA])).rows[0];
  const shown = await preview(draft);
  assert.deepEqual([shown.status, shown.body], [200, { warnings: [{ code: 'OVERLAP_APPOINTMENT', relatedIds: [base.body.id] }] }]);
  const noCustomer = { ...draft };
  delete noCustomer.customerId;
  const withoutCustomer = await preview(noCustomer);
  assert.deepEqual([withoutCustomer.status, withoutCustomer.body], [200, shown.body], '고객을 고르기 전에도 같은 경고(저장은 customerId 필수)');
  assert.deepEqual((await call('POST', A, { body: noCustomer })).body.details.fields, [{ field: 'customerId', code: 'REQUIRED' }]);
  const after = (await admin.query('SELECT (SELECT count(*) FROM crm.appointment WHERE shop_id = $1)::int AS a, (SELECT count(*) FROM crm.idempotency_key WHERE shop_id = $1)::int AS k', [shopA])).rows[0];
  assert.deepEqual(after, before, '예약·멱등 데이터를 쓰지 않는다');
  const savedNow = await call('POST', A, { body: draft });
  assert.deepEqual(savedNow.body.warnings, shown.body.warnings, '상태가 같으면 저장 결과도 같다');

  const edit = await preview({ appointmentId: base.body.id, version: 1, startAt: at('16', '11:00') });
  assert.deepEqual(edit.body, { warnings: [{ code: 'OVERLAP_APPOINTMENT', relatedIds: [savedNow.body.id] }] }, '자기 자신은 빼고 새 시간으로');
  assert.deepEqual((await preview({ appointmentId: base.body.id, version: 1, startAt: at('16', '19:30') })).body.warnings,
    [{ code: 'OUTSIDE_BUSINESS_HOURS', relatedIds: [] }]);
  const stale = await preview({ appointmentId: base.body.id, version: 9, memo: 'x' });
  assert.deepEqual([stale.status, stale.body.code, stale.body.details], [409, 'VERSION_CONFLICT', { currentVersion: 1 }]);
  const missing = await preview({ appointmentId: randomUUID(), version: 1 });
  assert.deepEqual([missing.status, missing.body.details.fields], [422, [{ field: 'appointmentId', code: 'NOT_FOUND' }]]);
  const otherShop = await preview({ ...draft, customerId: customerB });
  assert.deepEqual(otherShop.body.details.fields, [{ field: 'customerId', code: 'NOT_FOUND' }]);
  const foreignOwner = await preview(draft, { cookie: ownerB });
  assert.equal(foreignOwner.status, 422);
  assert.ok(foreignOwner.body.details.fields.some(({ field, code }) => field === 'customerId' && code === 'NOT_FOUND'), '다른 매장 원장에게 A 고객은 없다');
});

test('변경: 자기 자신과는 겹치지 않고 조금 옮길 수 있다, 오래된 version은 409, 보낸 필드만 바뀐다', async () => {
  const made = await book({ startAt: at('10', '10:00'), menuId: menuA, memo: '그대로' });
  const moved = await patch(made.body.id, { version: 1, startAt: at('10', '10:15') });
  assert.equal(moved.status, 200);
  assert.equal(moved.body.version, 2);
  assert.equal(moved.body.startAt, '2026-12-10T01:15:00.000Z');
  assert.equal(moved.body.memo, '그대로');
  assert.equal(moved.body.menuId, menuA);
  const stale = await patch(made.body.id, { version: 1, memo: '늦은 수정' });
  assert.equal(stale.status, 409);
  assert.deepEqual(stale.body.details, { currentVersion: 2 });
  assert.equal((await patch(made.body.id, { memo: 'x' })).body.details.fields[0].code, 'REQUIRED');
  const mixed = await patch(made.body.id, { version: 2, status: 'cancelled', memo: 'x' });
  assert.equal(mixed.status, 422);
  assert.deepEqual(mixed.body.details.fields, [{ field: 'memo', code: 'UNKNOWN_FIELD' }]);
  const cleared = await patch(made.body.id, { version: 2, menuId: null, memo: null });
  assert.deepEqual([cleared.body.menuId, cleared.body.menuName, cleared.body.memo, cleared.body.version], [null, null, null, 3]);
  assert.equal((await patch(randomUUID(), { version: 1, memo: 'x' })).status, 404);
  assert.equal((await patch(made.body.id, { version: 3, memo: 'x' }, { cookie: ownerB })).status, 404);
});

test('변경 재판정 범위(D2): 메모만은 판정 없음, 정리만은 겹침만, 길이가 마감을 넘으면 영업시간 경고', async () => {
  // 영업시간을 줄이기 전에 만들어진 예약 — 일요일 행을 직접 넣는다(파생 S2: 기존 예약은 그대로 남는다).
  const { rows: [{ id: sunday }] } = await admin.query(`INSERT INTO crm.appointment (shop_id, customer_id, staff_id, start_at, duration_min, created_source)
    VALUES ($1, $2, $3, '2026-12-13T01:00:00Z', 60, 'web_manual') RETURNING id`, [shopA, customerOff, staffOff]);
  assert.deepEqual(warn(await patch(sunday, { version: 1, memo: '메모만' })), [], '비활성 고객·담당자의 기존 예약도 메모는 고친다');
  assert.deepEqual(warn(await patch(sunday, { version: 2, cleanupMin: 15 })), [], '정리만 바꾸면 영업시간을 보지 않는다');
  assert.deepEqual(warn(await patch(sunday, { version: 3, durationMin: 90 })), [['CLOSED_DAY']], '종료가 바뀌면 재판정');
  assert.deepEqual((await patch(sunday, { version: 4, staffId: staffOff, customerId: customerOff, memo: '같은 값' })).status, 200,
    '같은 참조를 다시 보내는 것은 바꾸는 것이 아니다');

  const a = await book({ startAt: at('11', '10:00') });
  const b = await book({ startAt: at('11', '11:00') });
  const cleanupClash = await patch(a.body.id, { version: 1, cleanupMin: 30 }); // a 점유 ~11:30 → b(11:00~)와 겹침
  assert.deepEqual([cleanupClash.status, ...warn(cleanupClash)], [200, ['OVERLAP_APPOINTMENT', b.body.id]]);
  assert.deepEqual(warn(await patch(b.body.id, { version: 1, durationMin: 600 })), [['OVERLAP_APPOINTMENT', a.body.id], ['OUTSIDE_BUSINESS_HOURS']]);
  assert.equal((await patch(b.body.id, { version: 2, staffId: staffOff })).body.details.fields[0].code, 'INACTIVE');
  assert.equal((await patch(b.body.id, { version: 2, customerId: customerB })).body.details.fields[0].code, 'NOT_FOUND');
  const toOther = await patch(b.body.id, { version: 2, staffId: staff2, durationMin: 60, startAt: at('11', '10:00') });
  assert.deepEqual([toOther.status, ...warn(toOther)], [200], '다른 담당자로 옮기면 같은 시각도 경고 없음');
  assert.deepEqual(warn(await patch(b.body.id, { version: 3, staffId: staff1 })), [['OVERLAP_APPOINTMENT', a.body.id]]);
});

// ADR-0009 B단계: 세션 주소(/api/appointments) + 옛 주소 별칭. 다른 매장은 현행대로 404.
const S = '/api/appointments';
const ENVELOPE = 'application/vnd.beautifulvoice.envelope+json';
const appToken = (user, shop) => signCookie(Buffer.from(SECRET, 'hex'), APP_SESSION_PURPOSE, `${user}:${shop}`, 600);
const countA = async () => (await admin.query('SELECT count(*)::int AS n FROM crm.appointment WHERE shop_id = $1', [shopA])).rows[0].n;

test('세션 주소: 쿠키·앱 Bearer 200, Accept: application/json은 지금 모양, 공통 Accept는 success·data·error', async () => {
  const body = { customerId: customerA, staffId: staff1, startAt: at('22', '10:00'), durationMin: 60 };
  const created = await call('POST', S, { body, accept: 'application/json' });
  assert.deepEqual([created.status, created.type, created.body.success], [201, 'application/json', undefined]);
  assert.deepEqual(created.body.warnings, []);
  const id = created.body.id;
  const viaApp = await call('GET', `${S}/${id}`, { cookie: null, bearer: appToken(userA, shopA) });
  assert.equal(viaApp.status, 200);
  assert.deepEqual(viaApp.body, (await call('GET', `${A}/${id}`)).body);

  const wrapped = await call('POST', S, { body: { ...body, staffId: staff2 }, accept: ENVELOPE });
  assert.deepEqual([wrapped.status, wrapped.type, wrapped.body.success, wrapped.body.error], [201, ENVELOPE, true, null]);
  assert.deepEqual(Object.keys(wrapped.body.data).sort(), ['appointment', 'warnings']);
  assert.equal(wrapped.body.data.appointment.warnings, undefined, 'warnings는 appointment와 형제');
  const detail = await call('GET', `${S}/${id}`, { accept: ENVELOPE });
  assert.deepEqual(detail.body.data, { appointment: viaApp.body });
  const preview = await call('POST', `${S}/preview-warnings`, { body, key: null, accept: ENVELOPE });
  assert.deepEqual(preview.body.data.warnings.map((w) => [w.code, ...w.relatedIds]), [['OVERLAP_APPOINTMENT', id]]);
  const edited = await call('PATCH', `${S}/${id}`, { body: { version: 1, memo: '합성 세션 수정' }, accept: ENVELOPE });
  assert.deepEqual([edited.status, edited.body.data.appointment.version, edited.body.data.warnings], [200, 2, []]);
  const done = await call('PATCH', `${S}/${id}`, { body: { version: 2, status: 'cancelled' }, accept: ENVELOPE });
  assert.equal(done.body.data.appointment.status, 'cancelled');
  const stale = await call('PATCH', `${S}/${id}`, { body: { version: 1, memo: '늦은 수정' }, accept: ENVELOPE });
  assert.deepEqual([stale.status, stale.type, stale.body.success, stale.body.data, stale.body.error.code], [409, ENVELOPE, false, null, 'VERSION_CONFLICT']);
  // 상태 PUT·캘린더 묶음 조회·옛 주소(/api/shops/{shopId}/…)는 없다(ADR-0009, 상태는 PATCH로 바꾼다).
  assert.equal((await call('PUT', `${S}/${id}/status`, { body: { version: 3, status: 'scheduled' } })).status, 404);
  assert.equal((await call('GET', '/api/calendar?from=2026-12-22&to=2026-12-22')).status, 404);
  assert.equal((await call('GET', `/api/shops/${shopA}/appointments/${id}`)).status, 404);
});

test('세션 주소: 미로그인 401, 다른 매장 원장은 A의 고객·예약을 쓸 수 없고 아무것도 바뀌지 않는다', async () => {
  const unauth = await call('GET', `${S}/${randomUUID()}`, { cookie: null, accept: ENVELOPE });
  assert.deepEqual([unauth.status, unauth.body.success, unauth.body.error.code], [401, false, 'UNAUTHENTICATED']);
  assert.equal((await call('POST', S, { cookie: null, body: {} })).status, 401);
  const mine = await book({ startAt: at('23', '15:00') });
  const before = await countA();
  const body = { customerId: customerA, staffId: staff1, startAt: at('23', '11:00'), durationMin: 30 };
  const foreign = await call('POST', S, { cookie: ownerB, body });
  assert.deepEqual([foreign.status, foreign.body.details.fields.some(({ field, code }) => field === 'customerId' && code === 'NOT_FOUND')], [422, true]);
  // 남의 예약 id는 세션의 자기 매장 기준 404
  assert.equal((await call('PATCH', `${S}/${mine.body.id}`, { cookie: ownerB, body: { version: 1, memo: '남의 수정' } })).status, 404);
  assert.equal(await countA(), before);
  assert.equal((await call('GET', `${S}/${mine.body.id}`)).body.memo, null);
});

test('옛 주소로 저장한 요청을 새 주소·같은 키로 재시도하면 재생, 같은 키·다른 본문은 422', async () => {
  const key = randomUUID();
  const body = { customerId: customerA, staffId: staff2, startAt: at('23', '17:00'), durationMin: 30 };
  const original = await call('POST', A, { body, key });
  const before = await countA();
  const replay = await call('POST', S, { cookie: null, bearer: appToken(userA, shopA), body, key });
  assert.deepEqual([replay.status, replay.replayed, replay.body], [201, 'true', original.body]);
  assert.equal(await countA(), before, '중복 생성 없음');
  // 공통 표현으로 재생해도 저장된 옛 모양을 한 번만 감싼다.
  const { warnings, ...appointment } = original.body;
  const wrapped = await call('POST', S, { body, key, accept: ENVELOPE });
  assert.deepEqual([wrapped.status, wrapped.replayed, wrapped.body], [201, 'true', { success: true, data: { appointment, warnings }, error: null }]);
  const reused = await call('POST', S, { body: { ...body, durationMin: 50 }, key });
  assert.deepEqual([reused.status, reused.body.code], [422, 'IDEMPOTENCY_KEY_REUSED']);
});

test('세션 주소로 저장한 요청을 옛 주소·같은 키로 재시도해도 재생한다(POST·PATCH)', async () => {
  const key = randomUUID();
  const body = { customerId: customerA, staffId: staff2, startAt: at('23', '19:00'), durationMin: 30 };
  const created = await call('POST', S, { body, key });
  const before = await countA();
  const legacy = await call('POST', A, { body, key });
  assert.deepEqual([legacy.status, legacy.replayed, legacy.body], [201, 'true', created.body]);
  assert.equal(await countA(), before, '중복 생성 없음');
  const edit = { body: { version: 1, memo: '합성 세션 수정' }, key: randomUUID() };
  const updated = await call('PATCH', `${S}/${created.body.id}`, edit);
  const legacyEdit = await call('PATCH', `${A}/${created.body.id}`, edit);
  assert.deepEqual([legacyEdit.status, legacyEdit.replayed, legacyEdit.body], [200, 'true', updated.body]);
});

test('세션 주소의 깨진 JSON은 공통 Accept면 공통 오류 표현, 아니면 지금 모양 — 파서 문구는 내보내지 않는다', async () => {
  const malformed = (path, accept) => fetch(base + path, {
    method: 'POST', headers: { Cookie: ownerA, Accept: accept, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() }, body: '합성 입력',
  });
  for (const path of [S, `${S}/preview-warnings`, A]) {
    const wrapped = await malformed(path, ENVELOPE);
    assert.equal(wrapped.status, 400);
    const error = await wrapped.json();
    assert.deepEqual([error.success, error.data, error.error.code, error.error.details], [false, null, 'BAD_REQUEST', {}], path);
    assert.ok(!error.error.message.includes('합성 입력'));
  }
  assert.equal((await (await malformed(S, 'application/json')).json()).code, 'BAD_REQUEST');
});

// M12-F3 출처(설계 22 D8): 손 입력 출처는 서버가 인증 종류로 정한다. 본문의 출처 칸은 받지 않는다.
const appointmentSource = async (id) =>
  (await admin.query('SELECT created_source FROM crm.appointment WHERE shop_id = $1 AND id = $2', [shopA, id])).rows[0]?.created_source;

test('출처: 세션 주소 쿠키 = web_manual, 앱 Bearer = app_manual, 옛 주소 = web_manual', async () => {
  const body = { customerId: customerA, staffId: staff1, startAt: at('28', '10:00'), durationMin: 30 };
  const web = await call('POST', S, { body });
  const viaApp = await call('POST', S, { cookie: null, bearer: appToken(userA, shopA), body });
  const legacy = await call('POST', A, { body });
  assert.deepEqual([web.status, viaApp.status, legacy.status], [201, 201, 201]);
  assert.deepEqual(
    [await appointmentSource(web.body.id), await appointmentSource(viaApp.body.id), await appointmentSource(legacy.body.id)],
    ['web_manual', 'app_manual', 'web_manual']);
});

test('출처: 본문에 source를 보내면 422 UNKNOWN_FIELD이고 예약은 생기지 않는다', async () => {
  const before = await countA();
  const res = await call('POST', S, { body: { customerId: customerA, staffId: staff1, startAt: at('28', '12:00'), durationMin: 30, source: 'sms' } });
  assert.equal(res.status, 422);
  assert.deepEqual(res.body.details.fields, [{ field: 'source', code: 'UNKNOWN_FIELD' }]);
  assert.equal(await countA(), before);
});
