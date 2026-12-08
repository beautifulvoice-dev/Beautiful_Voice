import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { classifyAcceptance, toLocalParts, type CardFields } from "../src/card-acceptance.ts";

// 합성 ID만 쓴다(실제 고객·메뉴 아님).
const customerA = { kind: "customer", customerId: "00000000-0000-4000-8000-00000000000a" } as const;
const customerB = { kind: "customer", customerId: "00000000-0000-4000-8000-00000000000b" } as const;
const menuA = "00000000-0000-4000-8000-0000000000a1";
const menuB = "00000000-0000-4000-8000-0000000000b1";

const seen: CardFields = { customer: customerA, date: "2026-12-10", time: "14:00", durationMin: 60, menuId: menuA };
const classify = (final: Partial<CardFields>, from: CardFields = seen) => classifyAcceptance(from, { ...from, ...final });

describe("그대로/고쳐서 수락 판정 (M12-R1·R3)", () => {
  it("다섯 칸이 같으면 그대로 수락 — 메모·확정 문자는 비교 칸이 아니다 (AC-M12-2)", () => {
    assert.deepEqual(classify({}), { outcome: "as_is", editedFields: [] });
  });

  it("값이 있던 메뉴를 다른 메뉴로 바꾸면 고쳐서 수락, 고친 칸에 메뉴 (AC-M12-12)", () => {
    assert.deepEqual(classify({ menuId: menuB }), { outcome: "edited", editedFields: ["menu"] });
  });

  it("빈 메뉴를 채우거나 [비우기]로 둔 수락은 그대로 수락 (AC-M12-11, ST-M12-7·9)", () => {
    const empty = { ...seen, menuId: null };
    assert.deepEqual(classify({ menuId: menuA }, empty), { outcome: "as_is", editedFields: [] });
    assert.deepEqual(classify({ menuId: null }, empty), { outcome: "as_is", editedFields: [] });
  });

  it("값이 있던 칸을 비우면 고침이다", () => {
    assert.deepEqual(classify({ menuId: null }), { outcome: "edited", editedFields: ["menu"] });
  });

  it("빈 날짜·시각·길이를 채운 것은 그대로, 있던 값을 바꾸면 그 칸만 고침", () => {
    const blank: CardFields = { ...seen, date: null, time: null, durationMin: null };
    assert.deepEqual(classify({ date: "2026-12-11", time: "15:00", durationMin: 90 }, blank), { outcome: "as_is", editedFields: [] });
    assert.deepEqual(classify({ date: "2026-12-11" }), { outcome: "edited", editedFields: ["date"] });
    assert.deepEqual(classify({ durationMin: 90 }), { outcome: "edited", editedFields: ["duration"] });
  });

  it("여러 칸을 바꾸면 손님·날짜·시각·길이·메뉴 순서로 모두 적는다", () => {
    assert.deepEqual(
      classify({ customer: customerB, date: "2026-12-11", time: "15:00", durationMin: 90, menuId: menuB }),
      { outcome: "edited", editedFields: ["customer", "date", "time", "duration", "menu"] },
    );
  });

  it("주드 예시: 1판 14시 → 2판 15시, 2판을 보고 15시로 수락하면 본 판 기준 그대로, 처음 제안 기준 시각 고침 (ST-M12-25)", () => {
    const v1 = seen;
    const v2 = { ...seen, time: "15:00" };
    const final = { ...v2 };
    assert.deepEqual(classifyAcceptance(v2, final), { outcome: "as_is", editedFields: [] });
    assert.deepEqual(classifyAcceptance(v1, final), { outcome: "edited", editedFields: ["time"] });
  });
});

describe("손님 칸", () => {
  it("같은 고객이면 그대로, 다른 고객으로 바꾸면 고침", () => {
    assert.deepEqual(classify({ customer: customerA }), { outcome: "as_is", editedFields: [] });
    assert.deepEqual(classify({ customer: customerB }), { outcome: "edited", editedFields: ["customer"] });
  });

  it("손님이 비어 있던 카드는 누구로 채워도 그대로", () => {
    assert.deepEqual(classify({ customer: customerB }, { ...seen, customer: null }), { outcome: "as_is", editedFields: [] });
  });

  it("후보 손님을 그대로 새 고객으로 만들면 그대로, 다른 기존 고객으로 바꾸거나 비우면 고침 (D-137·D-94)", () => {
    const candidate: CardFields = { ...seen, customer: { kind: "candidate" } };
    const created = { kind: "customer", customerId: customerB.customerId, createdFromCandidate: true } as const;
    assert.deepEqual(classify({ customer: created }, candidate), { outcome: "as_is", editedFields: [] });
    assert.deepEqual(classify({ customer: customerA }, candidate), { outcome: "edited", editedFields: ["customer"] });
    assert.deepEqual(classify({ customer: null }, candidate), { outcome: "edited", editedFields: ["customer"] });
  });
});

describe("매장 시간대로 날짜·시각 나누기", () => {
  it("서울 자정 경계: UTC로는 같은 날이어도 매장 날짜가 다르면 날짜 고침", () => {
    const before = toLocalParts(new Date("2026-12-10T14:30:00Z"), "Asia/Seoul"); // 12/10 23:30
    const after = toLocalParts(new Date("2026-12-10T15:30:00Z"), "Asia/Seoul"); // 12/11 00:30
    assert.deepEqual(before, { date: "2026-12-10", time: "23:30" });
    assert.deepEqual(after, { date: "2026-12-11", time: "00:30" });
    assert.deepEqual(classify({ ...after }, { ...seen, ...before }), { outcome: "edited", editedFields: ["date", "time"] });
  });

  it("잘못된 날짜·시각 문자열은 조용히 넘기지 않는다", () => {
    assert.throws(() => classify({ date: "2026-12-1" }), RangeError);
    assert.throws(() => classify({ time: "25:00" }), RangeError);
    assert.throws(() => toLocalParts(new Date(Number.NaN), "Asia/Seoul"), RangeError);
  });
});
