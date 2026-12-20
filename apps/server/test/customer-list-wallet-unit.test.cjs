// 고객 목록 줄 지갑 요약 — DB 없이 도는 단위 테스트. 실제 합계는 customer-list-wallet-db(CI)가 본다. 합성 값만 쓴다.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { CustomerService } = require('../dist/customers/customer.service.js');

const shop = randomUUID();
const row = (over = {}) => ({
  id: randomUUID(), version: 1, createdAt: new Date(0), updatedAt: new Date(0), name: '합성', phone: '01000000001', memo: null,
  birthdate: null, address: null, neighborhood: null, active: true, deactivatedAt: null, smsOptOut: false, rank: 0,
  prepaidBalance: '0', primaryPass: null, ...over,
});

function fakeClient(rows) {
  const calls = [];
  return { calls, async query(sql, params) { calls.push({ sql, params }); return { rows, rowCount: rows.length }; } };
}

test('잔액(bigint 글자)은 숫자로, 대표 횟수권은 그대로, 순위는 응답에서 뺀다', async () => {
  const client = fakeClient([row({ prepaidBalance: '-30000', primaryPass: { name: '합성 10회권', remainingSessions: 9 } }), row()]);
  const page = await new CustomerService({}).list(client, shop, { limit: '5' });
  assert.deepEqual(page.items.map((c) => [c.prepaidBalance, c.primaryPass, 'rank' in c]), [
    [-30000, { name: '합성 10회권', remainingSessions: 9 }, false], [0, null, false],
  ]);
});

test('지갑 합계는 고른 쪽(LIMIT 뒤)에만, 같은 매장 조건으로 한 쿼리에서 읽는다(줄마다 요청 없음)', async () => {
  const client = fakeClient([]);
  await new CustomerService({}).list(client, shop, { q: '합성', limit: '5' });
  assert.equal(client.calls.length, 1);
  const { sql, params } = client.calls[0];
  assert.equal(params[0], shop);
  assert.ok(sql.indexOf('LIMIT $7) page') < sql.lastIndexOf('ORDER BY'), '바깥에서 다시 정렬');
  assert.match(sql, /e\.shop_id = \$1 AND e\.customer_id = page\.id AND e\.unit_type = 'amount' AND e\.deleted_at IS NULL/);
  assert.match(sql, /p\.shop_id = \$1 AND p\.customer_id = page\.id AND p\.is_primary AND p\.is_active/);
});
