// A4 맥락 불러오기 — 받은 글 한 건의 선별 입력과 모델 맥락(ContextBundle)을 DB에서 모은다(에이전트 설계 4-1·4-2절).
// 매장 트랜잭션(withShop) 안에서만 부른다. 쿼리마다 shop_id 조건을 단다(RLS가 최종 보장).
// - 같은 상대: 번호가 있으면 번호(채널 가리지 않음). 번호 없는 카카오는 같은 카카오 표시 이름 대화만(I-11·I-56).
// - 앞 연락: 최근 72시간 + 그보다 오래됐어도 대기 카드·예정 예약에 이어진 연락(말소 규칙, 056·058). 최대 12건.
//   네이버 알림은 번호가 없어 다른 연락과 잇지 않는다(설계 4-1). 말소·스팸 등으로 닫힌 글·민감 글은 뺀다.
//   우리 시스템이 보낸 문자(crm.sms_messages)도 같은 72시간 안에서 넣는다.
// - 대기 카드·예정 예약(앞으로 14일)·메뉴(별칭 포함)·14일 안 휴무일.
// - 통화(A11)는 받아쓴 글(transcript)을 지금 연락 본문으로 쓴다. 선별 입력은 없다(통화는 글 선별 규칙을 거치지 않는다).
// - 카카오 묶음(bundle_id = 이 연락)이면 말풍선 글을 받은 순서대로 이어 한 건으로 판정하고, 묶음 말풍선은 앞 연락에 넣지 않는다(I-10).
import { joinBubbles } from '@bv/judgment/bundle';
import type { ContactChannel, ContextBundle, OpenCard, OpenCardKind, ThreadEntry } from '@bv/judgment/context';
import type { ScreeningInput } from '@bv/judgment/screening';
import type { PoolClient } from 'pg';

export interface LoadedContact {
  id: string;
  traceId: string;
  channel: ContactChannel;
  /** 번호가 있는 상대인지. 번호 없는 통화는 판정만 하고 카드를 만들지 않는다. */
  hasPhone: boolean;
  direction: 'inbound' | 'outbound';
  /** 대표 번호(D-37)에서 전해 온 문자. 보낸 사람은 손님이 아니다 — 예약 카드를 만들지 않고 "전달받은 문의"로만 남긴다. */
  relayed: boolean;
  occurredAt: Date;
  judgeAttempts: number;
  /** 이 판정에 든 연락. 묶음이면 말풍선 모두(대표가 처음), 아니면 자기 하나. */
  bundleIds: string[];
}

export interface LoadedContext {
  contact: LoadedContact;
  /** 통화면 null(글 선별 규칙을 거치지 않음). */
  screening: ScreeningInput | null;
  bundle: ContextBundle;
}

const THREAD_HOURS = 72;
const OPEN_KINDS: OpenCardKind[] = ['booking_registration', 'inquiry', 'booking_change', 'booking_cancel'];

/**
 * ASSUMPTION: 수집(주드)이 민감 글 가림을 아직 하지 않는다. 그 전까지 인증번호·카드 승인·입출금 알림으로 보이는 글은
 * 모델에 보내지 않고 sensitive_redacted로 닫는다(S-R3). 본문 가림은 수집 쪽 일이라 여기서는 하지 않는다(원본 불변).
 */
const SENSITIVE = /인증\s*번호|인증\s*코드|verification\s*code|OTP|승인\s*\d|\d+원\s*(?:승인|결제|출금|입금)|(?:출금|입금|잔액)\s*[:：]?\s*[\d,]+원|계좌\s*번호/i;

/** 우리 문자가 나가는 대표 번호(D-37, 12/28까지 하나). 발신 설정과 같은 값을 쓴다. 비어 있으면 전달 문자를 가려내지 못한다. */
export const relayNumberFromEnv = (env: NodeJS.ProcessEnv = process.env): string | null => env.BV_SOLAPI_SENDER?.replace(/\D/g, '') || null;

/** 판정할 연락 한 건의 맥락. 글·받아쓴 글이 없거나(말소·받아쓰기 전) 음성 기록이면 null. */
export async function loadContext(client: PoolClient, shopId: string, contactId: string): Promise<LoadedContext | null> {
  const { rows: [row] } = await client.query<{
    id: string; trace_id: string; channel: string; direction: 'inbound' | 'outbound'; raw_text: string | null; transcript: string | null;
    counterpart_phone: string | null; sender_label: string | null; is_saved_contact: boolean | null;
    occurred_at: Date; filter_reason: string | null; judge_attempts: number; timezone: string; bundle_id: string | null;
  }>(`
    SELECT c.id, c.trace_id, c.channel, c.direction, c.raw_text, c.transcript, c.counterpart_phone, c.sender_label, c.is_saved_contact,
           c.occurred_at, c.filter_reason, c.judge_attempts, s.timezone, c.bundle_id
      FROM crm.inbound_contact c JOIN crm.shop s ON s.id = c.shop_id
     WHERE c.shop_id = $1 AND c.id = $2 AND c.erased_at IS NULL`, [shopId, contactId]);
  if (!row || row.channel === 'voice') return null;
  if (row.channel === 'call') row.raw_text = row.transcript;
  if (row.raw_text === null) return null;
  const { rows: bubbles } = row.bundle_id !== row.id ? { rows: [{ id: row.id, raw_text: row.raw_text }] } : await client.query<{ id: string; raw_text: string | null }>(`
    SELECT id, raw_text FROM crm.inbound_contact WHERE shop_id = $1 AND bundle_id = $2 AND erased_at IS NULL ORDER BY occurred_at, id`, [shopId, row.id]);

  // 대표 번호와 주고받은 문자는 상대를 정하지 않는다 — 전달한 사람의 고객·예약·카드나 다른 손님의 전달 글이 섞이지 않게.
  const relay = row.channel === 'sms' && row.counterpart_phone !== null && row.counterpart_phone === relayNumberFromEnv();
  const phone = !relay && row.counterpart_phone && row.counterpart_phone !== '' ? row.counterpart_phone : null;
  // 번호 없는 카카오만 표시 이름으로 같은 대화를 찾는다. 그 밖에 번호가 없으면 같은 상대를 정하지 않는다.
  const kakaoLabel = phone === null && row.channel === 'kakao' ? row.sender_label : null;
  const sameParty = `(($3::text IS NOT NULL AND x.counterpart_phone = $3) OR ($4::text IS NOT NULL AND x.channel = 'kakao' AND x.counterpart_phone IS NULL AND x.sender_label = $4))`;

  // 숨긴 고객은 등록 고객으로 보지 않는다 — 번호만 남은 숨긴 고객 때문에 낱말 관문을 건너뛰지 않게(#321 리뷰).
  const { rows: [customer] } = phone === null ? { rows: [] } : await client.query<{ id: string }>(
    'SELECT id FROM crm.customer WHERE shop_id = $1 AND phone = $2 AND active ORDER BY created_at LIMIT 1', [shopId, phone]);
  const customerId = customer?.id ?? null;

  const { rows: cards } = await client.query<{ id: string; kind: OpenCardKind; start_at: string | null; menu_name: string | null; contact_ids: string[]; time_check: boolean; menu_check: boolean }>(`
    SELECT a.id, a.kind, coalesce(a.payload->>'startAt', a.payload->>'askedStartAt') AS start_at,
           coalesce(m.name, a.payload->>'menuText') AS menu_name, a.contact_ids,
           (a.payload->'timeCheck') IS NOT NULL AND jsonb_typeof(a.payload->'timeCheck') = 'object' AS time_check,
           coalesce((a.payload->>'menuCheck')::boolean, false) AS menu_check
      FROM crm.action_cards a
      LEFT JOIN crm.menu m ON m.shop_id = a.shop_id AND m.id = (a.payload->>'menuId')::uuid
     WHERE a.shop_id = $1 AND a.status = 'pending' AND a.kind = ANY($2::text[])
       AND (($5::uuid IS NOT NULL AND a.customer_id = $5)
         OR EXISTS (SELECT 1 FROM crm.inbound_contact x WHERE x.shop_id = $1 AND x.id = ANY(a.contact_ids) AND x.id <> $6 AND ${sameParty}))
     ORDER BY a.created_at, a.id`, [shopId, OPEN_KINDS, phone, kakaoLabel, customerId, row.id]);
  const pendingContactIds = cards.flatMap((card) => card.contact_ids);

  const { rows: appointments } = customerId === null ? { rows: [] } : await client.query<{ id: string; start_at: Date; menu_name: string | null }>(`
    SELECT a.id, a.start_at, m.name AS menu_name FROM crm.appointment a
      LEFT JOIN crm.menu m ON m.shop_id = a.shop_id AND m.id = a.menu_id
     WHERE a.shop_id = $1 AND a.customer_id = $2 AND a.status = 'scheduled'
       AND a.start_at >= $3::timestamptz - interval '3 hours' AND a.start_at < $3::timestamptz + interval '14 days'
     ORDER BY a.start_at LIMIT 5`, [shopId, customerId, row.occurred_at]);

  // 예정 예약에 이어진 앞 연락: 그 예약을 만든 카드(수락 결과 outcome_final_ref, 066)·고치려 한 카드(target_appointment_id)의 연락. 처리됐어도 본다. 말소는 카드가 가리키는 연락을 지우지 않는다(058).
  const { rows: appointmentContacts } = appointments.length === 0 ? { rows: [] } : await client.query<{ id: string }>(`
    SELECT DISTINCT unnest(contact_ids) AS id FROM crm.action_cards
     WHERE shop_id = $1 AND (target_appointment_id = ANY($2::uuid[])
       OR (outcome_final_ref->>'kind' = 'appointment' AND (outcome_final_ref->>'id')::uuid = ANY($2::uuid[])))`,
  [shopId, appointments.map((a) => a.id)]);
  const cardContactIds = [...pendingContactIds, ...appointmentContacts.map((c) => c.id)];

  const { rows: thread } = await client.query<{ id: string; occurred_at: Date; channel: ContactChannel; direction: string; raw_text: string | null; summary: string | null }>(`
    SELECT x.id, x.occurred_at, x.channel, x.direction, x.raw_text, x.structured->>'summary' AS summary
      FROM crm.inbound_contact x
     WHERE x.shop_id = $1 AND x.id <> $6 AND x.erased_at IS NULL AND x.channel NOT IN ('voice', 'naver')
       AND x.occurred_at <= $2 AND ${sameParty} AND x.bundle_id IS DISTINCT FROM $6
       AND x.status <> 'ignored' AND x.filter_reason IS DISTINCT FROM 'sensitive_redacted'
       AND (x.occurred_at > $2::timestamptz - interval '${THREAD_HOURS} hours' OR x.id = ANY($5::uuid[]))
     ORDER BY x.occurred_at DESC LIMIT 12`, [shopId, row.occurred_at, phone, kakaoLabel, cardContactIds, row.id]);

  // 받는 고객 이름은 본문에서 [고객]으로 가려 모델에 보낸다(#319 리뷰, ThreadEntry.maskNames).
  const { rows: systemSms } = phone === null ? { rows: [] } : await client.query<{ id: string; at: Date; body: string; customer_name: string | null }>(`
    SELECT m.id, m.scheduled_at AS at, m.rendered_body AS body, c.name AS customer_name
      FROM crm.sms_messages m
      LEFT JOIN crm.customer c ON c.shop_id = m.shop_id AND c.id = m.customer_id
     WHERE m.shop_id = $1 AND m.recipient_phone = $2 AND m.rendered_body IS NOT NULL AND m.status IN ('sending', 'sent', 'unknown')
       AND m.scheduled_at <= $3 AND m.scheduled_at > $3::timestamptz - interval '${THREAD_HOURS} hours'
     ORDER BY m.scheduled_at DESC LIMIT 12`, [shopId, phone, row.occurred_at]);

  // 매장이 보낸 안내가 대표 번호에서 그대로 돌아온 것은 문의가 아니다. 누구에게 보냈든 최근 보낸 글과 견준다(번호로는 찾을 수 없다).
  const { rows: relayEchoes } = !relay ? { rows: [] } : await client.query<{ body: string }>(`
    SELECT DISTINCT rendered_body AS body FROM crm.sms_messages
     WHERE shop_id = $1 AND rendered_body IS NOT NULL AND status IN ('sending', 'sent', 'unknown')
       AND scheduled_at <= $2 AND scheduled_at > $2::timestamptz - interval '${THREAD_HOURS} hours'`, [shopId, row.occurred_at]);

  const { rows: menus } = await client.query<{ name: string }>(`
    SELECT name FROM (SELECT name, created_at, id, 0 AS alias FROM crm.menu WHERE shop_id = $1 AND active
                      UNION ALL SELECT unnest(aliases), created_at, id, 1 FROM crm.menu WHERE shop_id = $1 AND active) n
     ORDER BY created_at, id, alias, name`, [shopId]);

  const { rows: closed } = await client.query<{ day: string }>(`
    SELECT to_char(d, 'YYYY-MM-DD') AS day
      FROM generate_series(($2::timestamptz AT TIME ZONE $3)::date, ($2::timestamptz AT TIME ZONE $3)::date + 13, interval '1 day') AS d
     WHERE EXISTS (SELECT 1 FROM crm.shop_closure k WHERE k.shop_id = $1
                     AND ((k.kind = 'weekly' AND k.weekday = extract(isodow FROM d)) OR (k.kind <> 'weekly' AND d::date BETWEEN k.start_date AND k.end_date)))
     ORDER BY d`, [shopId, row.occurred_at, row.timezone]);

  const text = joinBubbles(bubbles.flatMap((b) => b.raw_text === null ? [] : [b.raw_text]));
  const entries: ThreadEntry[] = [
    ...thread.map((t): ThreadEntry => ({
      id: t.id, occurredAt: t.occurred_at, channel: t.channel, from: t.direction === 'outbound' ? 'owner' : 'customer',
      text: t.channel === 'call' ? null : t.raw_text, summary: t.summary,
    })),
    ...systemSms.map((m): ThreadEntry => ({
      id: m.id, occurredAt: m.at, channel: 'sms', from: 'system', text: m.body, summary: null, maskNames: m.customer_name === null ? [] : [m.customer_name],
    })),
  ];
  const openCards: OpenCard[] = cards.map((card) => ({
    id: card.id, kind: card.kind, startAt: card.start_at === null ? null : new Date(card.start_at), menuName: card.menu_name,
    checks: [...(card.time_check ? ['시각 확인 중'] : []), ...(card.menu_check ? ['메뉴 확인 중'] : [])],
  }));
  const channel = row.channel as LoadedContact['channel'];

  return {
    contact: { id: row.id, traceId: row.trace_id, channel, direction: row.direction, occurredAt: row.occurred_at, judgeAttempts: row.judge_attempts, bundleIds: bubbles.map((b) => b.id), hasPhone: phone !== null,
      relayed: relay && row.direction === 'inbound' },
    screening: channel === 'call' ? null : {
      channel, direction: row.direction, text, senderLabel: row.sender_label,
      sensitiveRedacted: row.filter_reason === 'sensitive_redacted' || SENSITIVE.test(text),
      knownCustomer: customerId !== null, isSavedContact: row.is_saved_contact, hasOpenCard: openCards.length > 0,
      kakaoGroupChat: null, recentSystemSmsBodies: [...systemSms, ...relayEchoes].map((m) => m.body), relayNumber: relay, menuNames: menus.map((m) => m.name),
    },
    bundle: {
      timeZone: row.timezone,
      current: { id: row.id, occurredAt: row.occurred_at, channel, from: row.direction === 'outbound' ? 'owner' : 'customer', text },
      thread: entries, openCards,
      appointments: appointments.map((a) => ({ id: a.id, startAt: a.start_at, menuName: a.menu_name })),
      menuNames: menus.map((m) => m.name), closedDates: closed.map((c) => c.day), knownCustomer: customerId !== null,
    },
  };
}
