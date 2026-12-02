const assert = require('node:assert/strict');
const test = require('node:test');
const dismissal = require('../dist/actions/completion-dismiss.service.js');
const promotion = require('../dist/completion/promotion.js');
const { CompletionPromotionScheduler } = require('../dist/completion/promotion-scheduler.js');

test('a tick scopes and locks each shop, skips overlap and continues after a shop fails', async (t) => {
  const beforeMidnight = new Date('2026-11-30T14:59:59.000Z');
  const afterMidnight = new Date('2026-11-30T15:00:01.000Z');
  t.mock.timers.enable({ apis: ['Date'], now: beforeMidnight });
  const shops = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
  const transactions = [];
  const db = {
    async withSystem(run) {
      const queries = [];
      const client = {
        queries,
        async query(sql, params) {
          queries.push({ sql, params });
          if (sql.includes('pg_advisory_xact_lock') && params?.[0] === shops[1]) {
            t.mock.timers.setTime(afterMidnight.getTime());
          }
          return { rows: shops.map((id) => ({ id })) };
        },
      };
      transactions.push(queries);
      return run(client);
    },
  };
  const scheduler = new CompletionPromotionScheduler(db);
  const logError = t.mock.method(scheduler.logger, 'error', () => {});
  const attempts = [];
  const finalized = [];
  t.mock.method(dismissal, 'finalizeExpiredDismissals', async (client, id) => { finalized.push({ queries: client.queries.length, id }); return 0; });
  t.mock.method(promotion, 'promoteCompletionCards', async (client, id, now) => {
    attempts.push({ queries: [...client.queries], id, now });
    if (id === shops[0]) throw new Error('promotion failed');
  });

  const firstTick = scheduler.tick();
  await scheduler.tick();
  await firstTick;

  assert.equal(transactions.length, 3);
  assert.match(transactions[0][0].sql, /SELECT id FROM crm\.shop/);
  assert.deepEqual(attempts.map(({ id }) => id), shops);
  for (const { queries, id } of attempts) {
    assert.equal(queries.length, 2);
    assert.match(queries[0].sql, /set_config\('app\.shop_id'/);
    assert.match(queries[1].sql, /pg_advisory_xact_lock/);
    assert.deepEqual(queries.map(({ params }) => params), [[id], [id]]);
  }
  assert.deepEqual(attempts.map(({ now }) => now.toISOString()), [
    beforeMidnight.toISOString(),
    afterMidnight.toISOString(),
  ]);
  // 3초 기한이 지난 치우기 확정은 같은 매장 잠금 안에서 승격보다 먼저 돈다.
  assert.deepEqual(finalized, shops.map((id) => ({ queries: 2, id })));
  assert.equal(logError.mock.callCount(), 1);

  scheduler.onModuleDestroy();
  await scheduler.tick();
  assert.equal(transactions.length, 3);
});
