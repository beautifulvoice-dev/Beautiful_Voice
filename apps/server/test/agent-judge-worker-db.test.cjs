require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { after, before, beforeEach, describe, it } = require('node:test');
const { Client } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');
const { JudgeWorker, RETRY_DELAYS_MS } = require('../dist/agent/judge-worker.js');
const { LlmUnavailableError } = require('../dist/agent/llm-client.js');

// A3·A4 판정 작업자. 매장·손님·번호·글은 모두 합성이고 모델은 가짜다(실제 공급자를 부르지 않는다).
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const db = new DatabaseService();
const shops = [randomUUID(), randomUUID()];
const [shop, otherShop] = shops;
const customer = randomUUID();
const PHONE = '01055550001';
const hoursAgo = (h) => new Date(Date.now() - h * 3_600_000);

before(async () => {
  await admin.connect();
  await db.onModuleInit();
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, '합성 판정 매장'), ($2, '합성 다른 매장')", shops);
  await admin.query("INSERT INTO crm.customer (id, shop_id, name, phone, created_source) VALUES ($1, $2, '합성 손님', $3, 'web_manual')", [customer, shop, PHONE]);
  await admin.query("INSERT INTO crm.menu (shop_id, name, aliases) VALUES ($1, '수분관리', '{수분}')", [shop]);
});

after(async () => {
  try {
    await db.onModuleDestroy();
    for (const table of ['event_log', 'action_cards', 'inbound_contact', 'appointment', 'menu', 'customer']) {
      await admin.query(`DELETE FROM crm.${table} WHERE shop_id = ANY($1)`, [shops]);
    }
    await admin.query('DELETE FROM crm.shop WHERE id = ANY($1)', [shops]);
  } finally {
    await admin.end();
  }
});

beforeEach(async () => {
  for (const table of ['event_log', 'action_cards', 'inbound_contact', 'appointment']) await admin.query(`DELETE FROM crm.${table} WHERE shop_id = ANY($1)`, [shops]);
});

const contact = (values = {}, shopId = shop) => db.withShop(shopId, (client) => {
  const row = { channel: 'sms', direction: 'inbound', occurred_at: new Date(), counterpart_phone: PHONE, raw_text: '내일 3시 예약 가능할까요',
    is_saved_contact: false, sender_label: null, ...values };
  return client.query(`
    INSERT INTO crm.inbound_contact (shop_id, client_contact_id, channel, occurred_at, counterpart_phone, raw_text,
      direction, capture_path, is_saved_contact, sender_label, dedupe_hmac)
    VALUES ($1, $2, $3, $4, $5, $6, $7, 'notification', $8, $9, $10) RETURNING id`,
  [shopId, randomUUID(), row.channel, row.occurred_at, row.counterpart_phone, row.raw_text, row.direction,
    row.is_saved_contact, row.sender_label, randomBytes(32)]).then((r) => r.rows[0].id);
});
const row = (id) => admin.query('SELECT * FROM crm.inbound_contact WHERE id = $1', [id]).then((r) => r.rows[0]);
const events = (id) => admin.query("SELECT result_code, reason_code, rule_version FROM crm.event_log WHERE contact_id = $1 AND event_type = 'judgment.completed' ORDER BY recorded_at", [id]).then((r) => r.rows);

/** 가짜 모델: 요청을 남기고 차례대로 답한다. 함수면 요청을 받아 답을 만든다. */
function fakeLlm(answers) {
  const requests = [];
  return {
    requests,
    complete: async (request) => {
      requests.push(request);
      const next = answers.shift();
      if (next instanceof Error) throw next;
      const text = typeof next === 'function' ? next(request) : next;
      return { text: typeof text === 'string' ? text : JSON.stringify(text), model: 'fake-model', fallback: false, latencyMs: 5, inputTokens: 1000, outputTokens: 60 };
    },
  };
}
const routes = [];
const route = async (client, shopId, judged) => {
  routes.push(judged);
  return judged.result.actions.length > 0 ? { status: 'structured', filterReason: null } : { status: 'context', filterReason: null };
};
const worker = (llm, now) => new JudgeWorker(db, llm, route, now);
const action = (fields) => ({ key: 'a1', kind: 'booking_create', summary: '문자로 예약 요청', nameHint: null, whenText: null, date: null,
  time: null, durationMin: null, menuHint: null, target: null, refersTo: null, agreement: 'requested', ...fields });

describe('선별로 닫기 — 모델 0회', () => {
  it('택배 문자는 spam_delivery로 닫고 72시간 뒤 말소 예정, 기록은 사유 코드만', async () => {
    const id = await contact({ counterpart_phone: '15880000', sender_label: '대한통운', raw_text: '고객님의 상품이 배송 완료되었습니다' });
    const llm = fakeLlm([]);
    assert.deepEqual(await worker(llm).runShop(shop), { picked: 1, judged: 0, closed: 1, retried: 0, failed: 0, lost: 0 });
    const r = await row(id);
    assert.equal(r.status, 'ignored');
    assert.equal(r.filter_reason, 'spam_delivery');
    assert.ok(Math.abs(r.purge_due_at - r.judged_at - 72 * 3_600_000) < 1000);
    assert.equal(r.lease_until, null);
    assert.equal(llm.requests.length, 0);
    assert.deepEqual(await events(id), [{ result_code: 'no_card', reason_code: 'spam_delivery', rule_version: null }]);
  });

  it('인증번호로 보이는 글은 등록 고객이어도 모델에 보내지 않는다 (S-R3)', async () => {
    const id = await contact({ raw_text: '[합성은행] 인증번호 [482913]을 입력해 주세요' });
    const llm = fakeLlm([]);
    await worker(llm).runShop(shop);
    assert.equal((await row(id)).filter_reason, 'sensitive_redacted');
    assert.equal(llm.requests.length, 0);
  });
});

describe('맥락과 함께 모델 1회 — 멘토링 예시', () => {
  it('대기 카드 c1·어제 문자·원장 답이 요청에 들어가고, 답의 c1이 실제 카드 ID로 바뀌어 저장된다', async () => {
    const asked = await contact({ occurred_at: hoursAgo(30), raw_text: '토요일 2시 수분관리 될까요?' });
    const replied = await contact({ occurred_at: hoursAgo(29), direction: 'outbound', raw_text: '네 가능해요' });
    await admin.query("UPDATE crm.inbound_contact SET status = 'structured', judged_at = now() WHERE id = ANY($1)", [[asked, replied]]);
    const { rows: [card] } = await admin.query(`
      INSERT INTO crm.action_cards (shop_id, customer_id, kind, available_at, contact_id, contact_ids, expires_at, payload)
      VALUES ($1, $2, 'booking_registration', now(), $3, $4, now() + interval '2 days', $5) RETURNING id`,
    [shop, customer, asked, [asked, replied], { summary: '합성 카드', receivedAt: hoursAgo(30).toISOString(), startAt: '2026-12-19T05:00:00Z', menuText: '수분관리' }]);
    // 다른 매장의 같은 번호 연락은 맥락에 들어가면 안 된다.
    await contact({ occurred_at: hoursAgo(2), raw_text: '다른 매장 합성 글' }, otherShop);
    const now = await contact({ raw_text: '그거 화요일 걸로 바꿀 수 있어요?' });

    routes.length = 0;
    const llm = fakeLlm([(request) => ({ ruleVersion: request.ruleVersion, threadState: 'open',
      actions: [action({ whenText: '화요일', date: '2026-12-22', refersTo: 'c1', summary: '대기 카드 시각을 화요일로 변경 요청' })] })]);
    assert.equal((await worker(llm).runShop(shop)).judged, 1);

    const [request] = llm.requests;
    assert.match(request.user, /c1: 대기 카드 · 등록 · 12\/19\(토\) 14:00 수분관리/);
    assert.match(request.user, /문자 · 손님\] 토요일 2시 수분관리 될까요\?/);
    assert.match(request.user, /문자 · 원장\] 네 가능해요/);
    assert.match(request.user, /등록 고객: 예/);
    assert.match(request.user, /메뉴: 수분관리, 수분/);
    assert.doesNotMatch(request.user, /다른 매장|01055550001/);

    assert.deepEqual(routes[0].actions[0].refersToId, { kind: 'card', id: card.id });
    const r = await row(now);
    assert.equal(r.status, 'structured');
    assert.equal(r.purge_due_at, null);
    assert.deepEqual(r.structured.openItemMap, { c1: card.id });
    assert.deepEqual(r.structured.contextIds, [asked, replied, now]);
    assert.equal(r.structured.summary, '대기 카드 시각을 화요일로 변경 요청');
    assert.equal(r.structured.model.name, 'fake-model');
    assert.deepEqual(await events(now), [{ result_code: 'card', reason_code: null, rule_version: request.ruleVersion }]);
  });

  it('72시간보다 오래된 연락도 예정 예약에 이어져 있으면 맥락에 들어간다 — 이어지지 않은 옛 연락·네이버 알림은 빠진다', async () => {
    const old = await contact({ occurred_at: hoursAgo(120), raw_text: '다음주 수요일 11시 윤곽관리 예약할게요' });
    await contact({ occurred_at: hoursAgo(100), raw_text: '이어지지 않은 옛 합성 글' });
    await contact({ occurred_at: hoursAgo(1), channel: 'naver', raw_text: '네이버 합성 알림' });
    await admin.query("UPDATE crm.inbound_contact SET status = 'structured', judged_at = now() WHERE shop_id = $1", [shop]);
    const appointmentId = randomUUID();
    await admin.query(`INSERT INTO crm.appointment (id, shop_id, customer_id, start_at, duration_min, created_source)
      VALUES ($1, $2, $3, now() + interval '5 days', 60, 'web_manual')`, [appointmentId, shop, customer]);
    await admin.query(`INSERT INTO crm.action_cards (shop_id, customer_id, kind, status, resolved_at, available_at, contact_id, contact_ids, expires_at,
        target_appointment_id, target_seen_version, payload)
      VALUES ($1, $2, 'booking_change', 'resolved', now(), now(), $3, $4, now() + interval '1 day', $5, 1, $6)`,
    [shop, customer, old, [old], appointmentId, { summary: '합성 카드', receivedAt: hoursAgo(120).toISOString() }]);
    const id = await contact({ raw_text: '그 예약 시간 좀 늦출 수 있나요?' });
    const llm = fakeLlm([(r) => ({ ruleVersion: r.ruleVersion, threadState: 'none', actions: [] })]);
    await worker(llm).runShop(shop);
    assert.match(llm.requests[0].user, /윤곽관리 예약할게요/);
    assert.match(llm.requests[0].user, /b1: 예정 예약/);
    assert.doesNotMatch(llm.requests[0].user, /이어지지 않은 옛|네이버 합성/);
    assert.deepEqual((await row(id)).structured.contextIds, [old, id]);
  });

  it('할 일이 없으면 route가 정한 대로 맥락으로 남고 요약은 비어 있다 ("5분 늦어요", T-09)', async () => {
    const id = await contact({ raw_text: '5분 늦을 것 같아요ㅠㅠ' });
    await worker(fakeLlm([(r) => ({ ruleVersion: r.ruleVersion, threadState: 'none', actions: [] })])).runShop(shop);
    const r = await row(id);
    assert.equal(r.status, 'context');
    assert.equal(r.structured.summary, null);
    assert.ok(r.purge_due_at !== null);
  });
});

describe('실패는 예약 무관으로 닫지 않는다 (AC-AGT-8, DEC-203)', () => {
  it('공급자 실패 → 3분 뒤 다시, 그 전엔 집지 않음, 다음 시도에 답하면 카드 한 번', async () => {
    let clock = Date.now();
    const now = () => new Date(clock);
    const id = await contact({ raw_text: '내일 오후 3시 수분관리 예약 가능할까요?' });
    const llm = fakeLlm([new LlmUnavailableError('http_503'),
      (r) => ({ ruleVersion: r.ruleVersion, threadState: 'open', actions: [action({ date: '2026-12-18', time: '15:00' })] })]);
    const w = worker(llm, now);
    assert.equal((await w.runShop(shop)).retried, 1);
    let r = await row(id);
    assert.deepEqual([r.status, r.judge_attempts, r.lease_until, r.filter_reason], ['received', 1, null, null]);
    assert.equal(r.next_attempt_at.getTime(), clock + RETRY_DELAYS_MS[0]);
    assert.equal((await w.runShop(shop)).picked, 0, '다음 시각 전에는 집지 않는다');
    clock += RETRY_DELAYS_MS[0];
    routes.length = 0;
    assert.equal((await w.runShop(shop)).judged, 1);
    assert.equal(routes.length, 1);
    r = await row(id);
    assert.equal(r.status, 'structured');
    assert.deepEqual((await events(id)).map((e) => [e.result_code, e.reason_code]), [['failed', 'judge_http_503'], ['card', null]]);
  });

  it('형식이 틀린 답(목록 밖 c3)이 5번이면 failed, 기록은 코드만', async () => {
    let clock = Date.now();
    const id = await contact({ raw_text: '그거 취소할게요' });
    const bad = (r) => ({ ruleVersion: r.ruleVersion, threadState: 'open', actions: [action({ kind: 'inquiry', refersTo: 'c3' })] });
    const w = worker(fakeLlm([bad, bad, bad, bad, bad]), () => new Date(clock));
    for (let i = 0; i < 5; i += 1) {
      await w.runShop(shop);
      clock += 7 * 3_600_000;
    }
    const r = await row(id);
    assert.deepEqual([r.status, r.judge_attempts, r.next_attempt_at, r.filter_reason], ['failed', 5, null, null]);
    const logged = await events(id);
    assert.equal(logged.length, 5);
    assert.ok(logged.every((e) => e.result_code === 'failed' && e.reason_code === 'judge_format_invalid'));
  });

  it('카드 쓰기가 던져도 그 연락만 다시 시도로 돌리고 같은 매장의 다른 연락은 계속 처리한다(#321 리뷰)', async () => {
    const broken = await contact({ occurred_at: hoursAgo(2), raw_text: '합성 깨지는 글' });
    const fine = await contact({ occurred_at: hoursAgo(1), raw_text: '내일 3시 예약 가능할까요' });
    const throwing = async (client, shopId, judged) => {
      if (judged.contact.id === broken) throw new Error('합성 카드 쓰기 실패');
      return route(client, shopId, judged);
    };
    const llm = fakeLlm([
      (r) => ({ ruleVersion: r.ruleVersion, threadState: 'open', actions: [action({})] }),
      (r) => ({ ruleVersion: r.ruleVersion, threadState: 'open', actions: [action({})] }),
    ]);
    const summary = await new JudgeWorker(db, llm, throwing).runShop(shop);
    assert.deepEqual([summary.picked, summary.retried, summary.judged], [2, 1, 1]);
    const b = await row(broken);
    assert.deepEqual([b.status, b.judge_attempts, b.lease_until, b.structured], ['received', 1, null, null], '저장은 되돌리고 다시 시도로');
    assert.equal((await events(broken))[0].reason_code, 'judge_route_error');
    assert.equal((await row(fine)).status, 'structured');
  });

  it('공백만 있는 등록 고객 글은 모델 없이 닫고, 같은 매장의 정상 글은 판정한다(#321 리뷰)', async () => {
    const blank = await contact({ occurred_at: hoursAgo(2), raw_text: '  \n  ' });
    const fine = await contact({ occurred_at: hoursAgo(1), raw_text: '내일 3시 예약 가능할까요' });
    const llm = fakeLlm([(r) => ({ ruleVersion: r.ruleVersion, threadState: 'open', actions: [action({})] })]);
    const summary = await worker(llm).runShop(shop);
    assert.deepEqual([summary.picked, summary.closed, summary.judged, llm.requests.length], [2, 1, 1, 1], '모델은 정상 글에만');
    const b = await row(blank);
    assert.deepEqual([b.status, b.filter_reason, b.structured], ['ignored', 'keyword_gate_no_llm', null]);
    assert.equal((await row(fine)).status, 'structured');
  });

  it('번호가 같은 숨긴 고객만 있으면 등록 고객이 아니다 — 예약 낱말 없는 글은 낱말 관문에서 닫는다(#321 리뷰)', async () => {
    await admin.query('UPDATE crm.customer SET active = false, deactivated_at = now() WHERE id = $1', [customer]);
    try {
      const id = await contact({ raw_text: '합성 안부 인사예요' });
      const llm = fakeLlm([]);
      await worker(llm).runShop(shop);
      assert.deepEqual([(await row(id)).filter_reason, llm.requests.length], ['keyword_gate_no_llm', 0]);
    } finally {
      await admin.query('UPDATE crm.customer SET active = true, deactivated_at = NULL WHERE id = $1', [customer]);
    }
  });

  it('예상 못 한 오류도 그 연락만 다시 시도(judge_unexpected), 다음 연락은 계속 처리한다(#321 리뷰)', async () => {
    // 다른 번호로 둬서 정상 글의 앞 대화에 섞이지 않게 한다(예약 낱말이 있어 관문은 지난다).
    const broken = await contact({ occurred_at: hoursAgo(2), raw_text: '합성 깨지는 글 내일 예약', counterpart_phone: '01055550002' });
    const fine = await contact({ occurred_at: hoursAgo(1), raw_text: '내일 3시 예약 가능할까요' });
    // 집은 줄을 처리하는 순서는 정해져 있지 않다. 글로 골라 던진다.
    const answer = (r) => {
      if (r.user.includes('합성 깨지는 글')) throw new Error('합성 예상 못 한 오류');
      return { ruleVersion: r.ruleVersion, threadState: 'open', actions: [action({})] };
    };
    const llm = fakeLlm([answer, answer]);
    const summary = await worker(llm).runShop(shop);
    assert.deepEqual([summary.picked, summary.retried, summary.judged], [2, 1, 1]);
    const b = await row(broken);
    assert.deepEqual([b.status, b.judge_attempts, b.lease_until], ['received', 1, null]);
    assert.equal((await events(broken))[0].reason_code, 'judge_unexpected');
    assert.equal((await row(fine)).status, 'structured');
  });

  it('다른 상대는 동시에, 같은 상대는 받은 순서대로 하나씩 판정한다', async () => {
    await contact({ occurred_at: hoursAgo(3), raw_text: '합성 가1 내일 예약' });
    await contact({ occurred_at: hoursAgo(1), raw_text: '합성 가2 내일 예약' });
    await contact({ occurred_at: hoursAgo(2), raw_text: '합성 나1 내일 예약', counterpart_phone: '01055550002' });
    const started = [];
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const llm = { complete: async (request) => {
      const name = /합성 (가1|가2|나1)/.exec(request.user.slice(request.user.lastIndexOf('합성')))[1];
      started.push(name);
      // 가1의 답은 나1을 시작해야 온다 — 한 줄로 처리하면 5초 뒤 실패한다.
      if (name === '나1') release();
      if (name === '가1') await Promise.race([gate, new Promise((_, reject) => setTimeout(() => reject(new Error('나1이 시작되지 않음')), 5_000))]);
      return { text: JSON.stringify({ ruleVersion: request.ruleVersion, threadState: 'open', actions: [action({})] }),
        model: 'fake-model', fallback: false, latencyMs: 1, inputTokens: 1, outputTokens: 1 };
    } };
    const summary = await new JudgeWorker(db, llm, route).runShop(shop);
    assert.deepEqual([summary.picked, summary.judged, summary.retried], [3, 3, 0]);
    assert.ok(started.indexOf('가1') < started.indexOf('가2'), '같은 상대는 받은 순서');
  });

  it('줄을 처리하기 시작할 때 잠금을 다시 3분 잡는다 — 뒤쪽 줄도 모델 답을 버리지 않는다(#321 리뷰)', async () => {
    let clock = Date.now();
    const first = await contact({ occurred_at: hoursAgo(2), raw_text: '내일 3시 예약 가능할까요' });
    const second = await contact({ occurred_at: hoursAgo(1), raw_text: '모레 4시도 돼요?' });
    // 첫 줄의 모델이 2분 50초, 둘째 줄이 20초 걸린 셈 — 집을 때 잡은 3분만으로는 둘째 줄 저장 때 잠금이 끝나 있다.
    const took = [170_000, 20_000];
    const llm = { complete: async (request) => {
      clock += took.shift();
      return { text: JSON.stringify({ ruleVersion: request.ruleVersion, threadState: 'open', actions: [action({})] }),
        model: 'fake-model', fallback: false, latencyMs: 1, inputTokens: 1, outputTokens: 1 };
    } };
    const summary = await new JudgeWorker(db, llm, route, () => new Date(clock)).runShop(shop);
    assert.deepEqual([summary.judged, summary.lost], [2, 0]);
    assert.deepEqual([(await row(first)).status, (await row(second)).status], ['structured', 'structured']);
  });

  it('모델 키가 없으면 judge_unavailable로 남기고 다시 시도한다', async () => {
    const id = await contact({ raw_text: '토요일 예약 돼요?' });
    await worker(fakeLlm([new LlmUnavailableError('missing_api_key')])).runShop(shop);
    assert.equal((await row(id)).status, 'received');
    assert.equal((await events(id))[0].reason_code, 'judge_unavailable');
  });
});

describe('집기', () => {
  it('다른 작업자가 잡은 줄·통화·네이버·다른 매장 줄은 집지 않는다', async () => {
    const leased = await contact({ raw_text: '내일 예약할게요' });
    await admin.query("UPDATE crm.inbound_contact SET lease_until = now() + interval '1 minute' WHERE id = $1", [leased]);
    await contact({ channel: 'naver', raw_text: '새 예약이 접수되었습니다' });
    await contact({ raw_text: '내일 예약할게요' }, otherShop);
    assert.equal((await worker(fakeLlm([])).runShop(shop)).picked, 0);
  });

  it('모델을 부르는 사이 줄이 말소되면 저장하지 않는다(lost)', async () => {
    const id = await contact({ raw_text: '내일 3시 될까요?' });
    const llm = fakeLlm([async () => 'never']);
    llm.complete = async (request) => {
      await admin.query("UPDATE crm.inbound_contact SET lease_until = NULL WHERE id = $1", [id]);
      return { text: JSON.stringify({ ruleVersion: request.ruleVersion, threadState: 'open', actions: [] }), model: 'fake', fallback: false, latencyMs: 1, inputTokens: null, outputTokens: null };
    };
    assert.equal((await worker(llm).runShop(shop)).lost, 1);
    assert.equal((await row(id)).structured, null);
  });

  it('#325 리뷰: 모델을 부르는 사이 내 임대가 끝나 다른 작업자가 다시 잡으면, 늦게 돌아온 나는 저장도 실패 처리도 하지 않는다', async () => {
    const saved = await contact({ occurred_at: hoursAgo(2), raw_text: '내일 3시 될까요?' });
    const failing = await contact({ occurred_at: hoursAgo(1), raw_text: '모레 4시는요?' });
    const taken = {};
    const llm = { complete: async (request) => {
      const id = JSON.stringify(request).includes('모레') ? failing : saved;
      taken[id] = (await admin.query("UPDATE crm.inbound_contact SET lease_until = now() + interval '7 minutes' WHERE id = $1 RETURNING lease_until::text AS t", [id])).rows[0].t;
      if (id === failing) throw new LlmUnavailableError('timeout');
      return { text: JSON.stringify({ ruleVersion: request.ruleVersion, threadState: 'open', actions: [action({})] }), model: 'fake', fallback: false, latencyMs: 1, inputTokens: null, outputTokens: null };
    } };
    const summary = await worker(llm).runShop(shop);
    assert.deepEqual([summary.picked, summary.judged, summary.retried, summary.lost], [2, 0, 0, 2]);
    for (const id of [saved, failing]) {
      const r = (await admin.query('SELECT status, structured, judge_attempts, lease_until::text AS t FROM crm.inbound_contact WHERE id = $1', [id])).rows[0];
      assert.deepEqual([r.status, r.structured, r.judge_attempts, r.t], ['received', null, 0, taken[id]], 'B의 임대·상태는 그대로');
    }
  });
});
