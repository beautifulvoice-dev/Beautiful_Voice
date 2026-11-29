// BEA-172(고객 등록·수정)·BEA-173(비활성화·재활성화) — 11/19 명세 1 §2.3, 명세 2 §2.4 customer.
// 합성 데이터만 쓴다.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { applyPatch, phoneKindOf, validateCustomerPatch, validateNewCustomer } from "../src/customer.ts";
import { changeActive } from "../src/activation.ts";

describe("새 필드: 생년월일·거주지", () => {
  it("이름만으로 등록되고 나머지는 null", () => {
    assert.deepEqual(validateNewCustomer({ name: "김하늘" }), {
      ok: true,
      value: { name: "김하늘", phone: null, memo: null, birthdate: null, address: null, neighborhood: null },
    });
  });

  it("생년월일은 실제 있는 날짜 YYYY-MM-DD, 거주지는 앞뒤 공백만 정리", () => {
    const r = validateNewCustomer({ name: "김하늘", birthdate: " 1990-02-28 ", address: "  합성시 가상구  " });
    assert.deepEqual(r.ok && { b: r.value.birthdate, a: r.value.address }, { b: "1990-02-28", a: "합성시 가상구" });
    assert.equal(validateNewCustomer({ name: "김하늘", birthdate: "2000-02-29" }).ok, true);
  });

  it("없는 날짜나 다른 형식은 BIRTHDATE_INVALID", () => {
    for (const bad of ["1990-02-30", "2001-02-29", "1990-13-01", "19900228", "1990/02/28", "90-02-28"]) {
      assert.deepEqual(validateNewCustomer({ name: "김하늘", birthdate: bad }), {
        ok: false, errors: [{ field: "birthdate", code: "BIRTHDATE_INVALID" }],
      }, bad);
    }
  });

  it("빈 값은 없음으로 본다", () => {
    const r = validateNewCustomer({ name: "김하늘", birthdate: "  ", address: "" });
    assert.deepEqual(r.ok && [r.value.birthdate, r.value.address], [null, null]);
  });

  it("수정: 들어온 필드만 바꾸고 null은 지운다", () => {
    const current = { name: "김하늘", phone: null, memo: null, birthdate: "1990-02-28", address: "합성시" };
    const patch = validateCustomerPatch({ birthdate: null, address: "가상시" });
    assert.ok(patch.ok);
    assert.deepEqual(applyPatch(current, patch.value), { ...current, birthdate: null, address: "가상시", neighborhood: null });
    assert.deepEqual(validateCustomerPatch({ birthdate: "1990-02-30" }), {
      ok: false, errors: [{ field: "birthdate", code: "BIRTHDATE_INVALID" }],
    });
  });

  it("예전 값(생년월일·거주지 없음)에 수정해도 기존 필드는 그대로", () => {
    const legacy = { name: "김하늘", phone: "01000000000", memo: "합성 메모" };
    assert.deepEqual(applyPatch(legacy, { name: "김하늘2" }), { ...legacy, name: "김하늘2", birthdate: null, address: null, neighborhood: null });
  });
});

describe("비활성화·재활성화 (AC-CRM-4, 결정 R30·S4)", () => {
  const at = new Date("2026-11-20T01:00:00Z");

  it("삭제는 비활성화 — 시각을 남긴다", () => {
    assert.deepEqual(changeActive({ active: true, deactivatedAt: null }, false, at), {
      ok: true, value: { active: false, deactivatedAt: at },
    });
  });

  it("재활성화하면 시각을 비운다", () => {
    assert.deepEqual(changeActive({ active: false, deactivatedAt: at }, true, at), {
      ok: true, value: { active: true, deactivatedAt: null },
    });
  });

  it("같은 상태로 바꾸는 것은 변경이 아니다", () => {
    assert.deepEqual(changeActive({ active: true, deactivatedAt: null }, true, at), { ok: false, error: "NO_CHANGE" });
    assert.deepEqual(changeActive({ active: false, deactivatedAt: at }, false, at), { ok: false, error: "NO_CHANGE" });
  });
});

describe("이력: 새 필드도 변경으로 남는다(DB 트리거로 바뀌기 전까지)", async () => {
  const { customerCreated, customerUpdated } = await import("../src/history.ts");
  const ctx = { actor: "owner" as const, source: "web" as const, now: new Date("2026-11-20T01:00:00Z") };
  it("생성·수정 이력에 생년월일·거주지가 포함된다", () => {
    const before = { name: "김하늘", phone: null, memo: null, birthdate: "1990-02-28", address: null, neighborhood: null };
    const created = customerCreated(before, ctx);
    assert.ok(created.ok);
    assert.deepEqual(created.event.changes.map((c) => c.field), ["name", "birthdate"]);
    const updated = customerUpdated(before, { ...before, address: "합성시" }, ctx);
    assert.ok(updated.ok && updated.event);
    assert.deepEqual(updated.event.changes, [{ field: "address", from: null, to: "합성시" }]);
  });
});

// rev.3.1 §4.1(BEA-227): 동네 칸, 1번호 1고객(서버·DB가 막음), 유선번호는 "문자 수신 불가" 표시용 종류.
describe("rev.3.1: 동네·번호 종류", () => {
  it("동네는 앞뒤 공백만 정리하고 빈 값은 null, 수정에서도 같다", () => {
    const r = validateNewCustomer({ name: "김하늘", neighborhood: "  합성동 " });
    assert.equal(r.ok && r.value.neighborhood, "합성동");
    const p = validateCustomerPatch({ neighborhood: "  " });
    assert.deepEqual(p, { ok: true, value: { neighborhood: null } });
    const current = { name: "김하늘", phone: null, memo: null, neighborhood: "합성동" };
    assert.equal(applyPatch(current, {}).neighborhood, "합성동", "보내지 않으면 그대로");
  });

  it("저장된 번호의 종류: 휴대폰 mobile, 유선·인터넷전화 landline, 없거나 알 수 없으면 null", () => {
    assert.equal(phoneKindOf("01000000001"), "mobile");
    assert.equal(phoneKindOf("0212345678"), "landline");
    assert.equal(phoneKindOf("07012345678"), "landline");
    assert.equal(phoneKindOf(null), null);
    assert.equal(phoneKindOf("1588"), null);
  });
});
