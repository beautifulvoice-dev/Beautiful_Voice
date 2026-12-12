require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { Client } = require('pg');
const { DatabaseService } = require('../dist/database.service.js');

test('the app role can read and change only its current shop', async () => {
  assert.ok(process.env.DATABASE_URL);
  assert.ok(process.env.DATABASE_MIGRATION_URL);
  const admin = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
  const unscoped = new Client({ connectionString: process.env.DATABASE_URL });
  const db = new DatabaseService();
  const [shopA, shopB] = [randomUUID(), randomUUID()];
  const [memberA, memberB] = [randomUUID(), randomUUID()];

  await admin.connect();
  try {
    await admin.query('INSERT INTO crm.shop (id, name) VALUES ($1, $3), ($2, $4)', [
      shopA, shopB, 'Synthetic A', 'Synthetic B',
    ]);
    await admin.query(
      "INSERT INTO crm.shop_member (shop_id, user_id, kakao_user_id) VALUES ($1, $3, '123'), ($2, $4, '456')",
      [shopA, shopB, memberA, memberB],
    );

    await unscoped.connect();
    assert.equal((await unscoped.query('SELECT id FROM crm.shop')).rowCount, 0);
    assert.equal((await unscoped.query('SELECT id FROM crm.shop_member')).rowCount, 0);

    await db.onModuleInit();
    assert.deepEqual(await db.findKakaoOwner('123'), { userId: memberA, shopId: shopA });
    assert.deepEqual(await db.findKakaoOwner('456'), { userId: memberB, shopId: shopB });
    assert.equal(await db.findKakaoOwner('789'), null);
    assert.equal(await db.findOwnerShop(memberA), shopA);
    assert.equal(await db.findOwnerShop(memberB), shopB);
    assert.equal(await db.findOwnerShop(randomUUID()), null);

    await unscoped.query('BEGIN');
    await unscoped.query("SELECT set_config('app.authenticated_user_id', $1, true)", [memberA]);
    assert.deepEqual((await unscoped.query('SELECT shop_id FROM crm.shop_member')).rows, [
      { shop_id: shopA },
    ]);
    assert.equal((await unscoped.query('SELECT id FROM crm.shop')).rowCount, 0);
    await unscoped.query("SELECT set_config('app.shop_id', $1, true)", [shopB]);
    assert.deepEqual((await unscoped.query('SELECT shop_id FROM crm.shop_member')).rows, [
      { shop_id: shopB },
    ]);
    await unscoped.query('COMMIT');
    assert.equal((await unscoped.query('SELECT id FROM crm.shop_member')).rowCount, 0);

    await db.withShop(shopA, async (client) => {
      const setHours = (shop) => client.query(
        'UPDATE crm.shop SET pre_visit_hours = 12 WHERE id = $1 RETURNING pre_visit_hours', [shop]);
      assert.deepEqual((await setHours(shopA)).rows, [{ pre_visit_hours: 12 }]);
      assert.equal((await setHours(shopB)).rowCount, 0);
      assert.deepEqual((await client.query('SELECT id FROM crm.shop')).rows, [{ id: shopA }]);
      assert.deepEqual((await client.query('SELECT user_id FROM crm.shop_member')).rows, [
        { user_id: memberA },
      ]);
      assert.equal((await client.query('UPDATE crm.shop SET name = $1', ['Updated A'])).rowCount, 1);
      assert.equal((await client.query('UPDATE crm.shop SET name = $1 WHERE id = $2', [
        'Blocked', shopB,
      ])).rowCount, 0);
    });
    const consent = { version: randomUUID(), text: 'Synthetic consent' };
    await db.recordOwnerConsent(memberA, consent);
    await db.recordOwnerConsent(memberA, consent);
    assert.equal(await db.ownerConsentAccepted(memberA, consent.version), true);
    assert.equal(await db.ownerConsentAccepted(memberB, consent.version), false);
    const { rows: receipts } = await admin.query(
      "SELECT detail, actor, recorded_at, expires_at FROM crm.event_log WHERE shop_id = $1 AND event_type = 'owner_consent'", [shopA],
    );
    assert.equal(receipts.length, 1, '같은 판은 한 줄');
    assert.deepEqual(receipts[0].detail, { version: consent.version, text: consent.text });
    assert.equal(receipts[0].actor, 'owner');
    assert.equal(receipts[0].expires_at, null, '동의는 영구 보관');
    assert.ok(receipts[0].recorded_at instanceof Date);
    await assert.rejects(
      db.withShop(shopA, (client) => client.query('DELETE FROM crm.shop_member')),
      { code: '42501' },
    );

    await db.withShop(shopB, async (client) => {
      assert.deepEqual((await client.query('SELECT name FROM crm.shop')).rows, [
        { name: 'Synthetic B' },
      ]);
    });

    await admin.query('UPDATE crm.shop_member SET user_id = $1 WHERE shop_id = $2', [memberA, shopB]);
    assert.equal(await db.findOwnerShop(memberA), null);
  } finally {
    await db.onModuleDestroy();
    await unscoped.end();
    await admin.query('DELETE FROM crm.event_log WHERE shop_id IN ($1, $2)', [shopA, shopB]);
    await admin.query('DELETE FROM crm.shop_member WHERE shop_id IN ($1, $2)', [shopA, shopB]);
    await admin.query('DELETE FROM crm.shop WHERE id IN ($1, $2)', [shopA, shopB]);
    await admin.end();
  }
});

test('legacy 006 appointment tables are gone (040) and crm.appointment is the M1 table renamed (044)', async () => {
  const db = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
  await db.connect();
  try {
    const { rows } = await db.query(`SELECT to_regclass('crm.appointment_m1') AS old_name, to_regclass('crm.appointment_event') AS event,
      to_regprocedure('crm.record_appointment_event()') AS fn,
      EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'crm' AND table_name = 'appointment' AND column_name = 'cycle_seq') AS m1`);
    assert.deepEqual(rows[0], { old_name: null, event: null, fn: null, m1: true });
  } finally {
    await db.end();
  }
});

test('040 stops instead of dropping legacy appointment tables that still hold rows (#250 review)', async () => {
  const sql = require('node:fs').readFileSync(require('node:path').join(__dirname, '../db/migrations/040-drop-legacy-appointment.sql'), 'utf8');
  const db = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
  await db.connect();
  try {
    await db.query('BEGIN');
    // 이미 지운 DB에서 옛 표 모양만 잠깐 되살려 합성 행 하나를 넣고 040을 다시 돌린다. 끝에서 모두 되돌린다.
    // 044 뒤에는 crm.appointment가 지금 예약 표라, 040이 보던 이름 자리를 비우려고 잠깐 옮긴다.
    await db.query('ALTER TABLE crm.appointment RENAME TO appointment_040_test');
    await db.query('CREATE TABLE crm.appointment (id uuid); CREATE TABLE crm.appointment_event (id uuid)');
    await db.query('INSERT INTO crm.appointment VALUES (gen_random_uuid())');
    await assert.rejects(db.query(sql), { code: '23514', message: /legacy crm\.appointment still has data: 1 appointment rows, 0 event rows/ });
  } finally {
    await db.query('ROLLBACK');
    await db.end();
  }
});

test('AI cannot write settings, supervisors cannot write CRM, and owners cannot append history directly', async () => {
  assert.ok(process.env.DATABASE_MIGRATION_URL);
  const db = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
  await db.connect();
  try {
    for (const [role, sql] of [
      ['bv_ai_executor', 'UPDATE crm.shop SET business_hours = business_hours'],
      ['bv_ops', "UPDATE crm.customer SET name = 'Synthetic customer'"],
      ['bv_app', 'UPDATE crm.shop SET sms_paused_at = now()'],
      ['bv_app', `INSERT INTO crm.event_log (shop_id, trace_id, event_type, result_code, target_kind, target_id, expires_at, detail)
        VALUES (gen_random_uuid(), gen_random_uuid(), 'appointment_history', 'created', 'appointment', gen_random_uuid(), NULL,
                '{"version":1,"before":null,"after":{}}')`],
    ]) {
      await db.query('BEGIN');
      try {
        await db.query(`SET LOCAL ROLE ${role}`);
        assert.equal((await db.query('SELECT current_user')).rows[0].current_user, role);
        await assert.rejects(db.query(sql), { code: '42501' });
      } finally {
        await db.query('ROLLBACK');
      }
    }
  } finally {
    await db.end();
  }
});

test('startup rejects the migration account', async () => {
  assert.ok(process.env.DATABASE_URL);
  assert.ok(process.env.DATABASE_MIGRATION_URL);
  const appUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = process.env.DATABASE_MIGRATION_URL;
  try {
    await assert.rejects(new DatabaseService().onModuleInit(), /unprivileged CRM application role/);
  } finally {
    process.env.DATABASE_URL = appUrl;
  }
});


test('018: the worker can only resume a rescheduled completion card with a new snapshot', async () => {
  const client = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
  const [shopId, otherShopId, customerId, appointmentId, secondId, cardId, userDismissedCardId] =
    Array.from({ length: 7 }, () => randomUUID());
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query("INSERT INTO crm.shop (id, name) VALUES ($1, 'Synthetic S6'), ($2, 'Synthetic other')", [shopId, otherShopId]);
    await client.query("INSERT INTO crm.customer (id, shop_id, name, created_source) VALUES ($1,$2,'Synthetic','web_manual')", [customerId, shopId]);
    const { rows: appointments } = await client.query(`
      INSERT INTO crm.appointment (id, shop_id, customer_id, start_at, duration_min, created_source)
      VALUES ($1,$3,$4,now(),30,'web_manual'), ($2,$3,$4,now(),30,'web_manual') RETURNING cycle_seq`, [appointmentId, secondId, shopId, customerId]);
    assert.deepEqual(appointments, [{ cycle_seq: 1 }, { cycle_seq: 1 }]);
    await client.query(`
      INSERT INTO crm.action_cards (id, shop_id, customer_id, appointment_id, appointment_version, available_at, status, resolved_at, dismiss_reason)
      VALUES ($1,$5,$6,$3,1,now(),'dismissed',now(),'rescheduled'), ($2,$5,$6,$4,1,now(),'dismissed',now(),'user')`,
    [cardId, userDismissedCardId, appointmentId, secondId, shopId, customerId]);

    const resume = (id, version) => client.query(`
      UPDATE crm.action_cards SET appointment_version = $3, status = 'pending',
        resolved_at = NULL, dismiss_reason = NULL, available_at = now(), initial_deduction = '{"instrument":"skipped","quantity":0}'
      WHERE shop_id = $1 AND id = $2
      RETURNING id, cycle_seq, appointment_version, version`, [shopId, id, version]);
    await client.query('SET LOCAL ROLE bv_system');
    await client.query("SELECT set_config('app.shop_id', $1, true)", [shopId]);
    await client.query('SAVEPOINT stale_resume');
    await assert.rejects(resume(cardId, 1), { code: '23514' });
    await client.query('ROLLBACK TO SAVEPOINT stale_resume');
    assert.equal((await resume(userDismissedCardId, 2)).rowCount, 0);

    await client.query('RESET ROLE');
    const { rows: [changed] } = await client.query(
      "UPDATE crm.appointment SET start_at = start_at + interval '1 hour' WHERE id = $1 RETURNING version", [appointmentId]);
    await client.query('SET LOCAL ROLE bv_system');
    await client.query("SELECT set_config('app.shop_id', $1, true)", [otherShopId]);
    assert.equal((await resume(cardId, changed.version)).rowCount, 0);
    await client.query("SELECT set_config('app.shop_id', $1, true)", [shopId]);
    assert.deepEqual((await resume(cardId, changed.version)).rows, [
      { id: cardId, cycle_seq: 1, appointment_version: changed.version, version: 2 },
    ]);
    assert.equal((await resume(cardId, changed.version)).rowCount, 0);

    assert.deepEqual((await client.query(`SELECT c.appointment_start_at = a.start_at AND
      c.appointment_duration_min = a.duration_min AND c.appointment_menu_id IS NOT DISTINCT FROM a.menu_id AS current,
      c.initial_deduction FROM crm.action_cards c JOIN crm.appointment a ON a.shop_id = c.shop_id AND a.id = c.appointment_id
      WHERE c.id = $1`, [cardId])).rows, [{ current: true, initial_deduction: { instrument: 'skipped', quantity: 0 } }]);
    const rejects = async (query, code) => {
      await client.query('SAVEPOINT denied');
      await assert.rejects(query, { code });
      await client.query('ROLLBACK TO SAVEPOINT denied');
    };
    const promote = (deduction) => client.query(`INSERT INTO crm.action_cards
      (shop_id,customer_id,appointment_id,appointment_version,available_at,initial_deduction)
      VALUES ($1,$2,$3,1,now(),$4) RETURNING appointment_duration_min`, [shopId, customerId, secondId, deduction]);
    await rejects(() => promote(null), '42501');
    await rejects(() => promote({ instrument: 'prepaid', quantity: 0 }), '23514');
    const candidateId = randomUUID();
    await client.query('RESET ROLE');
    await client.query("INSERT INTO crm.customer (id,shop_id,name,created_source) VALUES ($1,$2,'Synthetic candidate','web_manual')", [candidateId, shopId]);
    await client.query('SET LOCAL ROLE bv_app');
    const child = (kind, reason, deduction, candidate, cycle = 1) => client.query(`
      INSERT INTO crm.action_cards (shop_id,customer_id,appointment_id,appointment_version,cycle_seq,kind,available_at,
        source_action_card_id,follow_up_reason,confirmed_deduction,conflicting_customer_id)
      VALUES ($1,$2,$3,$4,$5,$6,now(),$7,$8,$9,$10) RETURNING kind, confirmed_deduction`,
    [shopId, customerId, appointmentId, changed.version, cycle, kind, cardId, reason, deduction, candidate]);
    const confirmed = { kind: 'amount', amount: 10000, walletBalance: 25000 };
    await rejects(() => child('sms_follow_up', 'missing_phone', confirmed, null), '42501');
    await rejects(() => child('choice', 'merge_customers', null, candidateId, 2), '42501');
    assert.equal((await child('choice', 'merge_customers', null, candidateId)).rows[0].kind, 'choice');
    await rejects(() => child('choice', 'merge_customers', null, candidateId), '23505');
    await client.query("UPDATE crm.action_cards SET status = 'resolved', resolved_at = now() WHERE id = $1", [cardId]);
    assert.deepEqual((await child('sms_follow_up', 'missing_phone', confirmed, null)).rows[0].confirmed_deduction, confirmed);
    await rejects(() => child('sms_follow_up', 'missing_phone', confirmed, null), '23505');
    await client.query(`INSERT INTO crm.sms_messages (shop_id,customer_id,appointment_id,action_card_id,operation_key,rendered_body,scheduled_at)
      VALUES ($1,$2,$3,$4,'synthetic-post','Synthetic SMS',now())`, [shopId, customerId, appointmentId, cardId]);
    await rejects(() => client.query("UPDATE crm.sms_messages SET status='cancelled',cancel_reason='sms_opt_out',rendered_body='Changed'"), '42501');
    assert.deepEqual((await client.query(`UPDATE crm.sms_messages SET status='cancelled',cancel_reason='sms_opt_out'
      WHERE shop_id=$1 AND action_card_id=$2 RETURNING status,cancel_reason,rendered_body`, [shopId, cardId])).rows,
    [{ status: 'cancelled', cancel_reason: 'sms_opt_out', rendered_body: 'Synthetic SMS' }]);
    assert.equal((await client.query("UPDATE crm.sms_messages SET status='queued',cancel_reason=NULL")).rowCount, 0);
    assert.equal((await client.query(`UPDATE crm.action_cards SET status='dismissed',dismiss_reason='phone_changed',resolved_at=now()
      WHERE shop_id=$1 AND source_action_card_id=$2 AND kind='sms_follow_up'`, [shopId, cardId])).rowCount, 1);
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    await client.end();
  }
});
