// BEA-166(매장 정보와 휴무)·BEA-167(메뉴와 담당자)의 입력 검사 — 명세 3 기능 2A-1.1~2A-1.4, 명세 2 §2.3.
// 영업시간 형식은 booking.ts(BEA-177)가 읽는 BusinessHours와 같다. 합성 데이터만 쓴다.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { fromDayList, toDayList, validateBusinessHours, validateClosure, validateMenu, validateShopInfo, validateStaff } from "../src/shop-settings.ts";

describe("영업시간", () => {
  it("요일(1=월 … 7=일)별 구간을 시작 순으로 정리해 돌려준다", () => {
    assert.deepEqual(
      validateBusinessHours({ 2: [{ open: "14:00", close: "19:00" }, { open: "10:00", close: "13:00" }], 6: [{ open: "10:00", close: "24:00" }] }),
      { ok: true, value: { 2: [{ open: "10:00", close: "13:00" }, { open: "14:00", close: "19:00" }], 6: [{ open: "10:00", close: "24:00" }] } },
    );
  });

  it("넣지 않음(null)은 그대로 null — 영업시간 검사를 하지 않는 매장", () => {
    assert.deepEqual(validateBusinessHours(null), { ok: true, value: null });
  });

  it("빈 요일 목록은 키를 뺀다(그 요일은 영업하지 않음)", () => {
    assert.deepEqual(validateBusinessHours({ 1: [], 2: [{ open: "10:00", close: "19:00" }] }), {
      ok: true, value: { 2: [{ open: "10:00", close: "19:00" }] },
    });
  });

  it("잘못된 요일·시각·순서·겹침은 오류 위치와 함께 거부", () => {
    const cases: [unknown, string][] = [
      [{ 0: [{ open: "10:00", close: "19:00" }] }, "INVALID_WEEKDAY"],
      [{ 8: [{ open: "10:00", close: "19:00" }] }, "INVALID_WEEKDAY"],
      [{ 1: [{ open: "9:00", close: "19:00" }] }, "INVALID_TIME"],
      [{ 1: [{ open: "10:00", close: "24:30" }] }, "INVALID_TIME"],
      [{ 1: [{ open: "10:60", close: "19:00" }] }, "INVALID_TIME"],
      [{ 1: [{ open: "19:00", close: "10:00" }] }, "OPEN_NOT_BEFORE_CLOSE"],
      [{ 1: [{ open: "10:00", close: "10:00" }] }, "OPEN_NOT_BEFORE_CLOSE"],
      [{ 1: [{ open: "10:00", close: "14:00" }, { open: "13:00", close: "19:00" }] }, "WINDOWS_OVERLAP"],
      ["10:00-19:00", "INVALID_SHAPE"],
      [{ 1: "10:00" }, "INVALID_SHAPE"],
    ];
    for (const [input, code] of cases) {
      const r = validateBusinessHours(input);
      assert.equal(r.ok, false, JSON.stringify(input));
      assert.equal(!r.ok && r.error.code, code, JSON.stringify(input));
    }
  });

  it("요일 키는 1~7 한 글자만 — \"01\"·\" 1\"·\"1.0\"은 거부(같은 요일 키가 덮어쓰지 않게)", () => {
    for (const key of ["01", " 1", "1.0", "1e0"]) {
      const r = validateBusinessHours({ [key]: [{ open: "10:00", close: "19:00" }] });
      assert.equal(!r.ok && r.error.code, "INVALID_WEEKDAY", key);
    }
  });

  it("맞닿는 구간(13:00까지, 13:00부터)은 겹침이 아니다", () => {
    assert.equal(validateBusinessHours({ 1: [{ open: "10:00", close: "13:00" }, { open: "13:00", close: "19:00" }] }).ok, true);
  });
});

describe("휴무·휴가", () => {
  it("매주 요일 휴무", () => {
    assert.deepEqual(validateClosure({ kind: "weekly", weekday: 7 }), { ok: true, value: { kind: "weekly", weekday: 7 } });
    assert.equal(validateClosure({ kind: "weekly", weekday: 0 }).ok, false);
  });

  it("날짜 구간(공휴일·휴가) — 하루면 시작과 끝이 같다", () => {
    assert.deepEqual(validateClosure({ kind: "vacation", startDate: "2026-12-24", endDate: "2026-12-26" }), {
      ok: true, value: { kind: "vacation", startDate: "2026-12-24", endDate: "2026-12-26" },
    });
    assert.equal(validateClosure({ kind: "holiday", startDate: "2026-12-25", endDate: "2026-12-25" }).ok, true);
  });

  it("끝이 시작보다 앞이거나 없는 날짜, 모르는 종류는 거부", () => {
    const bad: [unknown, string][] = [
      [{ kind: "vacation", startDate: "2026-12-26", endDate: "2026-12-24" }, "START_AFTER_END"],
      [{ kind: "holiday", startDate: "2026-02-30", endDate: "2026-02-30" }, "INVALID_DATE"],
      [{ kind: "holiday", startDate: "2026/12/25", endDate: "2026-12-25" }, "INVALID_DATE"],
      [{ kind: "monthly", weekday: 1 }, "INVALID_SHAPE"],
      [{ kind: "weekly" }, "INVALID_WEEKDAY"],
    ];
    for (const [input, code] of bad) {
      const r = validateClosure(input);
      assert.equal(!r.ok && r.error.code, code, JSON.stringify(input));
    }
  });
});

describe("메뉴와 담당자", () => {
  it("메뉴: 이름 필수, 기본 시술 5~600분·기본 정리 0~180분 정수(비울 수 있음), 가격은 0 이상 정수(생략 = 0)", () => {
    assert.deepEqual(validateMenu({ name: "  합성 관리 A ", defaultDurationMin: 60, defaultCleanupMin: 10, defaultPrice: 50000 }), {
      ok: true, value: { name: "합성 관리 A", defaultDurationMin: 60, defaultCleanupMin: 10, defaultPrice: 50000, defaultPrepMin: 10 },
    });
    assert.deepEqual(validateMenu({ name: "합성 관리 B" }), {
      ok: true, value: { name: "합성 관리 B", defaultDurationMin: null, defaultCleanupMin: null, defaultPrice: 0, defaultPrepMin: null },
    });
    for (const defaultPrice of [-1, 1.5, Number.NaN, 2_147_483_648]) {
      assert.deepEqual(validateMenu({ name: "합성", defaultPrice }), { ok: false, errors: [{ field: "defaultPrice", code: "INVALID_PRICE" }] });
    }
  });

  it("S3 전환: 옛 이름 defaultPrepMin도 정리 시간으로 받고, 새 이름과 함께 보내면 DUPLICATE_FIELD", () => {
    assert.deepEqual(validateMenu({ name: "합성", defaultPrepMin: 0 }), {
      ok: true, value: { name: "합성", defaultDurationMin: null, defaultCleanupMin: 0, defaultPrice: 0, defaultPrepMin: 0 },
    });
    assert.deepEqual(validateMenu({ name: "합성", defaultCleanupMin: 5, defaultPrepMin: 5 }).ok, false);
    assert.deepEqual(validateMenu({ name: "합성", defaultCleanupMin: 181 }), {
      ok: false, errors: [{ field: "defaultCleanupMin", code: "INVALID_MINUTES" }],
    });
  });

  it("메뉴 오류는 필드별로 모두 모은다", () => {
    assert.deepEqual(validateMenu({ name: " ", defaultDurationMin: 0, defaultPrepMin: -5 }), {
      ok: false,
      errors: [
        { field: "name", code: "NAME_REQUIRED" },
        { field: "defaultDurationMin", code: "INVALID_MINUTES" },
        { field: "defaultPrepMin", code: "INVALID_MINUTES" },
      ],
    });
    assert.equal(validateMenu({ name: "합성", defaultDurationMin: 30.5 }).ok, false);
    // rev.3.1 범위 경계(DB CHECK 015와 같음): 시술 5~600, 정리 0~180. 기본 시간은 비울 수 있다.
    assert.equal(validateMenu({ name: "합성", defaultDurationMin: 5, defaultPrepMin: 180 }).ok, true);
    assert.equal(validateMenu({ name: "합성", defaultDurationMin: 600, defaultPrepMin: 0 }).ok, true);
    assert.deepEqual(validateMenu({ name: "합성", defaultDurationMin: 4, defaultPrepMin: 181 }), {
      ok: false,
      errors: [
        { field: "defaultDurationMin", code: "INVALID_MINUTES" },
        { field: "defaultPrepMin", code: "INVALID_MINUTES" },
      ],
    });
    assert.equal(validateMenu({ name: "합성", defaultDurationMin: 601 }).ok, false);
  });

  it("이름이 문자열이 아니어도 예외 없이 NAME_REQUIRED", () => {
    for (const name of [undefined, null, 1, {}]) {
      assert.deepEqual(validateStaff({ name } as never), { ok: false, errors: [{ field: "name", code: "NAME_REQUIRED" }] });
      assert.equal(validateMenu({ name } as never).ok, false);
    }
  });

  it("담당자: 이름 필수(원장 자신도 담당자로 등록 가능)", () => {
    assert.deepEqual(validateStaff({ name: " 원장 " }), { ok: true, value: { name: "원장" } });
    assert.deepEqual(validateStaff({ name: "" }), { ok: false, errors: [{ field: "name", code: "NAME_REQUIRED" }] });
  });
});

describe("매장 안내 정보(환불 정책·링크·위치)", () => {
  const empty = { refundPolicy: null, naverPlaceUrl: null, instagramUrl: null, landingUrl: null, locationText: null };

  it("5칸을 정리해 돌려준다 — 앞뒤 공백 제거, 여러 줄 글은 그대로", () => {
    assert.deepEqual(
      validateShopInfo({ ...empty, refundPolicy: "  당일 취소 불가\n하루 전 취소 가능 ", naverPlaceUrl: "https://example.com/place/1", locationText: "합성시 합성로 1" }),
      { ok: true, value: { ...empty, refundPolicy: "당일 취소 불가\n하루 전 취소 가능", naverPlaceUrl: "https://example.com/place/1", locationText: "합성시 합성로 1" } },
    );
  });

  it("빈 글·공백만은 비우기(null)", () => {
    assert.deepEqual(validateShopInfo({ ...empty, refundPolicy: "   ", landingUrl: "" }), { ok: true, value: empty });
  });

  it("링크는 http·https만 — javascript:·ftp·공백 섞인 주소는 거부", () => {
    const result = validateShopInfo({ ...empty, naverPlaceUrl: "javascript:alert(1)", instagramUrl: "ftp://example.com", landingUrl: "https://exa mple.com" });
    assert.deepEqual(result, { ok: false, errors: [
      { field: "naverPlaceUrl", code: "INVALID_URL" }, { field: "instagramUrl", code: "INVALID_URL" }, { field: "landingUrl", code: "INVALID_URL" },
    ] });
  });

  it("빠진 칸·글이 아닌 값은 거부 — 5칸 모두 보내야 한다(통째로 저장)", () => {
    const result = validateShopInfo({ refundPolicy: 3, naverPlaceUrl: null, instagramUrl: null, landingUrl: null });
    assert.deepEqual(result, { ok: false, errors: [{ field: "refundPolicy", code: "INVALID_TEXT" }, { field: "locationText", code: "INVALID_TEXT" }] });
  });
});

describe("영업시간 요일 배열 ↔ 요일 키 객체", () => {
  it("toDayList: 영업하는 요일만 월요일부터, 빈 객체는 빈 배열, null은 null", () => {
    const w = [{ open: "10:00", close: "19:00" }];
    assert.deepEqual(toDayList({ 6: w, 1: w }), [{ weekday: 1, windows: w }, { weekday: 6, windows: w }]);
    assert.deepEqual(toDayList({}), []);
    assert.equal(toDayList(null), null);
  });

  it("fromDayList: 요일 키 객체로 바꾸고, 모양·요일이 틀리거나 같은 요일이 두 번이면 거절한다", () => {
    const w = [{ open: "10:00", close: "19:00" }];
    assert.deepEqual(fromDayList([{ weekday: 2, windows: w }]), { ok: true, value: { 2: w } });
    assert.deepEqual(fromDayList(["x"]), { ok: false, error: { code: "INVALID_SHAPE" } });
    assert.deepEqual(fromDayList([{ weekday: 8, windows: w }]), { ok: false, error: { code: "INVALID_WEEKDAY" } });
    assert.deepEqual(fromDayList([{ weekday: 2, windows: w }, { weekday: 2, windows: w }]), { ok: false, error: { code: "INVALID_WEEKDAY", at: "2" } });
  });
});
