import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  type ExistingCustomers,
  type ImportPlan,
  MAX_IMPORT_ROWS,
  parseCsv,
  planImport,
  similarKey,
} from "../src/import.ts";

// S7 CSV 장부 가져오기 엔진(rev.3.1 §9, 설계 .private 2026-11-30 D1~D10). 합성 데이터만 — 번호는 0000 자리, 이름은 가명.

const HEADER = "이름,전화번호,선불잔액,횟수권명,잔여횟수,기록사항,생년월일,거주동네";
const none: ExistingCustomers = { phones: new Set(), similar: new Set() };

function plan(rows: string[], existing: ExistingCustomers = none, header = HEADER): ImportPlan {
  const result = planImport([header, ...rows].join("\n"), existing);
  if (!result.ok) assert.fail(`CSV_INVALID ${JSON.stringify(result.error)}`);
  return result.plan;
}
const row = (p: ImportPlan, line: number) => {
  const found = p.report.rows.find((r) => r.line === line);
  assert.ok(found, `line ${line}`);
  return found;
};
const codes = (p: ImportPlan, line: number) => row(p, line).issues.map((i) => i.code);

describe("parseCsv — 따옴표 규칙", () => {
  it("따옴표 안의 쉼표·줄바꿈·겹따옴표, BOM, CRLF", () => {
    const parsed = parseCsv('﻿이름,기록사항\r\n"김하늘","민감성, ""진정"" 원함\n두 줄"\r\n박지민,😀\r\n');
    assert.ok(parsed.ok);
    assert.deepEqual(parsed.records, [
      { line: 1, cells: ["이름", "기록사항"] },
      { line: 2, cells: ["김하늘", '민감성, "진정" 원함\n두 줄'] },
      { line: 4, cells: ["박지민", "😀"] },
    ]);
  });
  it("닫는 따옴표 뒤에 글자가 붙은 칸은 badCells로 표시(값을 조용히 이어 붙여 믿지 않음), 공백은 버림", () => {
    const parsed = parseCsv('이름,선불잔액\n고객A,"30000"0\n"고객"B,1000\n고객C,"2000" \n');
    assert.ok(parsed.ok);
    assert.deepEqual(parsed.records.slice(1), [
      { line: 2, cells: ["고객A", "300000"], badCells: [1] },
      { line: 3, cells: ["고객B", "1000"], badCells: [0] },
      { line: 4, cells: ["고객C", "2000"] },
    ]);
  });
  it("닫히지 않은 따옴표는 시작 줄과 함께 실패", () => {
    assert.deepEqual(parseCsv('이름\n김하늘\n"박지민\n'), { ok: false, error: { reason: "UNCLOSED_QUOTE", line: 3 } });
  });
});

describe("planImport — 파일 단위 오류(CSV_INVALID)", () => {
  const fail = (content: string) => {
    const r = planImport(content, none);
    assert.equal(r.ok, false);
    return r.ok ? undefined : r.error;
  };
  it("빈 파일·공백뿐", () => {
    assert.deepEqual(fail(""), { reason: "EMPTY_FILE" });
    assert.deepEqual(fail(" \n\n"), { reason: "EMPTY_FILE" });
  });
  it("이름 칸 없음", () => assert.deepEqual(fail("전화번호\n01000000001"), { reason: "NAME_COLUMN_MISSING" }));
  it("닫는 따옴표 뒤 글자가 붙은 머리글은 열을 매핑하기 전에 파일 오류", () => {
    assert.deepEqual(fail('\n이름,"선불잔"액\n가나다,30000\n'), { reason: "HEADER_QUOTE_INVALID", line: 2 });
    assert.equal(planImport('이름,"선불잔액" \n가나다,30000\n', none).ok, true);
  });
  it("지원 칸 머리글이 두 번", () => assert.deepEqual(fail("이름, 이름 \n김하늘,김하늘"), { reason: "DUPLICATE_COLUMN", column: "이름" }));
  it(`데이터 ${MAX_IMPORT_ROWS}행까지, 넘으면 TOO_MANY_ROWS(빈 줄은 세지 않음)`, () => {
    const rows = Array.from({ length: MAX_IMPORT_ROWS }, (_, i) => `고객${i}`);
    assert.equal(planImport(["이름", ...rows, "", ""].join("\n"), none).ok, true);
    assert.deepEqual(fail(["이름", ...rows, "하나 더"].join("\n")), { reason: "TOO_MANY_ROWS", maxRows: MAX_IMPORT_ROWS });
  });
});

describe("planImport — 머리글", () => {
  it("지원하지 않는 칸은 무시하고 알려 줌, 머리글 앞뒤 공백 무시, 칸 순서 자유", () => {
    const p = plan(["01000000001,김하늘,메모용"], none, " 전화번호 ,이름 ,비고");
    assert.deepEqual(p.report.ignoredColumns, ["비고"]);
    assert.equal(p.customers[0].values.name, "김하늘");
    assert.equal(p.customers[0].values.phone, "01000000001");
  });
});

describe("planImport — 한 행 검사", () => {
  it("모든 칸이 들어간 정상 행 → 고객 1 + 기록 + 선불 + 횟수권", () => {
    const p = plan(['김하늘,010-0000-0001,"30,000원",윤곽 10회권,3회,민감성 피부,1990.3.5,합성동']);
    assert.deepEqual(row(p, 2), { line: 2, status: "created", name: "김하늘", issues: [] });
    assert.deepEqual(p.customers, [{
      line: 2, lines: [2],
      values: { name: "김하늘", phone: "01000000001", memo: null, birthdate: "1990-03-05", address: null, neighborhood: "합성동" },
      notes: ["민감성 피부"], prepaidBalance: 30000, passes: [{ name: "윤곽 10회권", remaining: 3 }],
    }]);
    assert.deepEqual(p.report.totals, {
      rows: 1, customersCreated: 1, rowsMerged: 0, rowsSkippedExisting: 0, rowsWithErrors: 0, rowsWithWarnings: 0,
      passesCreated: 1, openingBalances: 2,
    });
  });

  it("빈 줄은 무시, 이름 없으면 NAME_REQUIRED", () => {
    const p = plan(["", ",01000000001", " , , "]);
    assert.equal(p.report.totals.rows, 1);
    assert.deepEqual(row(p, 3).issues, [{ code: "NAME_REQUIRED", severity: "error", column: "이름" }]);
    assert.equal(row(p, 3).name, null);
    assert.equal(p.customers.length, 0);
  });

  it("칸마다 오류를 모두 모음(번호·생년월일·잔액·횟수)", () => {
    const p = plan(["김하늘,010-0000-000o,3만원,윤곽,abc,,900305,"]);
    assert.equal(row(p, 2).status, "error");
    assert.deepEqual(codes(p, 2), ["PHONE_INVALID", "BIRTHDATE_INVALID", "BALANCE_INVALID", "SESSIONS_INVALID"]);
  });

  it("생년월일은 YYYY-MM-DD · YYYY.M.D · YYYY/M/D · '1990. 3. 5.'만, 없는 날짜는 오류(D5)", () => {
    const birth = (text: string) => plan([`김하늘,,,,,,${text},`]).customers[0]?.values.birthdate;
    assert.equal(birth("1990-03-05"), "1990-03-05");
    assert.equal(birth("1990/3/5"), "1990-03-05");
    assert.equal(birth("1990. 3. 5."), "1990-03-05");
    assert.equal(birth("1990.02.30"), undefined);
    assert.equal(birth(""), null);
  });

  it("잔여횟수만 있으면 PASS_NAME_REQUIRED, 횟수권명만 있으면 SESSIONS_INVALID", () => {
    const p = plan(["김하늘,,,,3,,,", "박지민,,,윤곽,,,,"]);
    assert.deepEqual(row(p, 2).issues, [{ code: "PASS_NAME_REQUIRED", severity: "error", column: "횟수권명" }]);
    assert.deepEqual(row(p, 3).issues, [{ code: "SESSIONS_INVALID", severity: "error", column: "잔여횟수" }]);
  });

  it("잔액 0은 거래 없음, 음수(외상)는 부호 그대로(§9 ⑤)", () => {
    const p = plan(["김하늘,01000000001,0,윤곽,0,,,", "박지민,01000000002,-30000,윤곽,-1,,,"]);
    assert.deepEqual(p.customers.map((c) => [c.prepaidBalance, c.passes[0].remaining]), [[0, 0], [-30000, -1]]);
    assert.equal(p.report.totals.openingBalances, 2, "0은 세지 않는다");
  });

  it("쉼표는 세 자리 묶음만 — 잘못 묶이면 오류(#146 리뷰)", () => {
    const balance = (text: string) => plan([`김하늘,,${text},,,,,`]);
    assert.equal(balance('"30,000"').customers[0].prepaidBalance, 30000);
    assert.equal(balance('"1,234,567원"').customers[0].prepaidBalance, 1234567);
    assert.equal(balance('" -30,000 "').customers[0].prepaidBalance, -30000);
    for (const bad of ['"12,34"', '"1,2345"', '"30,00,0"', '"3 0"', '",300"']) {
      assert.deepEqual(codes(balance(bad), 2), ["BALANCE_INVALID"], bad);
    }
    assert.deepEqual(codes(plan(['김하늘,,,윤곽,"1,0회",,,']), 2), ["SESSIONS_INVALID"]);
  });

  it("지갑이 저장할 수 있는 범위(±2,147,483,647)만 — 미리 보기 통과 = 저장 통과(#146 리뷰)", () => {
    const p = plan([
      "김하늘,,2147483647원,윤곽,-2147483647회,,,",
      "박지민,,2147483648원,,,,,",
      "최유나,,,윤곽,-2147483648회,,,",
      "정다은,,99999999999999999999,,,,,",
    ]);
    assert.equal(row(p, 2).status, "created");
    assert.deepEqual(p.customers[0].passes, [{ name: "윤곽", remaining: -2147483647 }]);
    assert.deepEqual(codes(p, 3), ["BALANCE_INVALID"]);
    assert.deepEqual(codes(p, 4), ["SESSIONS_INVALID"]);
    assert.deepEqual(codes(p, 5), ["BALANCE_INVALID"]);
  });

  it("머리글보다 칸이 많으면 TOO_MANY_CELLS — 따옴표 없는 30,000이 30원으로 들어가지 않게(#146 리뷰)", () => {
    const p = plan(["고객A,30,000", '고객B,"30,000"', "고객C,30,,", "고객D,30,,000"], none, "이름,선불잔액");
    assert.deepEqual(row(p, 2).issues, [{ code: "TOO_MANY_CELLS", severity: "error" }]);
    assert.equal(row(p, 3).status, "created");
    assert.equal(row(p, 4).status, "created", "끝의 빈 칸은 엑셀이 붙이는 것이라 괜찮음");
    assert.deepEqual(codes(p, 5), ["TOO_MANY_CELLS"]);
    assert.deepEqual(p.customers.map((c) => [c.values.name, c.prepaidBalance]), [["고객B", 30000], ["고객C", 30]]);
  });

  it("\"30000\"0처럼 따옴표 뒤에 글자가 붙으면 그 줄은 QUOTE_INVALID 오류 — 300,000원으로 들어가지 않게(dev QA)", () => {
    const p = plan(["고객A,,\"30000\"0,,,,,", "\"고객\"B,,1000,,,,,", "고객C,,\"30,000\",,,,,"]);
    assert.deepEqual(row(p, 2).issues, [{ code: "QUOTE_INVALID", severity: "error", column: "선불잔액" }]);
    assert.deepEqual(row(p, 3).issues, [{ code: "QUOTE_INVALID", severity: "error", column: "이름" }]);
    assert.deepEqual(p.customers.map((c) => [c.values.name, c.prepaidBalance]), [["고객C", 30000]], "정상 따옴표 금액은 그대로");
  });

  it("같은 번호 줄 하나에 따옴표 오류가 있으면 그 번호 줄 전부 가져오지 않음", () => {
    const p = plan(["고객A,01000000001,\"30000\"0,윤곽,3,,,", "고객A,01000000001,,등관리,5,,,"]);
    assert.deepEqual(codes(p, 2), ["QUOTE_INVALID"]);
    assert.deepEqual(codes(p, 3), ["RELATED_ROW_ERROR"]);
    assert.equal(p.customers.length, 0);
  });

  it("번호 없음 → PHONE_MISSING 경고(등록은 됨), 유선 → LANDLINE 경고", () => {
    const p = plan(["김하늘,,,,,,,", "박지민,02-000-0001,,,,,,"]);
    assert.deepEqual(row(p, 2).issues, [{ code: "PHONE_MISSING", severity: "warning", column: "전화번호" }]);
    assert.deepEqual(row(p, 3).issues, [{ code: "LANDLINE", severity: "warning", column: "전화번호" }]);
    assert.equal(p.report.totals.customersCreated, 2);
    assert.equal(p.report.totals.rowsWithWarnings, 2);
  });
});

describe("planImport — 같은 번호 묶기(엣지 ①②, 설계 D1)", () => {
  it("다른 횟수권명 3행 → 고객 1 + 횟수권 3, 선불은 1번만, 표기가 달라도 같은 번호", () => {
    const p = plan([
      "김하늘,010-0000-0001,30000,윤곽,3,첫 기록,,",
      "김하늘,010 0000 0001,30000,등관리,5,둘째 기록,,",
      "김하늘,+82 10-0000-0001,,리프팅,1,첫 기록,,",
    ]);
    assert.deepEqual(p.report.rows.map((r) => r.status), ["created", "merged", "merged"]);
    assert.equal(p.customers.length, 1);
    assert.equal(p.customers[0].prepaidBalance, 30000);
    assert.deepEqual(p.customers[0].lines, [2, 3, 4]);
    assert.deepEqual(p.customers[0].passes.map((x) => x.name), ["윤곽", "등관리", "리프팅"]);
    assert.deepEqual(p.customers[0].notes, ["첫 기록", "둘째 기록"], "같은 기록은 한 번");
    assert.deepEqual(p.report.totals, {
      rows: 3, customersCreated: 1, rowsMerged: 2, rowsSkippedExisting: 0, rowsWithErrors: 0, rowsWithWarnings: 0,
      passesCreated: 3, openingBalances: 4,
    });
  });

  it("기본 칸이 다르면 그 번호의 행 전부 MERGE_CONFLICT", () => {
    const p = plan(["김하늘,01000000001,30000,윤곽,3,,,", "김하늘,01000000001,20000,등관리,5,,,", "박지민,01000000002,,,,,,"]);
    assert.deepEqual(row(p, 2).issues, [{ code: "MERGE_CONFLICT", severity: "error", column: "선불잔액", relatedLines: [3] }]);
    assert.deepEqual(row(p, 3).issues, [{ code: "MERGE_CONFLICT", severity: "error", column: "선불잔액", relatedLines: [2] }]);
    assert.equal(row(p, 4).status, "created", "다른 번호는 영향 없음(D8)");
    assert.deepEqual(p.customers.map((c) => c.values.name), ["박지민"]);
  });

  it("같은 횟수권명 반복이면 전부 DUPLICATE_PASS(합산·덮어쓰기 금지)", () => {
    const p = plan(["김하늘,01000000001,,윤곽,3,,,", "김하늘,01000000001,,윤곽,2,,,"]);
    assert.deepEqual(codes(p, 2), ["DUPLICATE_PASS"]);
    assert.deepEqual(row(p, 3).issues, [{ code: "DUPLICATE_PASS", severity: "error", column: "횟수권명", relatedLines: [2] }]);
    assert.equal(p.customers.length, 0);
  });

  it("묶인 행 하나에 오류가 있으면 나머지는 RELATED_ROW_ERROR", () => {
    const p = plan(["김하늘,01000000001,,윤곽,3,,,", "김하늘,01000000001,,등관리,abc,,,"]);
    assert.deepEqual(row(p, 2).issues, [{ code: "RELATED_ROW_ERROR", severity: "error", relatedLines: [3] }]);
    assert.deepEqual(codes(p, 3), ["SESSIONS_INVALID"]);
    assert.equal(p.customers.length, 0);
    assert.equal(p.report.totals.rowsWithErrors, 2);
  });
});

describe("planImport — 매장에 이미 있는 고객(엣지 ③④)", () => {
  it("이미 있는 번호(숨김 포함)는 그 번호의 행 전부 건너뜀", () => {
    const existing = { phones: new Set(["01000000001"]), similar: new Set<string>() };
    const p = plan(["김하늘,010-0000-0001,30000,윤곽,3,,,", "김하늘,01000000001,30000,등관리,5,,,"], existing);
    assert.deepEqual(p.report.rows.map((r) => r.status), ["skipped_existing", "skipped_existing"]);
    assert.deepEqual(row(p, 2).issues, [{ code: "PHONE_EXISTS", severity: "skip", column: "전화번호" }]);
    assert.equal(p.customers.length, 0);
    assert.equal(p.report.totals.rowsSkippedExisting, 2);
  });

  it("행 자체 오류가 있으면 건너뜀보다 오류", () => {
    const existing = { phones: new Set(["01000000001"]), similar: new Set<string>() };
    assert.equal(row(plan(["김하늘,01000000001,abc,,,,,"], existing), 2).status, "error");
  });

  it("같은 이름 + 같은 선불 잔액 고객이 있으면 EXISTING_SIMILAR 경고, 등록은 됨", () => {
    const existing = { phones: new Set<string>(), similar: new Set([similarKey("김 하늘", 30000), similarKey("박지민", 0)]) };
    const p = plan(["김하늘,01000000001,30000,,,,,", "박지민,01000000002,,,,,,", "최유나,01000000003,30000,,,,,"], existing);
    assert.deepEqual(codes(p, 2), ["EXISTING_SIMILAR"]);
    assert.deepEqual(codes(p, 3), ["EXISTING_SIMILAR"], "잔액 칸이 비면 0으로 비교");
    assert.deepEqual(codes(p, 4), []);
    assert.equal(p.customers.length, 3);
  });
});

describe("planImport — 번호 없는 연속 행(엣지 ③, 설계 D2)", () => {
  it("같은 이름·기본 칸 + 다른 횟수권명이 이어지면 둘 다 SAME_PERSON_SUSPECTED, 합치지 않고 따로 등록", () => {
    const p = plan(["김하늘,,10000,윤곽,3,,,", "김하늘,,10000,등관리,5,,,", "김하늘,,20000,리프팅,1,,,"]);
    assert.deepEqual(row(p, 2).issues, [
      { code: "PHONE_MISSING", severity: "warning", column: "전화번호" },
      { code: "SAME_PERSON_SUSPECTED", severity: "warning", relatedLines: [3] },
    ]);
    assert.deepEqual(codes(p, 3), ["PHONE_MISSING", "SAME_PERSON_SUSPECTED"]);
    assert.deepEqual(codes(p, 4), ["PHONE_MISSING"], "기본 칸(선불)이 다르면 제안 안 함");
    assert.equal(p.customers.length, 3);
  });

  it("사이에 다른 행이 끼면 연속이 아님", () => {
    const p = plan(["김하늘,,,윤곽,3,,,", "박지민,01000000002,,,,,,", "김하늘,,,등관리,5,,,"]);
    assert.deepEqual(codes(p, 2), ["PHONE_MISSING"]);
  });
});

describe("planImport — 개인정보", () => {
  it("저장용 리포트(storedReport)에는 이름이 없다(설계 D10)", () => {
    const p = plan(["김하늘,01000000001,,,,,,"]);
    assert.equal(p.report.rows[0].name, "김하늘");
    assert.equal(JSON.stringify(p.storedReport).includes("김하늘"), false);
    assert.equal(p.storedReport.rows[0].name, null);
  });
});
