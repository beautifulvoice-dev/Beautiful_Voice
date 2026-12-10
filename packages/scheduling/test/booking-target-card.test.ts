import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { classifyAcceptance } from "../src/card-acceptance.ts";
import {
  changeCancelExpiresAt, changeSeenFields, checkChangeCancelBody, isTargetChanged, resolveTargetChoice,
  type ChangeCancelCard, type TargetSnapshot,
} from "../src/booking-target-card.ts";

const TZ = "Asia/Seoul";
const snap = (id: string, iso: string, extra: Partial<TargetSnapshot> = {}): TargetSnapshot => ({
  appointmentId: id, version: 1, startAt: new Date(iso), durationMin: 60, status: "scheduled", menuId: "m-cut", ...extra,
});
const fri15 = snap("a-fri15", "2026-12-11T06:00:00Z"); // 서울 12/11 15:00
const fri18 = snap("a-fri18", "2026-12-11T09:00:00Z"); // 서울 12/11 18:00
const tue16 = snap("a-tue16", "2026-12-15T07:00:00Z"); // 서울 12/15 16:00

const change = (c: Partial<ChangeCancelCard> = {}): ChangeCancelCard => ({
  kind: "booking_change", target: fri15, candidates: [], startAt: new Date("2026-12-12T05:00:00Z"), durationMin: null,
  menuId: null, timeCheck: null, ...c,
});
const cancel = (c: Partial<ChangeCancelCard> = {}): ChangeCancelCard =>
  change({ kind: "booking_cancel", startAt: null, ...c });
const pick = (card: ChangeCancelCard) => ({ ...card, target: null, candidates: [fri15, fri18] });

describe("대상 고르기 (A6 J1, D-146)", () => {
  it("대상이 하나인 카드는 그 예약", () => {
    assert.deepEqual(resolveTargetChoice(change(), {}), { ok: true, target: fri15 });
  });
  it("대상이 하나인 카드에 targetAppointmentId를 보내면 NOT_ALLOWED", () => {
    assert.deepEqual(resolveTargetChoice(change(), { targetAppointmentId: fri15.appointmentId }),
      { ok: false, fields: [{ field: "targetAppointmentId", code: "NOT_ALLOWED" }] });
  });
  it("후보 카드는 고른 후보", () => {
    assert.deepEqual(resolveTargetChoice(pick(cancel()), { targetAppointmentId: fri18.appointmentId }), { ok: true, target: fri18 });
  });
  it("대상과 후보가 둘 다 찬 카드는 잘못 저장된 카드라 오류", () => {
    assert.throws(() => resolveTargetChoice({ ...change(), candidates: [fri18] }, {}), RangeError);
  });
  it("후보 카드에서 안 고르면 REQUIRED, 후보 밖이면 INVALID", () => {
    assert.deepEqual(resolveTargetChoice(pick(cancel()), {}),
      { ok: false, fields: [{ field: "targetAppointmentId", code: "REQUIRED" }] });
    assert.deepEqual(resolveTargetChoice(pick(cancel()), { targetAppointmentId: tue16.appointmentId }),
      { ok: false, fields: [{ field: "targetAppointmentId", code: "INVALID" }] });
  });
});

describe("수락 본문 검사 (A6 J2)", () => {
  it("변경 카드: 시각·길이·메뉴·확정 문자는 받는다", () => {
    const r = checkChangeCancelBody(change(), {
      changes: { startAt: "2026-12-12T06:00:00Z", durationMin: 90, menuId: "m-perm", sendConfirmation: false },
    });
    assert.deepEqual(r, { ok: true, target: fri15 });
  });
  it("변경 카드: 손님 칸·메모·clearedBlanks는 NOT_ALLOWED — 한꺼번에", () => {
    const r = checkChangeCancelBody(change(), {
      changes: { customerId: "c-1", customerName: "고객A", customerPhone: "01000000000", memo: "x" }, clearedBlanks: ["menu"],
    });
    assert.equal(r.ok, false);
    assert.deepEqual(!r.ok && r.fields.map((f) => `${f.field}:${f.code}`), [
      "customerId:NOT_ALLOWED", "customerName:NOT_ALLOWED", "customerPhone:NOT_ALLOWED", "memo:NOT_ALLOWED", "clearedBlanks:NOT_ALLOWED",
    ]);
  });
  it("변경 카드: 날짜 후보(timeCheck)가 있으면 startAt REQUIRED", () => {
    const card = change({ startAt: null, timeCheck: { ruleStartAt: new Date("2026-12-12T05:00:00Z"), modelStartAt: new Date("2026-12-13T05:00:00Z") } });
    assert.deepEqual(checkChangeCancelBody(card, { changes: {} }), { ok: false, fields: [{ field: "startAt", code: "REQUIRED" }] });
    assert.equal(checkChangeCancelBody(card, { changes: { startAt: "2026-12-13T05:00:00Z" } }).ok, true);
  });
  it("취소 카드: sendConfirmation만 받고 나머지는 NOT_ALLOWED", () => {
    assert.equal(checkChangeCancelBody(cancel(), { changes: { sendConfirmation: false } }).ok, true);
    const r = checkChangeCancelBody(cancel(), { changes: { startAt: "2026-12-12T06:00:00Z", memo: "x" }, clearedBlanks: ["menu"] });
    assert.deepEqual(!r.ok && r.fields.map((f) => `${f.field}:${f.code}`),
      ["startAt:NOT_ALLOWED", "memo:NOT_ALLOWED", "clearedBlanks:NOT_ALLOWED"]);
  });
  it("빈 clearedBlanks([])는 받는다 — 항목이 있을 때만 NOT_ALLOWED", () => {
    assert.equal(checkChangeCancelBody(change(), { changes: {}, clearedBlanks: [] }).ok, true);
    assert.equal(checkChangeCancelBody(cancel(), { changes: {}, clearedBlanks: [] }).ok, true);
  });
  it("대상 고르기 오류도 같은 목록에 담는다", () => {
    const r = checkChangeCancelBody(pick(change()), { changes: { memo: "x" } });
    assert.deepEqual(!r.ok && r.fields.map((f) => `${f.field}:${f.code}`), ["targetAppointmentId:REQUIRED", "memo:NOT_ALLOWED"]);
  });
});

describe("변경 카드 그대로/고쳐서 (A6, classifyAcceptance 재사용)", () => {
  const seen = (card: ChangeCancelCard, target = fri15) => changeSeenFields(card, target, TZ);
  const final = (iso: string, durationMin = 60, menuId: string | null = "m-cut") =>
    changeSeenFields(change({ startAt: new Date(iso), durationMin, menuId }), fri15, TZ);

  it("카드 값 그대로면 as_is", () => {
    assert.equal(classifyAcceptance(seen(change()), final("2026-12-12T05:00:00Z")).outcome, "as_is");
  });
  it("새 시각이 없는 카드(메뉴만 바뀜)는 대상 예약 시각이 본 값 — 시각을 바꾸면 edited", () => {
    const card = change({ startAt: null, menuId: "m-perm" });
    assert.deepEqual(classifyAcceptance(seen(card), final("2026-12-11T07:00:00Z", 60, "m-perm")).editedFields, ["time"]);
  });
  it("길이·메뉴가 null인 카드는 대상 예약 값과 비교", () => {
    assert.deepEqual(classifyAcceptance(seen(change()), final("2026-12-12T05:00:00Z", 90, "m-perm")).editedFields, ["duration", "menu"]);
  });
  it("날짜 후보 고르기는 빈 칸 채우기처럼 as_is", () => {
    const card = change({ startAt: null, timeCheck: { ruleStartAt: new Date("2026-12-12T05:00:00Z"), modelStartAt: new Date("2026-12-13T05:00:00Z") } });
    assert.equal(classifyAcceptance(seen(card), final("2026-12-13T05:00:00Z")).outcome, "as_is");
  });
  it("손님은 비교하지 않는다(변경 카드는 손님을 못 바꾼다)", () => {
    assert.equal(seen(change()).customer, null);
  });
});

describe("대상 바뀜 (A6 J3, 409 TARGET_CHANGED·목록 targetChanged)", () => {
  const now = (extra: Partial<TargetSnapshot> = {}) => {
    const s = { ...fri15, ...extra };
    return { id: s.appointmentId, startAt: s.startAt, durationMin: s.durationMin, status: s.status };
  };
  it("그대로면 false", () => assert.equal(isTargetChanged(fri15, now()), false));
  it("메모·담당자만 바뀌어 version만 오른 것은 false", () => {
    assert.equal(isTargetChanged(fri15, { ...now(), version: 3 } as ReturnType<typeof now>), false);
  });
  it("시각·길이가 바뀌면 true", () => {
    assert.equal(isTargetChanged(fri15, now({ startAt: new Date("2026-12-11T07:00:00Z") })), true);
    assert.equal(isTargetChanged(fri15, now({ durationMin: 90 })), true);
  });
  it("예정이 아니게 됐거나 사라졌으면 true", () => {
    assert.equal(isTargetChanged(fri15, now({ status: "cancelled" })), true);
    assert.equal(isTargetChanged(fri15, null), true);
  });
  it("다른 예약을 넘기면 오류", () => {
    assert.throws(() => isTargetChanged(fri15, { ...now(), id: "other" }), RangeError);
  });
});

describe("만료 시각 (A6 J4, D-144·D-157)", () => {
  it("취소: 대상 예약 시각", () => {
    assert.equal(changeCancelExpiresAt(cancel()).toISOString(), fri15.startAt.toISOString());
  });
  it("변경: 대상 시각과 새 시각 중 이른 쪽", () => {
    assert.equal(changeCancelExpiresAt(change()).toISOString(), fri15.startAt.toISOString()); // 새 시각 12/12가 더 늦음
    const earlier = new Date("2026-12-10T05:00:00Z");
    assert.equal(changeCancelExpiresAt(change({ startAt: earlier })).toISOString(), earlier.toISOString());
  });
  it("변경: 새 시각이 없으면 대상 시각", () => {
    assert.equal(changeCancelExpiresAt(change({ startAt: null })).toISOString(), fri15.startAt.toISOString());
  });
  it("변경: 날짜 후보 둘이면 새 시각은 늦은 후보(D-157)", () => {
    const card = change({ target: tue16, startAt: null,
      timeCheck: { ruleStartAt: new Date("2026-12-12T05:00:00Z"), modelStartAt: new Date("2026-12-13T05:00:00Z") } });
    assert.equal(changeCancelExpiresAt(card).toISOString(), "2026-12-13T05:00:00.000Z");
  });
  it("후보 카드: 가장 늦은 후보 시각", () => {
    assert.equal(changeCancelExpiresAt({ ...pick(cancel()), candidates: [fri18, fri15] }).toISOString(), fri18.startAt.toISOString());
  });
  it("대상도 후보도 없는 카드는 오류", () => {
    assert.throws(() => changeCancelExpiresAt(cancel({ target: null })), RangeError);
  });
});
