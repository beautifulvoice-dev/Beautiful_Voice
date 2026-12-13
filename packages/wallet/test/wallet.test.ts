import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  applyEntryEdit, deductCancelDeadline, MAX_VALUE, signedDeltaFor, validateDeductCancel, validateEntryPatch, validateManualEntry,
  validatePassIssue, validatePassPatch, type EditableEntry,
} from "../src/wallet.ts";

// 합성 ID만 쓴다.
const CUSTOMER = "11111111-1111-4111-8111-111111111111";
const PASS = "22222222-2222-4222-8222-222222222222";
const MENU = "44444444-4444-4444-8444-444444444444";

describe("signedDeltaFor — 거래 종류가 부호를 정한다", () => {
  it("결제·보상 적립·차감취소는 양수", () => {
    for (const label of ["payment", "refund", "deduct_cancel"] as const) assert.equal(signedDeltaFor(label, 3), 3);
  });
  it("차감·결제취소는 음수", () => {
    for (const label of ["deduct", "payment_cancel"] as const) assert.equal(signedDeltaFor(label, 3), -3);
  });
  it("0·소수·음수 입력·상한 초과는 거부", () => {
    for (const value of [0, 1.5, -1, MAX_VALUE + 1, Number.NaN]) assert.equal(signedDeltaFor("payment", value), null, String(value));
  });
  it("장부 이관은 받은 부호를 보존하고 0은 거부", () => {
    assert.equal(signedDeltaFor("opening_balance", -5000), -5000);
    assert.equal(signedDeltaFor("opening_balance", 7), 7);
    assert.equal(signedDeltaFor("opening_balance", 0), null);
    assert.equal(signedDeltaFor("opening_balance", 0.5), null);
  });
});

describe("validateManualEntry — 웹 결제·차감 기록", () => {
  const base = { customerId: CUSTOMER, unitType: "sessions", passId: PASS, label: "deduct", value: 1 };

  it("횟수권 차감과 선불 결제를 받는다", () => {
    assert.deepEqual(validateManualEntry(base), { ok: true, value: { ...base, memo: null } });
    const prepaid = validateManualEntry({ customerId: CUSTOMER, unitType: "amount", label: "payment", value: 50000, memo: " 현금 " });
    assert.deepEqual(prepaid, { ok: true, value: { customerId: CUSTOMER, unitType: "amount", passId: null, label: "payment", value: 50000, memo: "현금" } });
  });

  it("0·소수·음수 value는 검증 오류", () => {
    for (const value of [0, 1.5, -3, "1"]) {
      const result = validateManualEntry({ ...base, value });
      assert.deepEqual(result, { ok: false, errors: [{ field: "value", code: "INVALID_VALUE" }] }, String(value));
    }
  });

  it("웹은 signedDelta·예약·회차를 지정할 수 없다", () => {
    const result = validateManualEntry({ ...base, signedDelta: -1, appointmentId: PASS, cycleSeq: 1 });
    assert.equal(result.ok, false);
    assert.deepEqual(!result.ok && result.errors.map((e) => e.field).sort(), ["appointmentId", "cycleSeq", "signedDelta"]);
  });

  it("CSV 전용 opening_balance와 12/01 범위 밖 종류는 거부", () => {
    for (const label of ["opening_balance", "refund", "deduct_cancel", "payment_cancel"]) {
      assert.deepEqual(validateManualEntry({ ...base, label }), { ok: false, errors: [{ field: "label", code: "INVALID_VALUE" }] }, label);
    }
  });

  it("횟수 단위는 passId 필수, 선불금은 passId를 받지 않는다", () => {
    const noPass = { ...base, passId: undefined };
    assert.deepEqual(validateManualEntry(noPass), { ok: false, errors: [{ field: "passId", code: "REQUIRED" }] });
    assert.deepEqual(validateManualEntry({ ...base, unitType: "amount" }), { ok: false, errors: [{ field: "passId", code: "MUST_BE_EMPTY" }] });
    assert.deepEqual(validateManualEntry({ ...base, unitType: "coins" }), { ok: false, errors: [{ field: "unitType", code: "INVALID_VALUE" }] });
  });

  it("객체가 아니면 INVALID_SHAPE", () => {
    assert.deepEqual(validateManualEntry([]), { ok: false, errors: [{ field: "", code: "INVALID_SHAPE" }] });
  });
});

describe("validatePassIssue — 웹 횟수권 구매·발급", () => {
  const base = { customerId: CUSTOMER, name: " 윤곽관리  10회권 ", menuId: MENU, sessions: 10, isPrimary: true };

  it("이름을 정리하고 대표 여부를 받는다", () => {
    assert.deepEqual(validatePassIssue(base), { ok: true, value: { ...base, name: "윤곽관리 10회권" } });
    const plain = { ...base, isPrimary: undefined };
    const result = validatePassIssue(plain);
    assert.ok(result.ok && result.value.isPrimary === false);
  });

  it("횟수는 1 이상 정수, 이름·메뉴는 필수", () => {
    assert.deepEqual(validatePassIssue({ ...base, sessions: 0 }), { ok: false, errors: [{ field: "sessions", code: "INVALID_VALUE" }] });
    assert.deepEqual(validatePassIssue({ ...base, name: "  " }), { ok: false, errors: [{ field: "name", code: "REQUIRED" }] });
    assert.deepEqual(validatePassIssue({ ...base, name: 3 }), { ok: false, errors: [{ field: "name", code: "INVALID_TYPE" }] });
    assert.deepEqual(validatePassIssue({ ...base, menuId: "x" }), { ok: false, errors: [{ field: "menuId", code: "INVALID_ID" }] });
  });

  it("모르는 필드는 거부", () => {
    assert.deepEqual(validatePassIssue({ ...base, price: 300000 }), { ok: false, errors: [{ field: "price", code: "UNKNOWN_FIELD" }] });
  });
});

describe("차감취소 마감 시각(화면 표시용, 판정은 서버가 DB 시각으로)", () => {
  const createdAt = new Date("2026-12-10T09:00:00.000Z");

  it("마감은 createdAt + 24시간(밀리초 정확)", () => {
    assert.equal(deductCancelDeadline(createdAt).toISOString(), "2026-12-11T09:00:00.000Z");
  });
});

describe("validateDeductCancel — 본문은 원래 거래의 version만", () => {
  it("양의 정수 version을 받는다", () => {
    assert.deepEqual(validateDeductCancel({ version: 1 }), { ok: true, value: { version: 1 } });
  });

  it("없음·0·소수·문자·모르는 칸·객체 아님은 거부", () => {
    assert.deepEqual(validateDeductCancel({}), { ok: false, errors: [{ field: "version", code: "REQUIRED" }] });
    for (const version of [0, 1.5, "1", -1]) {
      assert.deepEqual(validateDeductCancel({ version }), { ok: false, errors: [{ field: "version", code: "INVALID_VALUE" }] });
    }
    assert.deepEqual(validateDeductCancel({ version: 1, value: 3 }), { ok: false, errors: [{ field: "value", code: "UNKNOWN_FIELD" }] });
    assert.deepEqual(validateDeductCancel([]), { ok: false, errors: [{ field: "", code: "INVALID_SHAPE" }] });
  });
});

describe("validateEntryPatch — 거래 고치기·지움 본문(D-138)", () => {
  it("고치기는 보낸 칸만 담는다 — memo null·빈 글은 메모 지우기, 안 보내면 그대로", () => {
    assert.deepEqual(validateEntryPatch({ version: 2, value: 30000, label: "refund", memo: " 정정 " }),
      { ok: true, value: { version: 2, voided: false, value: 30000, label: "refund", memo: "정정" } });
    assert.deepEqual(validateEntryPatch({ version: 1, memo: " " }), { ok: true, value: { version: 1, voided: false, memo: null } });
    assert.deepEqual(validateEntryPatch({ version: 1 }), { ok: true, value: { version: 1, voided: false } });
  });

  it("지움은 version과 voided: true만 — 다른 칸과 함께 못 보낸다", () => {
    assert.deepEqual(validateEntryPatch({ version: 3, voided: true }), { ok: true, value: { version: 3, voided: true } });
    assert.deepEqual(validateEntryPatch({ version: 3, voided: true, value: 1, memo: null }),
      { ok: false, errors: [{ field: "value", code: "MUST_BE_EMPTY" }, { field: "memo", code: "MUST_BE_EMPTY" }] });
    assert.deepEqual(validateEntryPatch({ version: 3, voided: false }), { ok: false, errors: [{ field: "voided", code: "INVALID_VALUE" }] });
  });

  it("version 없음·0·음수 크기·장부 이관/차감취소 종류·부호·모르는 칸은 거부", () => {
    assert.deepEqual(validateEntryPatch({ value: 1 }), { ok: false, errors: [{ field: "version", code: "REQUIRED" }] });
    for (const value of [0, -5, 1.5, "1"]) {
      assert.deepEqual(validateEntryPatch({ version: 1, value }), { ok: false, errors: [{ field: "value", code: "INVALID_VALUE" }] });
    }
    for (const label of ["opening_balance", "deduct_cancel", "x"]) {
      assert.deepEqual(validateEntryPatch({ version: 1, label }), { ok: false, errors: [{ field: "label", code: "INVALID_VALUE" }] });
    }
    assert.deepEqual(validateEntryPatch({ version: 1, signedDelta: -1, unitType: "amount" }),
      { ok: false, errors: [{ field: "signedDelta", code: "UNKNOWN_FIELD" }, { field: "unitType", code: "UNKNOWN_FIELD" }] });
    assert.deepEqual(validateEntryPatch(null), { ok: false, errors: [{ field: "", code: "INVALID_SHAPE" }] });
  });
});

describe("applyEntryEdit — 종류는 같은 부호끼리만, 크기는 양수(M6-R16)", () => {
  const entry = (label: EditableEntry["label"], signedDelta: number, appointmentId: string | null = null): EditableEntry =>
    ({ label, signedDelta, memo: "처음", appointmentId });
  const notAllowed = { ok: false, errors: [{ field: "label", code: "NOT_ALLOWED" }] };

  it("금액·메모를 고치면 부호는 종류가 정한다", () => {
    assert.deepEqual(applyEntryEdit(entry("deduct", -1), { value: 2, memo: null }),
      { ok: true, value: { label: "deduct", signedDelta: -2, memo: null, changed: true } });
    assert.deepEqual(applyEntryEdit(entry("payment", 50000), { value: 30000 }),
      { ok: true, value: { label: "payment", signedDelta: 30000, memo: "처음", changed: true } });
  });

  it("같은 부호 종류로는 바꾼다 — payment↔refund, deduct↔payment_cancel", () => {
    for (const [from, to, delta] of [["payment", "refund", 7], ["refund", "payment", 7], ["deduct", "payment_cancel", -7], ["payment_cancel", "deduct", -7]] as const) {
      assert.deepEqual(applyEntryEdit(entry(from, delta), { label: to }),
        { ok: true, value: { label: to, signedDelta: delta, memo: "처음", changed: true } }, `${from}→${to}`);
    }
  });

  it("부호가 바뀌는 종류는 막는다", () => {
    for (const [from, to, delta] of [["payment", "deduct", 7], ["refund", "payment_cancel", 7], ["deduct", "payment", -7], ["payment_cancel", "refund", -7]] as const) {
      assert.deepEqual(applyEntryEdit(entry(from, delta), { label: to }), notAllowed, `${from}→${to}`);
    }
  });

  it("예약에 딸린 거래·장부에서 옮김·차감취소는 종류를 못 바꾸고 금액·메모만 고친다", () => {
    assert.deepEqual(applyEntryEdit(entry("deduct", -1, "33333333-3333-4333-8333-333333333333"), { label: "payment_cancel" }), notAllowed);
    assert.deepEqual(applyEntryEdit(entry("opening_balance", 5), { label: "payment" }), notAllowed);
    assert.deepEqual(applyEntryEdit(entry("deduct_cancel", 1), { label: "refund" }), notAllowed);
    assert.deepEqual(applyEntryEdit(entry("deduct", -1, "33333333-3333-4333-8333-333333333333"), { label: "deduct", value: 3 }),
      { ok: true, value: { label: "deduct", signedDelta: -3, memo: "처음", changed: true } });
  });

  it("장부에서 옮김은 지금 부호를 유지한다(외상은 음수 그대로)", () => {
    assert.deepEqual(applyEntryEdit(entry("opening_balance", -5000), { value: 8000 }),
      { ok: true, value: { label: "opening_balance", signedDelta: -8000, memo: "처음", changed: true } });
    assert.deepEqual(applyEntryEdit(entry("opening_balance", 3), { value: 4 }),
      { ok: true, value: { label: "opening_balance", signedDelta: 4, memo: "처음", changed: true } });
  });

  it("바뀐 값이 없으면 changed = false", () => {
    assert.deepEqual(applyEntryEdit(entry("payment", 10), {}), { ok: true, value: { label: "payment", signedDelta: 10, memo: "처음", changed: false } });
    const same = applyEntryEdit(entry("deduct", -10), { value: 10, label: "deduct", memo: "처음" });
    assert.ok(same.ok && !same.value.changed);
  });
});

describe("validatePassPatch — 대표 횟수권 고르기·횟수권 지우기 본문", () => {
  it("대표 고르기 {version, isPrimary: true}와 지우기 {version, active: false} 중 하나만 받는다", () => {
    assert.deepEqual(validatePassPatch({ version: 2, isPrimary: true }), { ok: true, value: { version: 2, isPrimary: true } });
    assert.deepEqual(validatePassPatch({ version: 1, active: false }), { ok: true, value: { version: 1, active: false } });
    assert.deepEqual(validatePassPatch({ version: 1, isPrimary: true, active: false }),
      { ok: false, errors: [{ field: "active", code: "MUST_BE_EMPTY" }] });
    assert.deepEqual(validatePassPatch({ version: 1 }), { ok: false, errors: [{ field: "isPrimary", code: "REQUIRED" }] });
  });

  it("대표 내리기·되살리기·version 없음·모르는 칸은 거부", () => {
    assert.deepEqual(validatePassPatch({ version: 1, isPrimary: false }), { ok: false, errors: [{ field: "isPrimary", code: "INVALID_VALUE" }] });
    assert.deepEqual(validatePassPatch({ version: 1, active: true }), { ok: false, errors: [{ field: "active", code: "INVALID_VALUE" }] });
    assert.deepEqual(validatePassPatch({ isPrimary: true }), { ok: false, errors: [{ field: "version", code: "REQUIRED" }] });
    assert.deepEqual(validatePassPatch({ version: 0, isPrimary: true }), { ok: false, errors: [{ field: "version", code: "INVALID_VALUE" }] });
    assert.deepEqual(validatePassPatch({ version: 1, isPrimary: true, name: "x" }), { ok: false, errors: [{ field: "name", code: "UNKNOWN_FIELD" }] });
    assert.deepEqual(validatePassPatch([]), { ok: false, errors: [{ field: "", code: "INVALID_SHAPE" }] });
  });
});
