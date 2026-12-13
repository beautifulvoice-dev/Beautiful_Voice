// dev 전용: 테스트 매장 한 곳에 합성 예약 등록·문의 카드를 넣는다. 받은 연락 → 카드 실행기(나1)가 생기기 전 수락 흐름 확인용.
// 운영·파일럿에서 돌리지 않는다. 이름·번호·본문은 모두 합성이고, 번호는 가입자에게 주지 않는 010-0000 대역만 쓴다.
// 손님 문자가 나가지 않게 BV_SMS_DISPATCH_ENABLED가 'false'가 아니면 멈춘다.
//
// 쓰는 법(api 컨테이너 안, /repo/apps/server):
//   SEED_SHOP_NAME='매장 이름 일부' node scripts/dev-seed-home-cards.cjs   — 이름이 하나만 맞을 때 넣는다
//   node scripts/dev-seed-home-cards.cjs                                     — 매장 목록만 보여 준다
// 같은 날 다시 돌려도 받은 연락 ID가 같아 카드가 늘지 않는다(대기 카드가 있으면 그대로 둔다).
require('reflect-metadata');
const { DatabaseService } = require('../dist/database.service.js');
const { createHomeCard } = require('../dist/actions/home-cards.js');

const HOUR = 3_600_000;
const kstDay = (offsetDays, hour, minute = 0) => {
  const now = new Date(Date.now() + 9 * HOUR);
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + offsetDays, hour - 9, minute)).toISOString();
};

async function main() {
  if (process.env.BV_SMS_DISPATCH_ENABLED !== 'false') {
    throw new Error('BV_SMS_DISPATCH_ENABLED=false 인 컨테이너에서만 돌린다(손님 문자 방지).');
  }
  const db = new DatabaseService();
  await db.onModuleInit();
  try {
    // 배경 작업 역할은 매장 id만 읽는다. 이름은 매장마다 앱 역할로 읽는다(매장 격리 그대로).
    const { rows: ids } = await db.withSystem((c) => c.query('SELECT id FROM crm.shop ORDER BY id'));
    const shops = [];
    for (const { id } of ids) {
      const { rows: [row] } = await db.withShop(id, (c) => c.query('SELECT name FROM crm.shop WHERE id = $1', [id]));
      shops.push({ id, name: row.name });
    }
    const wanted = process.env.SEED_SHOP_NAME;
    if (!wanted) {
      for (const s of shops) console.log(`${s.id}  ${s.name}`);
      console.log('SEED_SHOP_NAME 으로 매장을 고르면 넣는다.');
      return;
    }
    const matched = shops.filter((s) => s.name.includes(wanted));
    if (matched.length !== 1) throw new Error(`매장 이름이 ${matched.length}곳과 맞는다: ${matched.map((s) => s.name).join(', ')}`);
    const shop = matched[0];
    const day = kstDay(0, 0).slice(0, 10);

    const created = await db.withShop(shop.id, async (tx) => {
      const { rows: [menu] } = await tx.query(
        'SELECT id, name FROM crm.menu WHERE shop_id = $1 AND active ORDER BY name LIMIT 1', [shop.id]);
      const contact = async (key, channel, text) => {
        const clientId = `dev-seed-${day}-${key}`;
        await tx.query(
          `INSERT INTO crm.inbound_contact (shop_id, client_contact_id, channel, occurred_at, raw_text)
           VALUES ($1, $2, $3, now(), $4) ON CONFLICT (shop_id, client_contact_id) DO NOTHING`, [shop.id, clientId, channel, text]);
        return (await tx.query('SELECT id FROM crm.inbound_contact WHERE shop_id = $1 AND client_contact_id = $2',
          [shop.id, clientId])).rows[0].id;
      };
      const receivedAt = new Date().toISOString();
      const cards = [
        ['예약 등록(메뉴 맞음)', await contact('booking-a', 'sms', '[합성] 내일 오후 2시 예약 가능할까요?'), {
          kind: 'booking_registration', summary: '내일 오후 2시 예약 요청', receivedAt,
          customerName: '합성 예약손님', customerPhone: '01000000101',
          startAt: kstDay(1, 14), durationMin: null, menuId: menu ? menu.id : null,
          menuText: menu ? menu.name : null, menuCheck: !menu, timeCheck: null,
        }],
        ['예약 등록(메뉴 확인·시각 후보 둘)', await contact('booking-b', 'kakao', '[합성] 모레 11시나 3시에 관리 받고 싶어요'), {
          kind: 'booking_registration', summary: '모레 11시 또는 3시 관리 요청', receivedAt,
          customerName: '합성 카톡손님', customerPhone: '01000000102',
          startAt: kstDay(2, 11), durationMin: 60, menuId: null, menuText: '관리', menuCheck: true,
          timeCheck: { ruleStartAt: kstDay(2, 11), modelStartAt: kstDay(2, 15) },
        }],
        ['문의', await contact('inquiry-a', 'sms', '[합성] 이번 주 토요일 오전에 자리 있나요?'), {
          kind: 'inquiry', summary: '토요일 오전 빈자리 문의', receivedAt,
          customerName: null, customerPhone: '01000000103', askedStartAt: kstDay(((6 - new Date(Date.now() + 9 * HOUR).getUTCDay()) + 7) % 7 || 7, 10),
        }],
      ];
      const out = [];
      for (const [label, contactId, payload] of cards) {
        const { id, created: isNew } = await createHomeCard(tx, shop.id, { contactId, payload });
        out.push(`${isNew ? '새로' : '이미'}  ${label}  ${id}`);
      }
      return out;
    });
    console.log(`매장: ${shop.name}`);
    for (const line of created) console.log(line);
  } finally {
    await db.onModuleDestroy();
  }
}

main().catch((error) => { console.error(error.message); process.exit(1); });
