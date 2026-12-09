import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { MAX_TARGET_CANDIDATES, matchTargetAppointment, type CustomerAppointment } from "../src/target-match.ts";

const TZ = "Asia/Seoul";
const now = new Date("2026-12-09T05:20:00Z"); // 서울 12/09(수) 14:20
const appt = (id: string, iso: string, status = "scheduled"): CustomerAppointment => ({ id, version: 1, startAt: new Date(iso), status });
const ids = (m: ReturnType<typeof matchTargetAppointment>) =>
  m.kind === "one" ? [m.appointment.id] : m.kind === "many" ? m.candidates.map((a) => a.id) : [];

describe("변경·취소 대상 예약 찾기 (A6 G1)", () => {
  const list = [
    appt("fri15", "2026-12-11T06:00:00Z"), // 12/11 15:00
    appt("fri18", "2026-12-11T09:00:00Z"), // 12/11 18:00
    appt("tue16", "2026-12-15T07:00:00Z"), // 12/15 16:00
  ];

  it("날짜·시각이 맞는 예약 하나를 고른다", () => {
    const m = matchTargetAppointment(list, { date: "2026-12-11", time: "15:00" }, now, TZ);
    assert.equal(m.kind, "one");
    assert.deepEqual(ids(m), ["fri15"]);
  });

  it("날짜만 말했고 그날 예약이 둘이면 여럿(시간순)", () => {
    const m = matchTargetAppointment(list, { date: "2026-12-11", time: null }, now, TZ);
    assert.equal(m.kind, "many");
    assert.deepEqual(ids(m), ["fri15", "fri18"]);
  });

  it("시각만 말해도 맞는 게 하나면 그 예약", () => {
    assert.deepEqual(ids(matchTargetAppointment(list, { date: null, time: "16:00" }, now, TZ)), ["tue16"]);
  });

  it("단서와 맞는 예약이 없으면 다른 예약으로 넘겨짚지 않는다", () => {
    assert.equal(matchTargetAppointment(list, { date: "2026-12-11", time: "15:30" }, now, TZ).kind, "none");
  });

  it("단서가 없으면 앞으로 예약 전부가 후보다 — 하나뿐이면 그 예약", () => {
    assert.equal(matchTargetAppointment(list, { date: null, time: null }, now, TZ).kind, "many");
    assert.deepEqual(ids(matchTargetAppointment([list[2]], { date: null, time: null }, now, TZ)), ["tue16"]);
  });

  it("지난 예약·취소·되돌린·완료 예약은 대상이 아니다", () => {
    const others = [
      appt("past", "2026-12-09T05:00:00Z"), // 오늘 14:00, 이미 지남
      appt("cancelled", "2026-12-11T06:00:00Z", "cancelled"),
      appt("voided", "2026-12-11T06:00:00Z", "voided"),
      appt("completed", "2026-12-11T06:00:00Z", "completed"),
    ];
    assert.equal(matchTargetAppointment(others, { date: null, time: null }, now, TZ).kind, "none");
    assert.equal(matchTargetAppointment(others, { date: "2026-12-09", time: "14:00" }, now, TZ).kind, "none");
  });

  it("날짜는 매장 시간대로 본다 — 서울 12/10 00:30 예약은 UTC로 12/09여도 12/10", () => {
    const late = [appt("midnight", "2026-12-09T15:30:00Z")];
    assert.deepEqual(ids(matchTargetAppointment(late, { date: "2026-12-10", time: "00:30" }, now, TZ)), ["midnight"]);
    assert.equal(matchTargetAppointment(late, { date: "2026-12-09", time: null }, now, TZ).kind, "none");
  });

  it(`후보는 가까운 순으로 최대 ${MAX_TARGET_CANDIDATES}개`, () => {
    const many = Array.from({ length: 7 }, (_, i) => appt(`d${i}`, `2026-12-${String(10 + i).padStart(2, "0")}T06:00:00Z`));
    const m = matchTargetAppointment([...many].reverse(), { date: null, time: "15:00" }, now, TZ);
    assert.deepEqual(ids(m), ["d0", "d1", "d2", "d3", "d4"]);
    assert.equal(m.kind === "many" && m.total, 7);
  });

  it("같은 시각 예약 둘(담당자 둘)은 들어온 순서와 상관없이 id순", () => {
    const twin = [appt("b", "2026-12-11T06:00:00Z"), appt("a", "2026-12-11T06:00:00Z")];
    assert.deepEqual(ids(matchTargetAppointment(twin, { date: "2026-12-11", time: "15:00" }, now, TZ)), ["a", "b"]);
    assert.deepEqual(ids(matchTargetAppointment([...twin].reverse(), { date: "2026-12-11", time: "15:00" }, now, TZ)), ["a", "b"]);
  });
});
