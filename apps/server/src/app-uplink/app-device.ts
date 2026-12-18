import type { AppDiagnostics, AppHeartbeat, AppHeartbeatResponse, AppPolicy } from '@bv/contracts';
import type { PoolClient } from 'pg';
import { ApiError } from '../common/api-error';

// 앱 기기 생존 신호·수집 진단·정책(#297 가7·가8·가9, app-uplink.openapi.yaml). 기기 줄은 app_device(057) — 이 앱 세션의 기기 하나.
// 진단 칸은 운영자가 모든 매장 것을 읽으므로 숫자·참거짓·시각·영문 코드만 받는다(057 crm.is_app_diagnostics와 같은 규칙).

const CODE = /^[A-Za-z0-9_.:+-]{0,64}$/;
const VERSION = /^[0-9]+\.[0-9]+\.[0-9]+$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const CATEGORY = /^[A-Za-z0-9_.-]{1,40}$/;
const REASON = /^[A-Za-z0-9_.-]{1,38}$/;
const MAX_COUNT = 1_000_000;
/** capture_daily는 매장 날짜로 14일만 남긴다(057). */
const KEEP_DAYS = 14;
const MAX_DIAG_ROWS = 100;

type FieldError = { field: string; code: string };

/** 생존 신호: 기기 줄의 칸을 지금 값으로 바꾸고, 대기 카드 수와 앱에 내릴 지시를 돌려준다. */
export async function saveHeartbeat(
  client: PoolClient, shopId: string, sessionId: string | null, body: unknown, policy: AppPolicy,
): Promise<AppHeartbeatResponse> {
  const beat = parseHeartbeat(body);
  const { rowCount } = await client.query(`
    UPDATE crm.app_device
       SET heartbeat_at = clock_timestamp(), heartbeat = $3, rcs_store_state = $4, rcs_fallback_state = $5,
           edition = $6, app_version = $7, version_code = $8, os_release = $9
     WHERE shop_id = $1 AND session_id = $2`,
  [shopId, sessionId, {
    permissions: beat.permissions, capture: beat.capture, smsInbox: beat.smsInbox,
    rcs: { readEnabled: beat.rcs.readEnabled, lastReadAt: beat.rcs.lastReadAt, inbound24h: beat.rcs.inbound24h,
      outbound24h: beat.rcs.outbound24h, lastErrorCode: beat.rcs.lastErrorCode },
  }, beat.rcs.storeState, beat.rcs.fallbackState, beat.edition, beat.appVersion, beat.versionCode, beat.osRelease]);
  if (rowCount !== 1) throw deviceNotFound();
  const { rows: [count] } = await client.query<{ n: number }>(`
    SELECT count(*)::int AS n FROM crm.action_cards
     WHERE shop_id = $1 AND status = 'pending' AND available_at <= clock_timestamp()
       AND (expires_at IS NULL OR expires_at > clock_timestamp())`, [shopId]);
  // 지시는 정책에서 바로 나오는 update_available만 낸다(#297 답변). 이력은 두지 않고 기기별 최신 상태만 칸에 둔다.
  const advice: AppHeartbeatResponse['advice'] = policy.latest && beat.versionCode < policy.latest.versionCode ? ['update_available'] : [];
  return { pendingCardCount: count.n, advice };
}

/**
 * 수집 진단: 앱은 앞서 성공한 전송 이후의 증분을 보낸다(#309 PM 보완). 그날(매장 날짜) "분류:사유"마다 세 건수를 더한다.
 * 같은 요청 안의 같은 칸도 더한다. 같은 멱등 키의 재전송은 idempotentWrite가 처음 결과를 돌려줘 다시 더하지 않는다.
 * 매장 날짜로 14일 지난 날은 지운다.
 */
export async function saveDiagnostics(client: PoolClient, shopId: string, sessionId: string | null, body: unknown): Promise<void> {
  const { day, counts } = parseDiagnostics(body);
  const { rows: [device] } = await client.query<{ fresh: boolean }>(`
    SELECT $3::date BETWEEN today - $4::int + 1 AND today + 1 AS fresh
      FROM crm.app_device d JOIN crm.shop s ON s.id = d.shop_id,
           LATERAL (SELECT (clock_timestamp() AT TIME ZONE coalesce(s.timezone, 'Asia/Seoul'))::date AS today) t
     WHERE d.shop_id = $1 AND d.session_id = $2
     FOR UPDATE OF d`, [shopId, sessionId, day, KEEP_DAYS]);
  if (!device) throw deviceNotFound();
  if (!device.fresh) throw invalid([{ field: 'day', code: 'OUT_OF_RANGE' }]);
  await client.query(`
    UPDATE crm.app_device d
       SET capture_daily = (
         SELECT coalesce(jsonb_object_agg(key, value), '{}'::jsonb)
           FROM jsonb_each(d.capture_daily || jsonb_build_object($3::text, (
             SELECT coalesce(jsonb_object_agg(k, jsonb_build_object('seen', seen, 'dropped', dropped, 'sent', sent)), '{}'::jsonb)
               FROM (SELECT k, sum(seen) AS seen, sum(dropped) AS dropped, sum(sent) AS sent
                       FROM (SELECT key AS k, (value->>'seen')::bigint AS seen, (value->>'dropped')::bigint AS dropped,
                                    (value->>'sent')::bigint AS sent
                               FROM jsonb_each(coalesce(d.capture_daily -> ($3::text), '{}'::jsonb))
                             UNION ALL
                             SELECT category || ':' || "reasonCode", seen, dropped, sent
                               FROM jsonb_to_recordset($4::jsonb)
                                 AS x(category text, "reasonCode" text, seen bigint, dropped bigint, sent bigint)) samples
                      GROUP BY k) per_key)))
          WHERE key::date > (clock_timestamp() AT TIME ZONE coalesce(s.timezone, 'Asia/Seoul'))::date - $5::int)
      FROM crm.shop s
     WHERE s.id = d.shop_id AND d.shop_id = $1 AND d.session_id = $2`, [shopId, sessionId, day, JSON.stringify(counts), KEEP_DAYS])
    .catch((error: { code?: string; constraint?: string }) => {
      // 14일 치가 64KB(057 칸 한도)를 넘으면 그 요청만 거절한다 — 앱이 분류·사유를 너무 많이 만든 것이다.
      if (error.code !== '23514' || error.constraint !== 'app_device_capture_daily_check') throw error;
      throw invalid([{ field: 'counts', code: 'TOO_MANY' }]);
    });
}

/**
 * 정책은 DB 칸 없이 서버 설정으로 정한다(#297 가9). 스위치 둘은 매장별·기본 꺼짐 — 켤 매장 id를 쉼표로 적는다.
 * 내려받을 판(latest)은 판·번호·sha256·주소가 모두 있을 때만 준다.
 */
export function appPolicy(shopId: string, env: NodeJS.ProcessEnv = process.env): AppPolicy {
  const listed = (name: string) => (env[name] ?? '').split(',').map((s) => s.trim().toLowerCase()).includes(shopId.toLowerCase());
  const min = env.BV_APP_MIN_SUPPORTED_VERSION;
  const code = Number(env.BV_APP_LATEST_VERSION_CODE);
  const latest = env.BV_APP_LATEST_VERSION && VERSION.test(env.BV_APP_LATEST_VERSION) && Number.isInteger(code) && code > 0
    && /^[0-9a-f]{64}$/.test(env.BV_APP_LATEST_SHA256 ?? '') && /^https:\/\//.test(env.BV_APP_LATEST_URL ?? '')
    ? { version: env.BV_APP_LATEST_VERSION, versionCode: code, sha256: env.BV_APP_LATEST_SHA256!, downloadUrl: env.BV_APP_LATEST_URL! }
    : null;
  return {
    minSupportedVersion: min && VERSION.test(min) ? min : '0.0.0',
    latest,
    rcsStoreReadEnabled: listed('BV_APP_RCS_READ_SHOPS'),
    overlayShadowEnabled: listed('BV_APP_OVERLAY_SHADOW_SHOPS'),
  };
}

function parseHeartbeat(body: unknown): AppHeartbeat {
  const errors: FieldError[] = [];
  const b = isObject(body) ? body : {};
  if (!isObject(body)) errors.push({ field: 'body', code: 'INVALID' });
  if (typeof b.appVersion !== 'string' || !VERSION.test(b.appVersion)) errors.push({ field: 'appVersion', code: 'INVALID' });
  if (!positiveInt(b.versionCode)) errors.push({ field: 'versionCode', code: 'INVALID' });
  if (!['full', 'play', 'mini'].includes(b.edition as string)) errors.push({ field: 'edition', code: 'INVALID' });
  if (b.osRelease !== null && !(typeof b.osRelease === 'string' && b.osRelease.length >= 1 && b.osRelease.length <= 40)) {
    errors.push({ field: 'osRelease', code: 'INVALID' });
  }
  group(b, 'permissions', { notificationListener: 'bool', smsRead: 'bool', contacts: 'bool', phoneState: 'bool',
    callScreeningRole: 'bool', batteryOptimizationExempt: 'bool', overlay: 'bool' }, errors);
  group(b, 'capture', { notificationEnabled: 'bool', kakaoEnabled: 'bool', recordingUploadEnabled: 'bool', lastNotificationAt: 'time',
    lastCallSyncAt: 'time', outboxBacklog: 'count' }, errors);
  group(b, 'smsInbox', { lastSweepAt: 'time', inbound24h: 'count', outbound24h: 'count', lastErrorCode: 'code' }, errors);
  group(b, 'rcs', { storeState: ['unknown', 'readable', 'locked', 'absent'], fallbackState: ['none', 'guide_shown', 'sms_pending',
    'sms_confirmed', 'unverified'], readEnabled: 'bool', lastReadAt: 'time', inbound24h: 'count', outbound24h: 'count', lastErrorCode: 'code' }, errors);
  if (isObject(body) && !onlyKeys(body, ['appVersion', 'versionCode', 'edition', 'osRelease', 'permissions', 'capture', 'smsInbox', 'rcs'])) {
    errors.push({ field: 'body', code: 'UNKNOWN_FIELD' });
  }
  if (errors.length > 0) throw invalid(errors);
  return body as unknown as AppHeartbeat;
}

function parseDiagnostics(body: unknown): AppDiagnostics {
  const errors: FieldError[] = [];
  if (!isObject(body) || !onlyKeys(body, ['day', 'counts'])) throw invalid([{ field: 'body', code: 'INVALID' }]);
  if (typeof body.day !== 'string' || !isCalendarDay(body.day)) {
    errors.push({ field: 'day', code: 'INVALID' });
  }
  const counts = body.counts;
  if (!Array.isArray(counts) || counts.length === 0 || counts.length > MAX_DIAG_ROWS) {
    errors.push({ field: 'counts', code: 'INVALID' });
  } else {
    counts.forEach((c, i) => {
      const ok = isObject(c) && onlyKeys(c, ['category', 'reasonCode', 'seen', 'dropped', 'sent'])
        && typeof c.category === 'string' && CATEGORY.test(c.category) && typeof c.reasonCode === 'string' && REASON.test(c.reasonCode)
        && count(c.seen) && count(c.dropped) && count(c.sent);
      if (!ok) errors.push({ field: `counts[${i}]`, code: 'INVALID' });
    });
  }
  if (errors.length > 0) throw invalid(errors);
  return body as unknown as AppDiagnostics;
}

/** YYYY-MM-DD이고 달력에 있는 날(2026-02-31·평년 2월 29일은 아님). Date.parse의 자동 보정에 기대지 않는다. */
export function isCalendarDay(day: string): boolean {
  if (!DAY.test(day)) return false;
  const ms = Date.parse(`${day}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === day;
}

type Rule = 'bool' | 'count' | 'time' | 'code' | string[];
function group(body: Record<string, unknown>, name: string, rules: Record<string, Rule>, errors: FieldError[]): void {
  const value = body[name];
  if (!isObject(value) || !onlyKeys(value, Object.keys(rules))) {
    errors.push({ field: name, code: 'INVALID' });
    return;
  }
  for (const [key, rule] of Object.entries(rules)) {
    const v = value[key];
    const ok = rule === 'bool' ? typeof v === 'boolean'
      : rule === 'count' ? count(v)
        : rule === 'time' ? v === null || (typeof v === 'string' && !Number.isNaN(Date.parse(v)) && CODE.test(v))
          : rule === 'code' ? v === null || (typeof v === 'string' && CODE.test(v) && !/[0-9]{9,}/.test(v))
            : rule.includes(v as string);
    if (!ok) errors.push({ field: `${name}.${key}`, code: 'INVALID' });
  }
}

function count(v: unknown): boolean {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= MAX_COUNT;
}

function positiveInt(v: unknown): boolean {
  return typeof v === 'number' && Number.isInteger(v) && v > 0 && v <= 2_147_483_647;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function onlyKeys(value: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key)) && keys.every((key) => key in value);
}

function invalid(fields: FieldError[]): ApiError<'VALIDATION_FAILED'> {
  return new ApiError(422, 'VALIDATION_FAILED', '올린 내용의 모양을 확인해 주세요.', { fields });
}

/** 이 앱 세션의 기기 줄이 없다(연결 코드 없이 받은 옛 토큰 등). 앱은 다시 연결한다. */
function deviceNotFound(): ApiError<'APP_DEVICE_NOT_FOUND'> {
  return new ApiError(404, 'APP_DEVICE_NOT_FOUND', '앱을 다시 연결해 주세요.');
}
