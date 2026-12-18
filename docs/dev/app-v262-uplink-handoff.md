# 앱 v2.6.2 연동: 거울 적재부터 단독 전환까지

[계약 질문 #297](https://github.com/beautifulvoice-dev/Beautiful_Voice/issues/297) · 2026-12-18 기준 현행화 · 서버·웹 담당자용

**Gate A의 성공 기준은 같은 연락이 한 번 저장되고, 진단 건수가 빠지지 않으며, 정본이 해당 매장 손님에게 문자를 한 통도 보내지 않는 것이다.** 앱은 기존 주서버를 유지한 채 정본에도 올린다. 아래는 코드 대조 결과와 요청 사항이며 배포 완료 보고가 아니다. ADR-0010의 업무 표 22개를 유지한다. 새 표·칸은 필요 없다.

## Gate A — 병합·개통 순서

| 순서 | 담당 변경(본문 줄 번호는 초기 대조 커밋 `e79973b`·`38ed013` 기준) | 완료 조건 |
|---|---|---|
| 1 | [#298](https://github.com/beautifulvoice-dev/Beautiful_Voice/pull/298) `main` 병합 완료(`9d2d7af`) · P0-3 | dev `068` 적용·배포 완료(`4dcdcff`, `12/17`). 남은 일: 웹 코드 발급 UI 별도 PR |
| 2 | [#308](https://github.com/beautifulvoice-dev/Beautiful_Voice/pull/308) `43bbd15` 반영 · P0-2 | 동의 분리·리뷰 4건·시험(`2bb302c`) 및 `main` 충돌 해소·CI 통과(`43bbd15`) 완료. 남은 일: 재승인·`main` 병합 |
| 3 | [#309](https://github.com/beautifulvoice-dev/Beautiful_Voice/pull/309) `c0a0cfe` 반영 · P0-1 | 진단 증분 합산·날짜 검증·OpenAPI·시험(`2903a72`) 및 `#308` 동기화·CI 통과(`c0a0cfe`) 완료. 남은 일: `main` 병합 |
| 4 | [#311](https://github.com/beautifulvoice-dev/Beautiful_Voice/pull/311) `69090b9` 반영 · P0-4 | 스택 동기화·CI 통과(`93848a1`/`69090b9`) 및 dev S3·중복 키 준비(`12/17`) 완료. 남은 일: `main` 병합 뒤 합성 녹음 왕복 확인 |
| 개통 전 | `main` · P0-5 | dev `BV_SMS_DISPATCH_ENABLED=false` 유지 확인 완료(`12/17`). 다매장 시험 시 거울 매장 `sms_paused_at` 규칙 유지 |

**병합 주의.** #298(`9d2d7af`) 병합 뒤 발생했던 `apps/server/src/app.module.ts`와 `apps/server/package.json` 충돌은 #308(`43bbd15`)에서 두 컨트롤러(`AppAuthController`, `AppUplinkController`)와 양쪽 DB 시험 목록을 모두 남기는 방향으로 해소되었고, #309(`c0a0cfe`)·#311(`69090b9`)까지 연쇄 동기화 및 CI 통과를 마쳤다. 아래 PR이 `main`에 병합될 때마다 다음 PR의 기준을 최신 `main`으로 맞추고 차이와 CI를 확인한다.

### P0-1 · #309 — 일별 진단은 덮어쓰지 말고 더한다

- [x] (`2903a72` 반영 — OpenAPI·`d.ts`에 이전 성공 전송 이후 증분, 같은 키 재생·새 키 합산 명시) `packages/contracts/app-uplink.openapi.yaml:129–150,347–366`의 `POST /api/app/diagnostics`와 `AppDiagnostics` 설명부터 수정한다. `day`는 매장 날짜, `counts`는 **성공 처리된 이전 전송 이후의 증분**이다. 15분 주기의 생존 신호 성공 후 전송을 시도하므로 실제 간격은 달라질 수 있다. 앱 `DIAGNOSTICS_CHUNK`와 서버 `MAX_DIAG_ROWS`는 모두 100이다.
- [x] (앱 `BVphase2app #99` 묶음 고정 키 전파 완료 · 서버 `2903a72` `idempotentWrite`·204·주석 정렬 완료) 앱은 보내기 전 묶음을 고정한다. 한 묶음의 각 조각은 서로 다른 `Idempotency-Key`를 쓰고 재시도 때는 해당 키와 본문을 그대로 쓴다. 모든 조각 성공 후 그 묶음만 비운다. 동일 수치라도 새 묶음이면 새 키다. 서버는 `apps/server/src/app-uplink/app-uplink.controller.ts:50–56`의 `idempotentWrite`와 본문 없는 204를 유지하고 주석만 바로잡는다. 같은 키를 다시 더하지 않는다.
- [x] (`2903a72` 반영 — `saveDiagnostics` 진단 증분 합산: `jsonb_to_recordset` + 같은 요청 안 중복 칸 합산) `apps/server/src/app-uplink/app-device.ts:45–69`의 `saveDiagnostics`를 수정한다. 지금은 같은 칸을 96회 같은 크기로 보내면 마지막 1회만 남는다(예시 손실 95/96). 48행 `Object.fromEntries`도 요청 안의 중복 칸을 덮어쓴다. 49–56행의 기기 행 잠금과 날짜 범위 검사는 유지한다.

변경 전(61행의 날짜별 값):

```sql
coalesce(d.capture_daily -> $3, '{}'::jsonb) || $4::jsonb
```

변경 후 예시(위 식만 교체). `$4`에는 `entries` 대신 `JSON.stringify(counts)`를 바인딩한다. 기존 칸과 요청의 각 행을 같은 키로 묶으면 요청에 없는 칸도 남는다.

```sql
(
  SELECT coalesce(jsonb_object_agg(k, totals), '{}'::jsonb)
  FROM (
    SELECT k, jsonb_build_object(
      'seen', sum(seen), 'dropped', sum(dropped), 'sent', sum(sent)
    ) AS totals
    FROM (
      SELECT key AS k, (value->>'seen')::bigint AS seen,
             (value->>'dropped')::bigint AS dropped, (value->>'sent')::bigint AS sent
      FROM jsonb_each(coalesce(d.capture_daily -> ($3::text), '{}'::jsonb))
      UNION ALL
      SELECT category || ':' || "reasonCode", seen, dropped, sent
      FROM jsonb_to_recordset($4::jsonb) AS x(
        category text, "reasonCode" text, seen bigint, dropped bigint, sent bigint
      )
    ) AS samples
    GROUP BY k
  ) AS per_key
)
```

바깥의 날짜별 병합·14일 정리, `shop_id`와 `session_id` 조건, 64 KiB 초과 422를 유지한다. 앱의 한 요청 값 상한을 누적값에 다시 적용하지 않는다.

- [x] (`2903a72` 반영 — 범위 검사 전 `isCalendarDay` 날짜 검증) 열린 날짜 리뷰(P2): `parseDiagnostics:116–121`에서 `Date.parse`의 자동 보정에 의존하지 않는다. 기존 문자열·`DAY` 모양 검사 후 아래처럼 실재 날짜를 판별해 `$3::date` 실행 전에 422 `VALIDATION_FAILED`를 돌려준다.

```ts
const ms = Date.parse(`${day}T00:00:00Z`);
const valid = Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === day;
```

- [x] (`2903a72` 반영) 단위 시험: `2026-02-31`, 평년 2월 29일은 거절, 윤년 2월 29일은 달력 검사 통과(보관 범위 검사는 별도). 같은 요청 안 같은 칸도 합산한다.
- [x] (`2903a72` 반영) `apps/server/test/app-uplink-device-api.test.cjs:85,125–142`의 요청 도우미에 키를 지정할 수 있게 한다. 기존 두 증분 `(5,1,4)`와 `(9,1,8)`의 기대값을 **`(14,2,12)`**로 바꾸고 다른 칸 `(2,2,0)`은 유지한다. 같은 키·본문 재전송은 그대로, 다른 키·같은 증분은 한 번 더, 같은 키·다른 본문은 422 `IDEMPOTENCY_KEY_REUSED`. 동시 두 키, 다른 기기·매장 격리, 100/101행 경계와 14일 정리도 확인한다.

### P0-2 · #308 — 앱 수집만 동의 검사에서 분리한다

**병합 충돌 해소 완료(`43bbd15`).** #298(`9d2d7af`)과의 `apps/server/src/app.module.ts`·`apps/server/package.json` 충돌은 두 컨트롤러와 DB 시험 목록을 모두 남기며 해소되었고 CI 통과를 마쳤다.

- [x] (`2bb302c` 반영 — `AppSessionGuard` 동의 검사 분리, D-131) `apps/server/src/common/owner-shop.guard.ts:17–21,99–118`에서 `AppSessionGuard`가 `super.canActivate()`를 호출하면 `OwnerSessionGuard`가 무조건 `requireOwnerConsent`를 실행한다. `apps/server/src/owner-session.ts:35–42`처럼 동의 설정이 활성화된 환경에서 미동의·버전 변경은 403 `OWNER_CONSENT_REQUIRED`가 된다. D-131에 따라 연결과 앱 수집을 먼저 허용하되, **웹·일반 CRM의 기존 권한은 그대로 둔다**.

변경 전: 공통 가드의 `await requireOwnerConsent(this.database, identity.userId);`가 앱 수집에도 실행된다. 변경 후 예시: `AppSessionGuard`에서만 아래와 같이 인증과 앱 표면 검사를 수행한다. 공통 가드에서 모든 Bearer의 동의를 건너뛰면 `ShopSessionGuard:132–139`에도 면제가 번지므로 피한다.

```ts
// AppSessionGuard.canActivate 내부: super.canActivate 호출을 대체
const request = context.switchToHttp().getRequest<ShopSessionRequest>();
const { surface, ...identity } = await requireOwnerRequest(this.database, request);
if (surface !== 'app') throw new ApiError(403, 'APP_SESSION_REQUIRED', '앱에서만 쓸 수 있어요.');
request.ownerSession = identity;
request.ownerSurface = surface;
return true;
```

- [x] (`2bb302c` 반영 — 동의 설정 활성 상태에서 미동의 앱 업로드 성공, 일반 CRM 403 `OWNER_CONSENT_REQUIRED`, 만료 토큰·DB 세션 폐기 401, 웹 쿠키 403 시험 완료) `apps/server/test/app-uplink-api.test.cjs:19,89–92`는 현재 동의 설정을 비운다. 유효한 동의 설정으로 미동의·버전 변경 후 앱 수집 성공, 웹 쿠키의 앱 경로 403, 토큰 누락·만료·폐기 401, 일반 CRM의 기존 동의 차단과 매장 격리를 검증한다. #309·#311도 동일 가드를 쓴다.

열린 리뷰 4건: `apps/server/src/app-uplink/app-uplink.ts`와 `packages/contracts/app-uplink.openapi.yaml:24,59,133–168,174–195`(`AppContactsRequest`, `AppTextContact`, `AppCall` 등)를 함께 맞춘다.

- [x] (`2bb302c` 반영) 부재중·거절(`missed`·`rejected`) 통화는 길이 `0`으로 저장(`outcome` 칸 없음)
- [x] (`2bb302c` 반영) 익명 글(전화번호·이름이 모두 없음)은 HMAC 생성 건너뜀
- [x] (`2bb302c` 반영) `±180초` 실제 시각 범위 검사
- [x] (`2bb302c` 반영) 조회·삽입을 `lockShopWrites` 매장 쓰기 잠금으로 직렬화

| 위치 | 변경 전 → 변경 후 | 합성 시험 |
|---|---|---|
| `parseCall:63–78` P1 | `durationMs` 그대로 → 검증 후 `missed`·`rejected`면 0으로 정규화 | 양수 입력도 저장값 0, `answered`는 길이 보존 |
| `dedupeHmacs:105–110`, `save:118` P2 | 둘 다 없을 때도 `label:` 생성 → 번호·이름이 모두 null이면 HMAC만 건너뜀 | 발신자 없는 서로 다른 두 ID 모두 저장, 같은 ID 재전송은 중복 |
| `save:120`, `findByHmac:145–149` P1 | 인접 칸만 검사 → `LIMIT 1` 전에 실제 시각도 검사 | 경계 양쪽 180초는 중복, 180초 초과는 별건, 말소 결과 유지 |
| `saveContacts:82–87`, `save:113–135` P1 | 조회 후 삽입 경쟁 → `idempotentWrite` 안에서 반복문 전 `await lockShopWrites(client, shopId)` 한 번(`common/shop-lock.ts:9`) | 두 연결·서로 다른 키/경로·인접 칸에서 동시 요청해 `accepted` 1건, `duplicate` 1건 |

```sql
-- findByHmac: $3 = row.occurredAt. 최초 조회와 충돌 후 재조회 모두 같은 조건.
WHERE shop_id = $1 AND dedupe_hmac = ANY($2::bytea[])
  AND occurred_at BETWEEN $3::timestamptz - interval '180 seconds'
                      AND $3::timestamptz + interval '180 seconds'
ORDER BY received_at LIMIT 1
```

### P0-3 · #298 — 발급부터 앱 세션까지 연결한다

- [x] 승인된 #298을 CI 확인 후 `main`에 병합 완료(`9d2d7af`).
- [x] (`12/17` dev 적용 및 `4dcdcff` 배포 완료 — 미로그인 요청 403 응답 확인) PR 본문의 옛 번호가 아니라 `apps/server/db/migrations/068-app-pairing-redeem-bv-app.sql:5`를 dev에 반영한다. `GRANT EXECUTE ON FUNCTION crm.redeem_app_pairing_code(bytea) TO bv_app;`만 필요하다. 해시 읽기 권한을 늘리지 않는다.
- [x] (#298 `9d2d7af` 계약·컨트롤러 및 앱 복수형 폴백 정합 확인 완료) `packages/contracts/auth.openapi.yaml:110,144`와 `apps/server/src/app-auth/app-auth.controller.ts:22–50,52–99`가 기준이다. 웹 쿠키 + same-origin `POST /api/auth/app-pairing-codes` → 201 `data.appPairingCode.{code,expiresAt}`. 로그인 전 앱 `POST /api/auth/app-sessions` → 201 `data.appSession.{token,deviceId,expiresAt}`. #297 초안의 단수 주소를 새로 만들 필요 없다. 앱은 기존 교환 주소가 404일 때 이 복수형 주소를 호출한다.
- [ ] 별도 웹 PR: `apps/web/src/pages/settings/SettingsPage.tsx:24,73,77,113`의 공통 설정 항목에 **[앱 연결 코드 만들기]**를 넣는다. 8자리 문자열(앞자리 0 유지), 만료 시각(10분), 재발급 시 이전 코드 무효를 표시한다. **설정만으로는 미동의 사용자가 발급할 수 없다.** `apps/web/src/routes.tsx:29–31,54–57`와 `apps/web/src/features/auth/RequireSession.tsx:40–42`에서 동의 화면이 설정을 가린다. 로그인된 동의 화면에도 같은 발급 기능만 제공하고 CRM은 열지 않는다.
- [x] (서버 `app-auth.test.cjs`·`app-session-pairing-db.test.cjs` 완료; 웹 UI 추가 후 화면 출처·재발급 표시만 확인) `apps/server/test/app-auth.test.cjs`, `app-session-pairing-db.test.cjs`와 웹에서 출처 위반·Bearer 발급 403, 만료·재사용 401, 실패 5회 후 잠금 429, 같은 기기 재연결 시 그 기기의 옛 세션만 폐기되는지 확인한다. 코드·토큰은 로그나 영속 캐시에 남기지 않으며 응답 유실 시 재발급한다.

### P0-4 · #311 — 녹음 경로를 dev에서 개통한다

- [x] (`93848a1`/`69090b9` 스택 동기화 및 앱 v2.6.2 계약 정합 확인 완료) `apps/server/src/app-uplink/app-recording.ts:10–40,44–65`, `app-uplink.controller.ts:65–72`, `packages/contracts/app-uplink.openapi.yaml:94–137,431–452`의 `AppRecordingMeta`·`AppRecordingResponse`와 앱 형식은 일치한다. `POST /api/app/calls/recordings`는 `multipart/form-data`로 `meta` JSON(`clientContactId`, `fileSha256`, `mimeType`, `durationMs`)과 `audio` 파일 하나를 받는다. MIME `^audio/[a-z0-9.+-]{1,40}$`, 실제 파일의 SHA-256 소문자 64자리, 1바이트~50 MiB. 먼저 올린 통화와 같은 ID를 쓴다.
- [x] (`12/17` dev 준비 완료 — 비공개·암호화(SSE)·HTTPS 전용 버킷, EC2 역할 `recordings/*` `s3:PutObject`, `BV_RECORDING_BUCKET`·`BV_CONTACT_DEDUPE_KEY` 비공개 설정 완료) `apps/server/src/app-uplink/recording-store.ts:21–30,42–47`에 맞춰 승인 후 `BV_RECORDING_BUCKET` 비공개·암호화 버킷과 EC2 역할의 해당 녹음 경로 `s3:PutObject` 권한을 준비한다. #308 `app-uplink.ts:95–102`의 `BV_CONTACT_DEDUPE_KEY`도 dev 비밀 설정에 넣는다. 없으면 다른 경로 간 HMAC 중복 제거가 꺼진다. 값은 공개하지 않는다.
- [ ] (CI `app-uplink-recording-api.test.cjs` 통과 — `main` 병합·배포 뒤 dev 합성 녹음 왕복 확인 남음) `apps/server/test/app-uplink-recording-api.test.cjs`와 합성 파일로 통화 없음·타 매장 404, 해시 불일치 422, 저장소 미설정·실패 503 후 재시도, 최초 연결 201, 재전송·말소 200을 확인한다. 현재 말소는 DB 키만 비운다. 실제 객체의 삭제 완료로 간주하지 않는다.

### P0-5 · 개통 전 — 손님 문자 발송 주체는 하나만 둔다

- [x] (`12/17` dev 재배포 시 `BV_SMS_DISPATCH_ENABLED=false` 유지 확인 완료) 기본은 정본 dev의 `BV_SMS_DISPATCH_ENABLED`를 미설정 또는 `false`로 유지하고 재기동한다. `apps/server/src/sms/sms-dispatch-scheduler.ts:21–36`은 시작 시 문자열 `true`일 때만 동작하며 현재 시험 매장·수신자도 제한한다.
- [ ] (다른 매장 발송 시험이 필요할 때만 수행) 다른 매장 발송 시험이 필요하면 담당 운영자가 **거울 매장만** 기존 `crm.shop.sms_paused_at`으로 차단한다. `apps/server/src/sms/sms-dispatch.ts:110–136`의 `claimDueSms`는 `sms_paused_at IS NULL`만 잡는다. 이미 잡은 발송이 없는지 먼저 확인한다.

```sql
-- 승인된 대상 한 곳만. 기존 정지 시각을 덮어쓰지 않는다.
UPDATE crm.shop SET sms_paused_at = now()
 WHERE id = $1 AND sms_paused_at IS NULL RETURNING id;
```

- [ ] 응답 행이 없으면 대상·기존 정지를 확인한다. 가짜 발송기로 거울 매장 공급사 호출 **0회**, 분리된 시험 매장은 정상임을 검증한다. 동시 운영이 끝나도 기존 장애 정지를 일괄 해제하거나 대기 문자를 그대로 발송하지 않는다.

## #297 8절과 PR의 ASSUMPTION 답변

| 질문 | 답변 |
|---|---|
| 8-1 개발 서버 | HTTPS 주소는 DEV 담당자가 비공개 채널로 앱 담당자에게 전달한다. 공개 글에 주소·키를 쓰지 않는다. |
| 8-2 개통 시점 | 위 스택·068·발급 화면·dev 설정·발송 차단 검증 완료 후 DEV가 #297에 준비 완료를 알린다. 그때 앱 실기기로 확인한다. 특정 배포일은 아직 미정이다. |
| 8-3 동시 적재 | 기존 주서버만 발송한다. 정본은 P0-5로 차단한다. |
| 8-4 화면 위치 | 웹 설정의 [앱 연결 코드 만들기]. 미동의 원장에게는 발급만 별도로 허용한다. |
| #298 | 같은 기기 세션 폐기 사유 `logout`, 단일 서버의 접속 주소별 실패 횟수 제한, 068 실행 권한으로 교환한다. 발급·교환은 민감 응답 멱등 재생의 예외다. |
| #308 | `outcome` 칸을 추가하지 않는다. 부재중·거절은 `duration_ms = 0`, `file_key IS NULL`로 남긴다. 녹음을 붙이지 않는다. 수신 시각 허용 범위와 잘린 글이 별건인 현 기준을 유지한다. |
| #309 | `heartbeat.advice`는 조건 충족 시 `update_available`만, 아니면 빈 배열이다. 별도 이력 없이 기기별 최신 상태만 둔다. `pendingCardCount`는 노출 가능하고 만료되지 않은 대기 카드 수다. |
| #311 | 저장소가 없으면 503으로 재시도한다. 저장소 설정·권한은 개통 전 필수이고 실제 객체 파기 후속 작업과 구분한다. |

## Gate B — 정본 단독 주서버로 바꾸기 전 확인할 네 묶음

**거울 적재의 선행 조건이 아니다.** 앱 어댑터가 정본의 개별 계약을 사용한다. `/api/bootstrap`이나 별도 통합 `resolve` 신설은 요청하지 않는다.

| 묶음 | 확인할 동작 |
|---|---|
| 예약·문의 카드 | `POST /api/actions/{id}/dismiss`·`undismiss`를 예약·문의에도 지원한다 — [#331](https://github.com/beautifulvoice-dev/Beautiful_Voice/pull/331)에서 확장(승인됨). |
| 실시간 변경 | `GET /api/events` SSE를 앱 세션으로 구독하고 재연결 시 최신 상태로 돌아오는지 확인한다. |
| 오버레이 | `POST /api/app/overlay/preview`·`POST /api/app/overlay/results`를 지원한다. 미리 보기만으로 업무 상태를 바꾸지 않는다. |
| 앱 세션 | `surface = 'app'`으로 동의·자동 반영 내역/되돌리기([#335](https://github.com/beautifulvoice-dev/Beautiful_Voice/pull/335))·브리핑을 호출한다. `GET /api/auth/session`, `POST /api/auth/consent`는 이미 Bearer를 받는다(`apps/server/src/owner-auth.controller.ts:89–110`). `POST /api/undo/{id}`도 기존 계약을 우선 검증한다. 누락분만 보완한다. |

각 기능 PR에서 계약 → 실패 시험 → 구현 순으로 확인한다. `pnpm lint`, `pnpm typecheck`, `pnpm build`, `pnpm test`, 합성 데이터 전용 DB에서 `pnpm --filter @bv/server db:migrate`와 `pnpm --filter @bv/server db:test`를 실행하고 CI `verify` 결과를 남긴다.
