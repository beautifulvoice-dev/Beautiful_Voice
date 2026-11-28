const assert = require('node:assert/strict');
const { test } = require('node:test');
const { requestFingerprint } = require('../dist/common/idempotency.js');
const {
  readCompletionResolveRequest,
  assertAutomaticDeductionConfirmed,
  finishCompletionApproval,
} = require('../dist/actions/completion-approval.js');

const baseRequest = { action: 'approve', completionStep: 'all', cardVersion: 1, customerVersion: 2 };
const passId = 'aaaaaaaa-0000-4000-8000-000000000001';
const anotherPassId = 'aaaaaaaa-0000-4000-8000-000000000002';
const pass = { instrument: 'pass', quantity: 1, passId };
const prepaid = { instrument: 'prepaid', quantity: 30000 };
const skipped = { instrument: 'skipped', quantity: 0 };

function invalid(input, field, code) {
  assert.throws(() => readCompletionResolveRequest(input), (error) => {
    assert.equal(error.status, 422);
    assert.equal(error.code, 'VALIDATION_FAILED');
    assert.deepEqual(error.details, { fields: [{ field, code }] });
    return true;
  });
}

function conflict(request, original, latest, reason) {
  assert.throws(() => assertAutomaticDeductionConfirmed(request, original, latest), (error) => {
    assert.equal(error.status, 409);
    assert.equal(error.toResponse().code, 'COMPLETION_PREVIEW_REQUIRED');
    assert.deepEqual(error.toResponse().details, { reason });
    return true;
  });
}

test('승인 본문은 기존 요청과 세 가지 자동 차감안을 받는다', () => {
  assert.deepEqual(readCompletionResolveRequest(baseRequest), baseRequest);
  for (const expectedDeduction of [pass, prepaid, skipped]) {
    const request = { ...baseRequest, customerName: '테스트', customerPhone: null, expectedDeduction };
    assert.deepEqual(readCompletionResolveRequest(request), request);
  }
  assert.deepEqual(readCompletionResolveRequest({
    ...baseRequest, expectedDeduction: { ...pass, passId: passId.toUpperCase() },
  }).expectedDeduction, pass);
});

test('승인 본문의 버전·동작·선택 입력을 검증하고 알 수 없는 필드를 거부한다', () => {
  invalid([], '', 'INVALID_SHAPE');
  invalid({ ...baseRequest, shopId: 'unexpected' }, '', 'UNKNOWN_FIELD');
  for (const value of [undefined, '1', 0, 1.2, Number.MAX_SAFE_INTEGER + 1]) {
    invalid({ ...baseRequest, cardVersion: value }, 'cardVersion', value === undefined ? 'REQUIRED' : 'INVALID_VALUE');
  }
  invalid({ ...baseRequest, customerVersion: null }, 'customerVersion', 'INVALID_VALUE');
  invalid({ ...baseRequest, action: 'dismiss' }, 'action', 'INVALID_VALUE');
  invalid({ ...baseRequest, completionStep: 'deduction_only' }, 'completionStep', 'INVALID_VALUE');
  invalid({ ...baseRequest, customerName: null }, 'customerName', 'INVALID_TYPE');
  invalid({ ...baseRequest, customerPhone: 123 }, 'customerPhone', 'INVALID_TYPE');
});

test('자동 차감안에 수단별 수량과 횟수권 ID를 강제한다', () => {
  for (const [value, field, code] of [
    [null, '', 'INVALID_SHAPE'],
    [[], '', 'INVALID_SHAPE'],
    [{ ...prepaid, instrument: 'other' }, '.instrument', 'INVALID_VALUE'],
    [{ ...pass, passId: undefined }, '.passId', 'REQUIRED'],
    [{ ...pass, passId: passId + '\n' }, '.passId', 'INVALID_ID'],
    [{ ...prepaid, passId }, '', 'UNKNOWN_FIELD'],
    [{ ...pass, quantity: 0 }, '.quantity', 'INVALID_VALUE'],
    [{ ...prepaid, quantity: 0 }, '.quantity', 'INVALID_VALUE'],
    [{ ...prepaid, quantity: '30000' }, '.quantity', 'INVALID_VALUE'],
    [{ ...prepaid, quantity: 1.25 }, '.quantity', 'INVALID_VALUE'],
    [{ ...skipped, quantity: 1 }, '.quantity', 'INVALID_VALUE'],
    [{ ...skipped, rank: 3 }, '', 'UNKNOWN_FIELD'],
  ]) {
    invalid({ ...baseRequest, expectedDeduction: value }, 'expectedDeduction' + field, code);
  }
});

test('원장이 지정한 수단은 별도로 검증하며 0 수량을 허용한다', () => {
  for (const walletOverride of [
    { instrument: 'pass', passId, sessions: 0 },
    { instrument: 'prepaid', amount: 0 },
    { instrument: 'skipped' },
  ]) {
    const parsed = readCompletionResolveRequest({ ...baseRequest, expectedDeduction: pass, walletOverride });
    assert.deepEqual(parsed.walletOverride, walletOverride);
    assert.doesNotThrow(() => assertAutomaticDeductionConfirmed(parsed, pass, prepaid));
  }
  invalid({ ...baseRequest, walletOverride: { instrument: 'pass', passId } }, 'walletOverride.sessions', 'REQUIRED');
  invalid({ ...baseRequest, walletOverride: { instrument: 'prepaid', amount: -1 } }, 'walletOverride.amount', 'INVALID_VALUE');
  invalid({ ...baseRequest, walletOverride: { instrument: 'skipped', amount: 0 } }, 'walletOverride', 'UNKNOWN_FIELD');
});

test('자동 차감 수단이나 횟수권 변경은 수량보다 먼저 재확인을 요구한다', () => {
  conflict(baseRequest, prepaid, skipped, 'INSTRUMENT_CHANGED');
  conflict(baseRequest, pass, prepaid, 'INSTRUMENT_CHANGED');
  conflict(baseRequest, pass, { ...pass, passId: anotherPassId }, 'INSTRUMENT_CHANGED');
  conflict(baseRequest, pass, { ...pass, passId: anotherPassId, quantity: 2 }, 'INSTRUMENT_CHANGED');
  const passWithoutId = { instrument: 'pass', quantity: 1 };
  conflict(baseRequest, passWithoutId, passWithoutId, 'INSTRUMENT_CHANGED');
});

test('자동 차감 수량의 증가·감소를 거부하고 새 미리 보기의 차감안을 받는다', () => {
  const original = prepaid;
  for (const quantity of [20000, 40000]) {
    const latest = { ...prepaid, quantity };
    conflict(baseRequest, original, latest, 'AMOUNT_CHANGED');
    conflict({ ...baseRequest, expectedDeduction: original }, original, latest, 'AMOUNT_CHANGED');
    const confirmedRequest = { ...baseRequest, expectedDeduction: latest };
    assert.doesNotThrow(() => assertAutomaticDeductionConfirmed(confirmedRequest, original, latest));
    const fingerprint = (request) => requestFingerprint('POST', '/api/actions/card-id/resolve', request);
    assert.notEqual(fingerprint(confirmedRequest), fingerprint({ ...baseRequest, expectedDeduction: original }));
  }
  conflict(baseRequest, pass, { ...pass, quantity: 2 }, 'AMOUNT_CHANGED');
});

test('잔액과 잔여 횟수만 달라지면 같은 차감안을 사용한다', () => {
  assert.doesNotThrow(() => assertAutomaticDeductionConfirmed(
    baseRequest, { ...prepaid, prepaidBalance: 50000 }, { ...prepaid, prepaidBalance: 20000 },
  ));
  assert.doesNotThrow(() => assertAutomaticDeductionConfirmed(
    { ...baseRequest, expectedDeduction: pass }, pass, { ...pass, passId: passId.toUpperCase(), remainingSessions: 2 },
  ));
  assert.doesNotThrow(() => assertAutomaticDeductionConfirmed(baseRequest, skipped, skipped));
});

function approvalOperations(message, customer = { outcome: 'applied' }, deduction = {
  ...prepaid, prepaidBalance: 12000, remainingSessions: null,
}) {
  const client = {};
  const calls = [];
  const operations = {
    applyCustomerChanges: async (tx) => {
      assert.equal(tx, client);
      calls.push('customer');
      return customer;
    },
    completeAndDebit: async (tx, latest) => {
      assert.equal(tx, client);
      calls.push(['complete', latest]);
      return { cardVersion: 2, deduction };
    },
    queuePostVisit: async (tx, applied) => {
      assert.equal(tx, client);
      calls.push(['queue', applied]);
      return message;
    },
    createSmsFollowUp: async (tx, result, applied) => {
      assert.equal(tx, client);
      calls.push(['follow-up', result, applied]);
      return 'follow-up-id';
    },
  };
  return {
    finish: (original, latest) => finishCompletionApproval(client, baseRequest, original, latest, operations),
    operations, calls, deduction,
  };
}

test('미리 보기 재확인이 필요하면 승인 중 쓰기를 호출하지 않는다', async () => {
  const { finish, calls } = approvalOperations({ outcome: 'queued' });
  await assert.rejects(finish(pass, prepaid), { code: 'COMPLETION_PREVIEW_REQUIRED' });
  assert.deepEqual(calls, []);
});

test('고객 번호 충돌은 원본 카드를 대기에 두고 선택 카드만 반환한다', async () => {
  const { finish, calls } = approvalOperations({ outcome: 'queued' }, { outcome: 'merge_required', choiceCardId: 'choice-id' });
  assert.deepEqual(await finish(prepaid, prepaid), {
    outcome: 'needs_input', cardStatus: 'pending', cardVersion: 1,
    choiceCard: { id: 'choice-id', kind: 'choice', category: 'merge_customers' },
  });
  assert.deepEqual(calls, ['customer']);
});

test('번호나 필수 변수가 빠지면 완료 결과를 유지하고 확정 차감값으로 문자 보완 카드를 만든다', async () => {
  for (const [message, plan, deduction] of [
    [{ outcome: 'needs_input', reason: 'missing_phone' }, prepaid, { ...prepaid, prepaidBalance: 12000, remainingSessions: null }],
    [{ outcome: 'needs_input', reason: 'invalid_template', templateCode: 'MISSING_VARIABLE' },
      pass, { ...pass, prepaidBalance: null, remainingSessions: 4 }],
  ]) {
    const { finish, calls } = approvalOperations(message, undefined, deduction);
    assert.deepEqual(await finish(plan, plan), {
      outcome: 'resolved', cardStatus: 'resolved', appointmentStatus: 'completed',
      cardVersion: 2, deduction, message: { status: 'needs_input', reason: message.reason, followUpCardId: 'follow-up-id' },
    });
    assert.deepEqual(calls, ['customer', ['complete', plan], ['queue', deduction], ['follow-up', message, deduction]]);
  }
});

test('큐 등록·기존 등록·발송 생략은 문자 보완 카드를 만들지 않는다', async () => {
  for (const message of [{ outcome: 'queued' }, { outcome: 'already_queued' }, { outcome: 'skipped', reason: 'opted_out' }]) {
    const { finish, calls, deduction } = approvalOperations(message);
    const result = await finish(prepaid, prepaid);
    assert.deepEqual(result.message, { status: message.outcome, ...(message.reason && { reason: message.reason }) });
    assert.deepEqual(calls, ['customer', ['complete', prepaid], ['queue', deduction]]);
  }
});

test('문자 보완 카드 저장 오류는 호출자 트랜잭션으로 전파된다', async () => {
  const { finish, operations } = approvalOperations({ outcome: 'needs_input', reason: 'missing_phone' });
  operations.createSmsFollowUp = async () => { throw new Error('write failed'); };
  await assert.rejects(finish(prepaid, prepaid), /write failed/);
});
