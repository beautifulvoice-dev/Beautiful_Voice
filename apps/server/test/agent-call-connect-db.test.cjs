require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { after, before, beforeEach, describe, it } = require('node:test');
const { Client } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');
const { JudgeWorker } = require('../dist/agent/judge-worker.js');
const { TranscribeWorker } = require('../dist/agent/transcribe-worker.js');
const { TranscriberUnavailableError } = require('../dist/agent/transcriber.js');
const { writeCards } = require('../dist/agent/card-writer.js');

// A11 통화 연결: 녹음 → 받아쓰기(가짜) → 판정(가짜 모델) → 카드. 매장·번호·대본은 합성, 녹음 파일은 없다(키만).
const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
const db = new DatabaseService();
const shop = randomUUID();
const PHONE = '01055580001';
const DAY = 86_400_000;

before(async () => {
  await admin.connect();
  await db.onModuleInit();
  await admin.query("INSERT INTO crm.shop (id, name) VALUES ($1, '합성 통화 매장')", [shop]);
});
after(async () => {
  try {
    await db.onModuleDestroy();
    for (const table of ['event_log', 'action_cards', 'inbound_contact']) await admin.query(`DELETE FROM crm.${table} WHERE shop_id = $1`, [shop]);
    await admin.query('DELETE FROM crm.shop WHERE id = $1', [shop]);
  } finally {
    await admin.end();
  }
});
beforeEach(async () => {
  for (const table of ['event_log', 'action_cards', 'inbound_contact']) await admin.query(`DELETE FROM crm.${table} WHERE shop_id = $1`, [shop]);
});

/** 통화 줄. file_key가 있으면 녹음이 올라온 통화. */
const call = async ({ phone = PHONE, fileKey = `recordings/${shop}/${randomUUID()}/abc`, minutesAgo = 5 } = {}) =>
  (await admin.query(`INSERT INTO crm.inbound_contact (shop_id, client_contact_id, channel, occurred_at, counterpart_phone, file_key, duration_ms, direction, capture_path)
    VALUES ($1, $2, 'call', now() - make_interval(mins => $3), $4, $5, 90000, 'inbound', 'recording') RETURNING id`,
  [shop, randomUUID(), minutesAgo, phone, fileKey])).rows[0].id;
const row = (id) => admin.query('SELECT * FROM crm.inbound_contact WHERE id = $1', [id]).then((r) => r.rows[0]);
const cards = () => admin.query("SELECT kind, contact_ids FROM crm.action_cards WHERE shop_id = $1 AND status = 'pending'", [shop]).then((r) => r.rows);

function fakeTranscriber(answers) {
  const calls = [];
  return { calls, transcribe: async (input) => {
    calls.push(input);
    const next = typeof answers === 'function' ? answers(input) : answers.shift();
    if (next instanceof Error) throw next;
    return { text: next, model: 'fake-stt' };
  } };
}
const tomorrow = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul' }).format(new Date(Date.now() + DAY));
const booking = { key: 'a1', kind: 'booking_create', summary: '통화로 내일 3시 예약', nameHint: null, whenText: '내일 3시', date: tomorrow,
  time: '15:00', durationMin: null, menuHint: null, target: null, refersTo: null, agreement: 'agreed' };
function fakeLlm() {
  const requests = [];
  return { requests, complete: async (request) => {
    requests.push(request);
    return { text: JSON.stringify({ ruleVersion: request.ruleVersion, threadState: 'closed', actions: [booking] }), model: 'fake', fallback: false, latencyMs: 1, inputTokens: null, outputTokens: null };
  } };
}
const later = (ms) => () => new Date(Date.now() + ms);

describe('통화 연결', () => {
  it('녹음 → 받아쓰기(찌꺼기 뗌) → transcribed → 판정 한 번 → 예약 카드, 통화가 근거로 붙는다', async () => {
    const id = await call();
    const stt = fakeTranscriber(['thought Let me transcribe.\n\n손님: 내일 3시 예약돼요?\n원장: 네 내일 3시로 해 드릴게요.']);
    assert.equal((await new TranscribeWorker(db, stt).runShop(shop)).transcribed, 1);
    const saved = await row(id);
    assert.deepEqual([saved.status, saved.transcript], ['transcribed', '손님: 내일 3시 예약돼요?\n원장: 네 내일 3시로 해 드릴게요.']);

    const llm = fakeLlm();
    assert.equal((await new JudgeWorker(db, llm, writeCards).runShop(shop)).judged, 1);
    assert.match(llm.requests[0].user, /통화 · 손님\] 손님: 내일 3시 예약돼요\?/);
    assert.equal((await row(id)).status, 'structured');
    const [card] = await cards();
    assert.deepEqual([card.kind, card.contact_ids], ['booking_registration', [id]]);
  });

  it('매장마다 동시에 2건까지 — 하나가 처리 중이면 하나만 더 집고, 녹음 없는 통화는 집지 않는다', async () => {
    const busy = await call();
    await admin.query("UPDATE crm.inbound_contact SET lease_until = now() + interval '2 minutes' WHERE id = $1", [busy]);
    await call(); await call(); await call({ fileKey: null });
    const stt = fakeTranscriber(() => '손님: 예약 문의요');
    assert.equal((await new TranscribeWorker(db, stt).runShop(shop)).picked, 1);
    assert.equal(stt.calls.length, 1);
  });

  it('말소리가 없으면 모델 없이 ignored·call_no_speech, 말소는 첫 수신 뒤 72시간', async () => {
    const id = await call();
    await new TranscribeWorker(db, fakeTranscriber([null])).runShop(shop);
    const got = await row(id);
    assert.deepEqual([got.status, got.filter_reason, got.transcript], ['ignored', 'call_no_speech', null]);
    assert.equal(got.purge_due_at.getTime(), got.received_at.getTime() + 3 * DAY);
  });

  it('받아쓰기 실패는 3분·10분 뒤 다시, 3번째 실패면 failed(가짜 카드 0)', async () => {
    const id = await call();
    const stt = fakeTranscriber(() => new TranscriberUnavailableError('provider_error'));
    const results = [];
    for (const ms of [0, 4 * 60_000, 15 * 60_000]) {
      const s = await new TranscribeWorker(db, stt, later(ms)).runShop(shop);
      results.push(s.retried ? 'retried' : s.failed ? 'failed' : 'none');
    }
    assert.deepEqual(results, ['retried', 'retried', 'failed']);
    assert.deepEqual([(await row(id)).status, (await row(id)).judge_attempts, (await cards()).length], ['failed', 3, 0]);
  });

  it('한 건이 예상 못 한 오류를 던져도 다른 건은 받아쓰고, 그 건은 시도 +1(transcribe_unexpected)로 다시(#325 리뷰)', async () => {
    const broken = await call({ minutesAgo: 6 });
    const fine = await call({ minutesAgo: 5 });
    const stt = fakeTranscriber((input) => (input.contactId === broken ? new Error('합성 예상 못 한 오류') : '손님: 내일 3시 될까요?'));
    const summary = await new TranscribeWorker(db, stt).runShop(shop);
    assert.deepEqual([summary.picked, summary.transcribed, summary.retried], [2, 1, 1]);
    const b = await row(broken);
    assert.deepEqual([b.status, b.judge_attempts, b.lease_until], ['received', 1, null]);
    const { rows: [event] } = await admin.query("SELECT reason_code FROM crm.event_log WHERE contact_id = $1 AND event_type = 'judgment.completed'", [broken]);
    assert.equal(event.reason_code, 'transcribe_unexpected');
    assert.equal((await row(fine)).status, 'transcribed');
  });

  it('#325 리뷰: 내 임대가 끝난 뒤 다른 작업자가 다시 잡은 통화는 늦게 돌아온 내가 결과를 쓰거나 임대를 지우지 않는다', async () => {
    const done = await call();
    const failed = await call({ minutesAgo: 4 });
    // 받아쓰는 사이 A의 임대가 지나 B가 같은 통화를 다시 잡은 셈 — 임대 값이 B의 것으로 바뀐다.
    const retake = (id) => admin.query("UPDATE crm.inbound_contact SET lease_until = now() + interval '7 minutes' WHERE id = $1 RETURNING lease_until::text AS t", [id]).then((r) => r.rows[0].t);
    const taken = {};
    const stt = { transcribe: async (input) => {
      taken[input.contactId] = await retake(input.contactId);
      if (input.contactId === failed) throw new TranscriberUnavailableError('timeout');
      return { text: '손님: 내일 3시 예약돼요?', model: 'fake-stt' };
    } };
    const summary = await new TranscribeWorker(db, stt).runShop(shop);
    assert.deepEqual([summary.picked, summary.transcribed, summary.retried, summary.lost], [2, 0, 0, 2]);
    for (const id of [done, failed]) {
      const r = await admin.query('SELECT status, transcript, judge_attempts, lease_until::text AS t FROM crm.inbound_contact WHERE id = $1', [id]).then((q) => q.rows[0]);
      assert.deepEqual([r.status, r.transcript, r.judge_attempts, r.t], ['received', null, 0, taken[id]], 'B의 임대·상태는 그대로');
    }
  });

  it('번호 없는 통화는 판정만 하고 카드 없이 context·call_withheld_or_unmatched', async () => {
    const id = await call({ phone: null });
    await new TranscribeWorker(db, fakeTranscriber(['손님: 내일 3시 될까요?'])).runShop(shop);
    const llm = fakeLlm();
    await new JudgeWorker(db, llm, writeCards).runShop(shop);
    assert.equal(llm.requests.length, 1);
    const got = await row(id);
    assert.deepEqual([got.status, got.filter_reason, (await cards()).length], ['context', 'call_withheld_or_unmatched', 0]);
  });
});
