import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { planContactImport } from "../src/contact-import.ts";

// A2 폰 연락처 가져오기 계획(정본 M01 1-1). 합성 데이터만 — 번호는 0000 자리, 이름은 가명.

describe("planContactImport", () => {
  it("고른 연락처를 다듬어 고객으로 만들고, 결과는 보낸 순서 그대로다", () => {
    const plan = planContactImport([
      { name: "  김 하늘  ", phone: "010-0000-1001" },
      { name: "이 바다", phone: "+82 10 0000 1002" },
    ], new Set());
    assert.deepEqual(plan.customers.map((c) => [c.index, c.values.name, c.values.phone]), [
      [0, "김 하늘", "01000001001"],
      [1, "이 바다", "01000001002"],
    ]);
    assert.deepEqual(plan.result.rows, [
      { index: 0, status: "created", issue: null },
      { index: 1, status: "created", issue: null },
    ]);
    assert.deepEqual(plan.result.totals, { contacts: 2, created: 2, skipped: 0, errors: 0 });
  });

  it("매장에 이미 있는 번호는 건너뛰고 덮어쓰지 않는다 (AC-1-1-1)", () => {
    const plan = planContactImport([
      { name: "새 이름", phone: "010 0000 2001" },
      { name: "박구름", phone: "01000002002" },
    ], new Set(["01000002001"]));
    assert.deepEqual(plan.customers.map((c) => c.index), [1]);
    assert.deepEqual(plan.result.rows[0], { index: 0, status: "skipped", issue: { code: "PHONE_EXISTS", relatedIndex: null } });
  });

  it("같은 요청 안의 같은 번호는 처음 줄만 넣고, 뒤 줄은 처음 줄을 가리킨다", () => {
    const plan = planContactImport([
      { name: "최별", phone: "010-0000-3001" },
      { name: "다른 이름", phone: "010-0000-3002" },
      { name: "최별(두번째)", phone: "01000003001" },
    ], new Set());
    assert.deepEqual(plan.customers.map((c) => c.index), [0, 1]);
    assert.deepEqual(plan.result.rows[2], { index: 2, status: "skipped", issue: { code: "PHONE_REPEATED", relatedIndex: 0 } });
  });

  it("번호가 없으면 건너뛴다 — null·빈 문자열·공백 (D-130)", () => {
    const plan = planContactImport([
      { name: "정달", phone: null },
      { name: "정해", phone: "" },
      { name: "", phone: "   " },
    ], new Set());
    assert.equal(plan.customers.length, 0);
    for (const row of plan.result.rows) assert.deepEqual(row.issue, { code: "PHONE_MISSING", relatedIndex: null });
    assert.deepEqual(plan.result.totals, { contacts: 3, created: 0, skipped: 3, errors: 0 });
  });

  it("잘못된 번호·빈 이름은 그 줄만 오류이고 나머지는 들어간다", () => {
    const plan = planContactImport([
      { name: "한솔", phone: "1588-0000" },
      { name: "   ", phone: "010-0000-4002" },
      { name: "한결", phone: "010-0000-4003" },
    ], new Set());
    assert.deepEqual(plan.result.rows.map((r) => [r.status, r.issue?.code]), [
      ["error", "PHONE_INVALID"], ["error", "NAME_REQUIRED"], ["created", undefined],
    ]);
    assert.deepEqual(plan.result.totals, { contacts: 3, created: 1, skipped: 0, errors: 2 });
  });

  it("오류 줄의 번호는 같은 요청의 뒤 줄을 막지 않는다", () => {
    const plan = planContactImport([
      { name: "", phone: "010-0000-5001" },
      { name: "윤슬", phone: "010-0000-5001" },
    ], new Set());
    assert.deepEqual(plan.customers.map((c) => c.index), [1]);
  });

  it("이름의 NUL 문자는 지우고 넣는다 — NUL만 있으면 그 줄만 NAME_REQUIRED", () => {
    const plan = planContactImport([
      { name: "서\u0000윤", phone: "010-0000-6001" },
      { name: "\u0000\u0000", phone: "010-0000-6002" },
      { name: "서준", phone: "010-0000-6003" },
    ], new Set());
    assert.deepEqual(plan.customers.map((c) => [c.index, c.values.name]), [[0, "서윤"], [2, "서준"]]);
    assert.deepEqual(plan.result.rows[1], { index: 1, status: "error", issue: { code: "NAME_REQUIRED", relatedIndex: null } });
  });

  it("유선번호는 고객으로 만들고 LANDLINE 경고를 붙인다", () => {
    const plan = planContactImport([{ name: "가게 손님", phone: "02-000-0000" }], new Set());
    assert.equal(plan.customers.length, 1);
    assert.deepEqual(plan.result.rows[0], { index: 0, status: "created", issue: { code: "LANDLINE", relatedIndex: null } });
  });
});
