// 지갑 거래 규칙(설계 13 §2-2·§3·§6) — DB 없이 도는 순수 함수. 서버의 공통 지갑 서비스가 웹·CSV·S6 모든 경로에서 쓴다.
// 부호는 서버가 거래 종류로 정한다. 웹은 양수 value만 보내고, signedDelta·예약·회차·CSV 전용 종류를 지정할 수 없다.
// DB CHECK(017 wallet_entry_label_sign)와 같은 규칙이다 — 여기서 먼저 걸러 422로 돌려주고, DB가 마지막에 한 번 더 막는다.

export type UnitType = "amount" | "sessions";

export type EntryLabel = "payment" | "deduct" | "opening_balance" | "refund" | "deduct_cancel" | "payment_cancel";

/** 12/01 웹 일반 쓰기에서 받는 종류. 나머지는 DB 표현 범위만(설계 13 §2-2 표). */
export type ManualLabel = "payment" | "deduct";

/** DB 칸이 integer라 넘으면 저장 오류(500)가 난다. 업무 상한이 아니라 기술 상한이다. */
export const MAX_VALUE = 2_147_483_647;

const POSITIVE: ReadonlySet<EntryLabel> = new Set(["payment", "refund", "deduct_cancel"]);
const NEGATIVE: ReadonlySet<EntryLabel> = new Set(["deduct", "payment_cancel"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type WalletErrorCode =
  | "INVALID_SHAPE" | "UNKNOWN_FIELD" | "REQUIRED" | "INVALID_TYPE" | "INVALID_ID" | "INVALID_VALUE" | "MUST_BE_EMPTY" | "NOT_FOUND"
  | "NOT_ALLOWED";

export interface FieldError {
  field: string;
  code: WalletErrorCode;
}

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; errors: FieldError[] };

export function isValue(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_VALUE;
}

/**
 * 거래 종류와 양수 크기로 부호 있는 변화량을 정한다. opening_balance는 받은 부호를 그대로 쓴다(0 제외).
 * 규칙에 맞지 않으면 null — 0·소수·범위 밖, 또는 opening_balance가 아닌데 음수를 넘긴 경우.
 */
export function signedDeltaFor(label: EntryLabel, value: number): number | null {
  if (label === "opening_balance") {
    return Number.isInteger(value) && value !== 0 && Math.abs(value) <= MAX_VALUE ? value : null;
  }
  if (!isValue(value)) return null;
  if (POSITIVE.has(label)) return value;
  if (NEGATIVE.has(label)) return -value;
  return null;
}

/** 웹 결제·차감 기록 요청(설계 13 §4 POST /api/wallet-entries 본문). */
export interface ManualEntryInput {
  customerId: string;
  unitType: UnitType;
  passId: string | null;
  label: ManualLabel;
  value: number;
  memo: string | null;
}

const MANUAL_FIELDS = new Set(["customerId", "unitType", "passId", "label", "value", "memo"]);

export function validateManualEntry(input: unknown): ValidationResult<ManualEntryInput> {
  if (!isObject(input)) return { ok: false, errors: [{ field: "", code: "INVALID_SHAPE" }] };
  const errors = unknownFields(input, MANUAL_FIELDS);
  const customerId = readId(input, "customerId", errors);
  const unitType = input.unitType;
  if (unitType === undefined) errors.push({ field: "unitType", code: "REQUIRED" });
  else if (unitType !== "amount" && unitType !== "sessions") errors.push({ field: "unitType", code: "INVALID_VALUE" });
  let passId: string | null = null;
  if (unitType === "sessions") passId = readId(input, "passId", errors);
  else if (unitType === "amount" && input.passId !== undefined && input.passId !== null) {
    errors.push({ field: "passId", code: "MUST_BE_EMPTY" });
  }
  const label = input.label;
  if (label === undefined) errors.push({ field: "label", code: "REQUIRED" });
  else if (label !== "payment" && label !== "deduct") errors.push({ field: "label", code: "INVALID_VALUE" });
  if (input.value === undefined) errors.push({ field: "value", code: "REQUIRED" });
  else if (!isValue(input.value)) errors.push({ field: "value", code: "INVALID_VALUE" });
  const memo = readMemo(input, errors);
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: { customerId: customerId!, unitType: unitType as UnitType, passId, label: label as ManualLabel, value: input.value as number, memo },
  };
}

/** 웹 횟수권 구매·발급 요청(설계 13 §4 POST /api/passes 본문). 웹에서는 메뉴 연결이 필수다. */
export interface PassIssueInput {
  customerId: string;
  name: string;
  menuId: string;
  sessions: number;
  isPrimary: boolean;
}

const PASS_FIELDS = new Set(["customerId", "name", "menuId", "sessions", "isPrimary"]);

export function validatePassIssue(input: unknown): ValidationResult<PassIssueInput> {
  if (!isObject(input)) return { ok: false, errors: [{ field: "", code: "INVALID_SHAPE" }] };
  const errors = unknownFields(input, PASS_FIELDS);
  const customerId = readId(input, "customerId", errors);
  const menuId = readId(input, "menuId", errors);
  const name = typeof input.name === "string" ? normalizePassName(input.name) : null;
  if (input.name !== undefined && typeof input.name !== "string") errors.push({ field: "name", code: "INVALID_TYPE" });
  else if (name === null) errors.push({ field: "name", code: "REQUIRED" });
  if (input.sessions === undefined) errors.push({ field: "sessions", code: "REQUIRED" });
  else if (!isValue(input.sessions)) errors.push({ field: "sessions", code: "INVALID_VALUE" });
  if (input.isPrimary !== undefined && typeof input.isPrimary !== "boolean") errors.push({ field: "isPrimary", code: "INVALID_TYPE" });
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: { customerId: customerId!, name: name!, menuId: menuId!, sessions: input.sessions as number, isPrimary: input.isPrimary === true },
  };
}

/** 완료 카드 차감을 되돌릴 수 있는 시간(정본 D-29·D-71). */
export const DEDUCT_CANCEL_WINDOW_MS = 24 * 60 * 60 * 1000;

/** 차감취소 마감 시각(화면 표시용). 이 시각 "전"까지만 취소된다 — 최종 판정은 서버가 DB 시각으로 한다(정확히 24시간째는 안 됨). */
export function deductCancelDeadline(createdAt: Date): Date {
  return new Date(createdAt.getTime() + DEDUCT_CANCEL_WINDOW_MS);
}

/** 차감취소 요청 본문(POST /api/wallet-entries/{entryId}/cancellations): 원래 차감 거래의 version만. */
export function validateDeductCancel(input: unknown): ValidationResult<{ version: number }> {
  if (!isObject(input)) return { ok: false, errors: [{ field: "", code: "INVALID_SHAPE" }] };
  const errors = unknownFields(input, new Set(["version"]));
  if (input.version === undefined) errors.push({ field: "version", code: "REQUIRED" });
  else if (!isValue(input.version)) errors.push({ field: "version", code: "INVALID_VALUE" });
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { version: input.version as number } };
}

/** 고치기에서 고를 수 있는 종류(D-138). 장부에서 옮김·차감취소로는 바꿀 수 없다. */
export type EditLabel = "payment" | "refund" | "deduct" | "payment_cancel";
const EDIT_LABELS: ReadonlySet<unknown> = new Set(["payment", "refund", "deduct", "payment_cancel"]);

/** 거래 고치기·지움 요청(PATCH …/wallet/entries/{entryId} 본문). 고치기는 보낸 칸만 담는다(memo null = 메모 지우기). */
export type EntryPatch =
  | { version: number; voided: true }
  | { version: number; voided: false; value?: number; label?: EditLabel; memo?: string | null };

export function validateEntryPatch(input: unknown): ValidationResult<EntryPatch> {
  if (!isObject(input)) return { ok: false, errors: [{ field: "", code: "INVALID_SHAPE" }] };
  const errors = unknownFields(input, new Set(["version", "voided", "value", "label", "memo"]));
  if (input.version === undefined) errors.push({ field: "version", code: "REQUIRED" });
  else if (!isValue(input.version)) errors.push({ field: "version", code: "INVALID_VALUE" });
  const version = input.version as number;
  if (input.voided !== undefined) {
    if (input.voided !== true) errors.push({ field: "voided", code: "INVALID_VALUE" });
    // 지움은 고치기와 함께 못 보낸다 — 무엇을 남길지 모호해진다.
    for (const field of ["value", "label", "memo"]) if (field in input) errors.push({ field, code: "MUST_BE_EMPTY" });
    return errors.length > 0 ? { ok: false, errors } : { ok: true, value: { version, voided: true } };
  }
  const edit: EntryPatch = { version, voided: false };
  if (input.value !== undefined) {
    if (isValue(input.value)) edit.value = input.value;
    else errors.push({ field: "value", code: "INVALID_VALUE" });
  }
  if (input.label !== undefined) {
    if (EDIT_LABELS.has(input.label)) edit.label = input.label as EditLabel;
    else errors.push({ field: "label", code: "INVALID_VALUE" });
  }
  if ("memo" in input) edit.memo = readMemo(input, errors);
  return errors.length > 0 ? { ok: false, errors } : { ok: true, value: edit };
}

/** 고치기 전 거래에서 규칙이 보는 칸. */
export interface EditableEntry {
  label: EntryLabel;
  signedDelta: number;
  memo: string | null;
  appointmentId: string | null;
}

/**
 * 지금 거래에 고치기를 적용한 값(M6-R16). 종류는 같은 부호끼리만 바꾼다(payment↔refund, deduct↔payment_cancel) —
 * 예약에 딸린 거래·장부에서 옮김·차감취소는 종류를 못 바꾼다. 크기는 양수로 받고 부호는 종류가 정한다(장부에서 옮김은 지금 부호 유지).
 * changed가 false면 바뀐 값이 없다(저장하지 않는다).
 */
export function applyEntryEdit(
  entry: EditableEntry, edit: { value?: number; label?: EditLabel; memo?: string | null },
): ValidationResult<{ label: EntryLabel; signedDelta: number; memo: string | null; changed: boolean }> {
  const label = edit.label ?? entry.label;
  if (label !== entry.label && (entry.appointmentId !== null || entry.label === "opening_balance" || entry.label === "deduct_cancel"
    || POSITIVE.has(label) !== POSITIVE.has(entry.label))) {
    return { ok: false, errors: [{ field: "label", code: "NOT_ALLOWED" }] };
  }
  const size = edit.value ?? Math.abs(entry.signedDelta);
  const signedDelta = signedDeltaFor(label, label === "opening_balance" ? Math.sign(entry.signedDelta) * size : size);
  if (signedDelta === null) return { ok: false, errors: [{ field: "value", code: "INVALID_VALUE" }] };
  const memo = edit.memo === undefined ? entry.memo : edit.memo;
  return { ok: true, value: { label, signedDelta, memo, changed: label !== entry.label || signedDelta !== entry.signedDelta || memo !== entry.memo } };
}

/**
 * 횟수권 바꾸기 요청(PATCH …/wallet/passes/{passId} 본문). 한 번에 하나만:
 * 대표로 고르기 {version, isPrimary: true} 또는 지우기(숨김) {version, active: false}.
 * 대표 내리기(false)·되살리기(true)는 받지 않는다 — 대표는 다른 횟수권을 골라 바꾸고, 지운 횟수권은 화면에서 되살리지 않는다.
 */
export type PassPatch = { version: number; isPrimary: true } | { version: number; active: false };

export function validatePassPatch(input: unknown): ValidationResult<PassPatch> {
  if (!isObject(input)) return { ok: false, errors: [{ field: "", code: "INVALID_SHAPE" }] };
  const errors = unknownFields(input, new Set(["version", "isPrimary", "active"]));
  if (input.version === undefined) errors.push({ field: "version", code: "REQUIRED" });
  else if (!isValue(input.version)) errors.push({ field: "version", code: "INVALID_VALUE" });
  const hasPrimary = input.isPrimary !== undefined;
  const hasActive = input.active !== undefined;
  if (!hasPrimary && !hasActive) errors.push({ field: "isPrimary", code: "REQUIRED" });
  if (hasPrimary && hasActive) errors.push({ field: "active", code: "MUST_BE_EMPTY" });
  if (hasPrimary && input.isPrimary !== true) errors.push({ field: "isPrimary", code: "INVALID_VALUE" });
  if (hasActive && input.active !== false) errors.push({ field: "active", code: "INVALID_VALUE" });
  if (errors.length > 0) return { ok: false, errors };
  const version = input.version as number;
  return { ok: true, value: hasPrimary ? { version, isPrimary: true } : { version, active: false } };
}

/** 앞뒤 공백 제거·NFC. 빈 값이면 null. */
export function normalizePassName(raw: string): string | null {
  const name = raw.normalize("NFC").trim().replace(/\s+/gu, " ");
  return name === "" ? null : name;
}

function isObject(input: unknown): input is Record<string, unknown> {
  return input !== null && typeof input === "object" && !Array.isArray(input);
}

function unknownFields(input: Record<string, unknown>, allowed: ReadonlySet<string>): FieldError[] {
  return Object.keys(input).filter((key) => !allowed.has(key)).map((field) => ({ field, code: "UNKNOWN_FIELD" }));
}

function readId(input: Record<string, unknown>, field: string, errors: FieldError[]): string | null {
  const value = input[field];
  if (value === undefined || value === null) errors.push({ field, code: "REQUIRED" });
  else if (typeof value !== "string" || !UUID.test(value)) errors.push({ field, code: "INVALID_ID" });
  else return value.toLowerCase();
  return null;
}

function readMemo(input: Record<string, unknown>, errors: FieldError[]): string | null {
  if (input.memo === undefined || input.memo === null) return null;
  if (typeof input.memo !== "string") {
    errors.push({ field: "memo", code: "INVALID_TYPE" });
    return null;
  }
  const memo = input.memo.trim();
  return memo === "" ? null : memo;
}
