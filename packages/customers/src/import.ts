// S7 CSV 장부 가져오기 엔진 — rev.3.1 §9(지원 칸 8개·미리 보기·엣지 ①~⑤), 계약 imports.openapi.yaml. 외부 의존성 없는 순수 함수.
// 서버는 미리 보기와 가져오기에서 이 함수를 똑같이 불러 "미리 본 결과 = 실제 결과"가 되게 한다.
// - 고객 칸 검사는 웹 등록과 같은 validateNewCustomer(절대 규칙 4).
// - 매장에 이미 있는 번호·비슷한 고객은 서버가 매장 잠금 안에서 읽어 ExistingCustomers로 넘긴다(엣지 ③-2·④).
// - 쓰기는 하지 않는다: 결과는 리포트 + 만들 고객 목록(계획)이다.
import { normalizePassName, signedDeltaFor } from "@bv/wallet";
import { type CustomerValues, nameKey, normalizeName, normalizePhone, validateNewCustomer } from "./customer.ts";

export type ImportColumn = "이름" | "전화번호" | "선불잔액" | "횟수권명" | "잔여횟수" | "기록사항" | "생년월일" | "거주동네";
export const IMPORT_COLUMNS: readonly ImportColumn[] = ["이름", "전화번호", "선불잔액", "횟수권명", "잔여횟수", "기록사항", "생년월일", "거주동네"];

/** ASSUMPTION(설계 D6): 머리글을 뺀 데이터 행 2,000개까지(1인 매장 장부 규모, 한 트랜잭션 안). */
export const MAX_IMPORT_ROWS = 2000;

export type ImportIssueCode =
  | "NAME_REQUIRED" | "PHONE_INVALID" | "BIRTHDATE_INVALID" | "BALANCE_INVALID" | "SESSIONS_INVALID" | "PASS_NAME_REQUIRED"
  | "TOO_MANY_CELLS" | "QUOTE_INVALID" | "MERGE_CONFLICT" | "DUPLICATE_PASS" | "RELATED_ROW_ERROR"
  | "PHONE_EXISTS"
  | "PHONE_MISSING" | "SAME_PERSON_SUSPECTED" | "EXISTING_SIMILAR" | "LANDLINE";

export interface ImportIssue {
  code: ImportIssueCode;
  severity: "error" | "skip" | "warning";
  column?: ImportColumn;
  relatedLines?: number[];
}

export type ImportRowStatus = "created" | "merged" | "skipped_existing" | "error";

export interface ImportRow {
  line: number;
  status: ImportRowStatus;
  /** 화면 표시용. 저장용 리포트에서는 null(설계 D10). */
  name: string | null;
  issues: ImportIssue[];
}

export interface ImportTotals {
  rows: number;
  customersCreated: number;
  rowsMerged: number;
  rowsSkippedExisting: number;
  rowsWithErrors: number;
  rowsWithWarnings: number;
  passesCreated: number;
  /** 0이 아닌 선불잔액·잔여횟수 = opening_balance 거래 수(§9 ⑤). */
  openingBalances: number;
}

export interface ImportReport {
  totals: ImportTotals;
  rows: ImportRow[];
  ignoredColumns: string[];
}

/** 만들 고객 하나. 서버가 이 순서로 쓴다: 고객(csv_import) → 기록 → 선불 opening_balance → 횟수권 + 잔여 opening_balance. */
export interface PlannedCustomer {
  /** 첫 행(리포트의 created 행). */
  line: number;
  lines: number[];
  values: CustomerValues;
  /** 기록사항(같은 글은 한 번). */
  notes: string[];
  /** 선불잔액. null = 칸이 비었음(거래 없음), 0도 거래 없음. */
  prepaidBalance: number | null;
  passes: { name: string; remaining: number }[];
}

export interface ImportPlan {
  report: ImportReport;
  /** DB에 남길 리포트 — 줄 번호·상태·이유 코드만, 이름 없음(설계 D10). */
  storedReport: ImportReport;
  customers: PlannedCustomer[];
}

/** 서버가 매장에서 읽어 넘기는 값. phones = 활성·숨김 고객의 정규화된 번호, similar = similarKey(이름, 선불 잔액). */
export interface ExistingCustomers {
  phones: ReadonlySet<string>;
  similar: ReadonlySet<string>;
}

export type CsvInvalid =
  | { reason: "EMPTY_FILE" }
  | { reason: "NAME_COLUMN_MISSING" }
  | { reason: "DUPLICATE_COLUMN"; column: ImportColumn }
  | { reason: "UNCLOSED_QUOTE" | "HEADER_QUOTE_INVALID"; line: number }
  | { reason: "TOO_MANY_ROWS"; maxRows: number };

export type PlanResult = { ok: true; plan: ImportPlan } | { ok: false; error: CsvInvalid };

/** 같은 이름 + 같은 선불 잔액 비교 키(엣지 ③-2). 잔액이 없으면 0으로 본다. */
export function similarKey(name: string, prepaidBalance: number | null): string {
  return `${nameKey(name)}|${prepaidBalance ?? 0}`;
}

// ── CSV 읽기 ─────────────────────────────────────────────

export interface CsvRecord {
  /** 이 행이 시작한 파일 줄 번호(1부터). 따옴표 안 줄바꿈이 있으면 다음 행의 번호가 건너뛴다. */
  line: number;
  cells: string[];
  /** 닫는 따옴표 뒤에 글자가 더 붙은 칸 번호("30000"0). 값은 붙은 그대로지만 믿을 수 없어 행 오류로 본다. 없으면 생략. */
  badCells?: number[];
}

/**
 * 쉼표 구분 CSV(RFC 4180 따옴표 규칙). 따옴표 안의 쉼표·줄바꿈·겹따옴표("")를 읽고, BOM과 CRLF·CR·LF를 받는다.
 * 완전히 빈 줄은 행으로 만들지 않는다.
 */
export function parseCsv(content: string): { ok: true; records: CsvRecord[] } | { ok: false; error: { reason: "UNCLOSED_QUOTE"; line: number } } {
  const text = content.startsWith("﻿") ? content.slice(1) : content;
  const records: CsvRecord[] = [];
  let cells: string[] = [];
  let cell = "";
  let quoted = false;
  let quoteLine = 0;
  let touched = false; // 이 행에 글자·쉼표·따옴표가 있었나(빈 줄 구분)
  let afterQuote = false; // 이 칸의 닫는 따옴표 바로 뒤(쉼표·줄바꿈만 와야 함)
  let bad: number[] = [];
  let line = 1;
  let recordLine = 1;
  const endRecord = () => {
    cells.push(cell);
    if (touched) records.push({ line: recordLine, cells, ...(bad.length > 0 && { badCells: bad }) });
    cells = [];
    cell = "";
    touched = false;
    afterQuote = false;
    bad = [];
  };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          quoted = false;
          afterQuote = true;
        }
      } else {
        if (ch === "\n" || (ch === "\r" && text[i + 1] !== "\n")) line += 1;
        cell += ch;
      }
      continue;
    }
    if (afterQuote && ch !== "," && ch !== "\r" && ch !== "\n") {
      // #153 전 dev QA: "30000"0 이 300000원으로 들어갔다 — 닫는 따옴표 뒤 글자는 조용히 붙이지 않고 그 칸을 오류로 표시한다.
      // 따옴표 뒤 공백만은 흔한 실수라 버린다.
      if (ch !== " " && ch !== "\t" && !bad.includes(cells.length)) bad.push(cells.length);
      if (ch !== " " && ch !== "\t") cell += ch;
      continue;
    }
    if (ch === '"' && cell === "") {
      quoted = true;
      quoteLine = line;
      touched = true;
    } else if (ch === ",") {
      cells.push(cell);
      cell = "";
      touched = true;
      afterQuote = false;
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      endRecord();
      line += 1;
      recordLine = line;
    } else {
      cell += ch;
      touched = true;
    }
  }
  if (quoted) return { ok: false, error: { reason: "UNCLOSED_QUOTE", line: quoteLine } };
  endRecord();
  return { ok: true, records };
}

// ── 한 행 읽기 ─────────────────────────────────────────────

interface ParsedRow {
  line: number;
  name: string | null;
  issues: ImportIssue[];
  values: CustomerValues | null;
  /** 정규화된 번호(행에 다른 오류가 있어도 번호만 맞으면 채움 — 같은 번호 묶기용). */
  phone: string | null;
  note: string | null;
  prepaidBalance: number | null;
  pass: { name: string; remaining: number } | null;
}

const err = (code: ImportIssueCode, column?: ImportColumn): ImportIssue => ({ code, severity: "error", ...(column && { column }) });
const warn = (code: ImportIssueCode, column?: ImportColumn): ImportIssue => ({ code, severity: "warning", ...(column && { column }) });

/**
 * 정수 칸(선불잔액·잔여횟수). 쉼표는 세 자리 묶음(30,000)만, 끝의 단위(원·회)와 앞뒤 공백은 허용(#146 리뷰 — "12,34"가 1234로 들어가지 않게).
 * 값은 지갑이 opening_balance로 저장할 수 있는 범위여야 한다(같은 signedDeltaFor, 0은 거래 없음) — 미리 보기 통과 = 저장 통과.
 * 빈 칸 = null, 받을 수 없으면 undefined.
 */
function integerCell(raw: string, unit: string): number | null | undefined {
  const text = raw.normalize("NFKC").trim();
  if (text === "") return null;
  const m = new RegExp(`^([-+]?)\\s*(\\d{1,3}(?:,\\d{3})+|\\d+)\\s*(?:${unit})?$`, "u").exec(text);
  if (!m) return undefined;
  const value = Number(`${m[1]}${m[2].replaceAll(",", "")}`);
  if (value === 0) return 0;
  return signedDeltaFor("opening_balance", value) === null ? undefined : value;
}

/** 설계 D5: YYYY-MM-DD · YYYY.M.D · YYYY/M/D(점 뒤 공백, 끝 점 허용)를 YYYY-MM-DD로. 그 밖은 그대로 넘겨 validateNewCustomer가 거절한다. */
function birthdateCell(raw: string): string {
  const m = /^(\d{4})\s*[-./]\s*(\d{1,2})\s*[-./]\s*(\d{1,2})\s*\.?$/u.exec(raw.trim());
  return m ? `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}` : raw;
}

function readRow(line: number, get: (column: ImportColumn) => string, overflow: boolean, badQuotes: ImportColumn[]): ParsedRow {
  const issues: ImportIssue[] = [];
  // 닫는 따옴표 뒤에 글자가 붙은 칸("30000"0) — 값을 믿을 수 없어 그 줄을 가져오지 않는다.
  for (const column of badQuotes) issues.push(err("QUOTE_INVALID", column));
  // 머리글보다 칸이 많으면 따옴표 없는 쉼표 금액(고객,30,000) 등으로 칸이 밀린 것 — 조용히 버리지 않고 행 오류(#146 리뷰).
  if (overflow) issues.push(err("TOO_MANY_CELLS"));
  const name = normalizeName(get("이름"));
  const phoneRaw = get("전화번호");
  const checked = validateNewCustomer({
    name: get("이름"), phone: phoneRaw, birthdate: birthdateCell(get("생년월일")), neighborhood: get("거주동네"),
  });
  if (!checked.ok) {
    for (const e of checked.errors) {
      if (e.field === "name") issues.push(err("NAME_REQUIRED", "이름"));
      else if (e.field === "phone") issues.push(err("PHONE_INVALID", "전화번호"));
      else if (e.field === "birthdate") issues.push(err("BIRTHDATE_INVALID", "생년월일"));
    }
  }
  const prepaidBalance = integerCell(get("선불잔액"), "원");
  if (prepaidBalance === undefined) issues.push(err("BALANCE_INVALID", "선불잔액"));
  const passName = normalizePassName(get("횟수권명"));
  const remaining = integerCell(get("잔여횟수"), "회");
  if (remaining === undefined) issues.push(err("SESSIONS_INVALID", "잔여횟수"));
  else if (remaining !== null && passName === null) issues.push(err("PASS_NAME_REQUIRED", "횟수권명"));
  // ASSUMPTION: 횟수권명만 있고 잔여횟수가 비면 남은 횟수를 모르니 0으로 보지 않고 오류(해나 12/02).
  else if (remaining === null && passName !== null) issues.push(err("SESSIONS_INVALID", "잔여횟수"));

  const values = checked.ok && issues.length === 0 ? checked.value : null;
  const phone = phoneRaw.trim() === "" ? null : normalizePhone(phoneRaw);
  if (values && phone === null) issues.push(warn("PHONE_MISSING", "전화번호"));
  if (values && phone?.ok && phone.kind === "landline") issues.push(warn("LANDLINE", "전화번호"));
  const noteText = get("기록사항").normalize("NFC").trim();
  return {
    line, name, issues, values,
    phone: phone?.ok ? phone.phone : null,
    note: noteText === "" ? null : noteText,
    prepaidBalance: prepaidBalance ?? null,
    pass: passName !== null && typeof remaining === "number" ? { name: passName, remaining } : null,
  };
}

const hasError = (row: ParsedRow) => row.issues.some((i) => i.severity === "error");

// ── 계획 ─────────────────────────────────────────────

/** CSV 글자 → 리포트 + 만들 고객. 파일 자체가 읽을 수 없으면 CSV_INVALID. */
export function planImport(content: string, existing: ExistingCustomers): PlanResult {
  const parsed = parseCsv(content);
  if (!parsed.ok) return { ok: false, error: parsed.error };
  const records = parsed.records.filter((r) => r.cells.some((c) => c.trim() !== ""));
  if (records.length === 0) return { ok: false, error: { reason: "EMPTY_FILE" } };

  const [header, ...data] = records;
  if (header.badCells?.length) return { ok: false, error: { reason: "HEADER_QUOTE_INVALID", line: header.line } };
  const index = new Map<ImportColumn, number>();
  const ignoredColumns: string[] = [];
  for (const [i, raw] of header.cells.entries()) {
    const title = raw.normalize("NFC").trim();
    if (title === "") continue;
    if ((IMPORT_COLUMNS as readonly string[]).includes(title)) {
      const column = title as ImportColumn;
      if (index.has(column)) return { ok: false, error: { reason: "DUPLICATE_COLUMN", column } };
      index.set(column, i);
    } else if (!ignoredColumns.includes(title)) ignoredColumns.push(title);
  }
  if (!index.has("이름")) return { ok: false, error: { reason: "NAME_COLUMN_MISSING" } };
  if (data.length > MAX_IMPORT_ROWS) return { ok: false, error: { reason: "TOO_MANY_ROWS", maxRows: MAX_IMPORT_ROWS } };

  // 엑셀이 붙이는 끝의 빈 칸(고객,,,)은 넘침으로 보지 않는다.
  const rows = data.map((record) => readRow(record.line, (column) => {
    const i = index.get(column);
    return i === undefined ? "" : (record.cells[i] ?? "");
  }, record.cells.slice(header.cells.length).some((c) => c.trim() !== ""),
  (record.badCells ?? []).flatMap((i) => [...index].filter(([, at]) => at === i).map(([column]) => column))));
  const status = new Map<ParsedRow, ImportRowStatus>();
  const customers: PlannedCustomer[] = [];

  // 같은 번호끼리 묶기(엣지 ①②). 행에 다른 오류가 있어도 번호만 맞으면 묶는다 — 같은 번호 행이 반만 들어가지 않게(RELATED_ROW_ERROR).
  const groups = new Map<string, ParsedRow[]>();
  for (const r of rows) {
    const phone = r.phone;
    if (phone) groups.set(phone, [...(groups.get(phone) ?? []), r]);
  }
  const planned = new Map<ParsedRow, PlannedCustomer>();
  for (const [phone, group] of groups) {
    const lines = group.map((r) => r.line);
    const others = (r: ParsedRow) => lines.filter((l) => l !== r.line);
    const broken = group.filter(hasError);
    if (broken.length > 0) {
      for (const r of group) if (!hasError(r)) r.issues.push({ code: "RELATED_ROW_ERROR", severity: "error", relatedLines: broken.map((b) => b.line) });
      continue;
    }
    if (existing.phones.has(phone)) {
      for (const r of group) {
        r.issues = r.issues.filter((i) => i.code !== "LANDLINE");
        r.issues.push({ code: "PHONE_EXISTS", severity: "skip", column: "전화번호" });
        status.set(r, "skipped_existing");
      }
      continue;
    }
    const conflict = conflictColumn(group);
    if (conflict) {
      for (const r of group) r.issues.push({ code: "MERGE_CONFLICT", severity: "error", column: conflict, relatedLines: others(r) });
      continue;
    }
    const passKeys = group.flatMap((r) => (r.pass ? [nameKey(r.pass.name)] : []));
    if (new Set(passKeys).size !== passKeys.length) {
      for (const r of group) r.issues.push({ code: "DUPLICATE_PASS", severity: "error", column: "횟수권명", relatedLines: others(r) });
      continue;
    }
    const customer = toCustomer(group);
    planned.set(group[0], customer);
    group.forEach((r, i) => status.set(r, i === 0 ? "created" : "merged"));
  }

  // 번호 없는 행: 한 행 = 고객 하나(설계 D2, 합치지 않음).
  for (const r of rows) {
    if (hasError(r) || status.has(r) || r.values === null || r.values.phone !== null) continue;
    planned.set(r, toCustomer([r]));
    status.set(r, "created");
  }
  suspectSamePerson(rows, status);

  for (const r of rows) {
    if (hasError(r)) status.set(r, "error");
    const customer = planned.get(r);
    if (customer && existing.similar.has(similarKey(customer.values.name, customer.prepaidBalance))) {
      r.issues.push({ code: "EXISTING_SIMILAR", severity: "warning" });
    }
    if (customer) customers.push(customer);
  }

  const reportRows: ImportRow[] = rows.map((r) => ({ line: r.line, status: status.get(r) ?? "error", name: r.name, issues: r.issues }));
  const totals: ImportTotals = {
    rows: rows.length,
    customersCreated: customers.length,
    rowsMerged: reportRows.filter((r) => r.status === "merged").length,
    rowsSkippedExisting: reportRows.filter((r) => r.status === "skipped_existing").length,
    rowsWithErrors: reportRows.filter((r) => r.status === "error").length,
    rowsWithWarnings: reportRows.filter((r) => r.status !== "error" && r.issues.some((i) => i.severity === "warning")).length,
    passesCreated: customers.reduce((n, c) => n + c.passes.length, 0),
    openingBalances: customers.reduce((n, c) => n + (c.prepaidBalance ? 1 : 0) + c.passes.filter((p) => p.remaining !== 0).length, 0),
  };
  const report = { totals, rows: reportRows, ignoredColumns };
  const storedReport = { totals, rows: reportRows.map((r) => ({ ...r, name: null })), ignoredColumns };
  return { ok: true, plan: { report, storedReport, customers } };
}

/** 묶인 행끼리 다른 기본 칸(빈 칸은 "말하지 않음"으로 보고 비교에서 뺀다). 이름·선불잔액·생년월일·거주동네 순. */
function conflictColumn(group: ParsedRow[]): ImportColumn | null {
  const checks: [ImportColumn, (r: ParsedRow) => string | number | null | undefined][] = [
    ["이름", (r) => r.values && nameKey(r.values.name)],
    ["선불잔액", (r) => r.prepaidBalance],
    ["생년월일", (r) => r.values?.birthdate],
    ["거주동네", (r) => r.values?.neighborhood],
  ];
  for (const [column, pick] of checks) {
    const seen = new Set(group.map(pick).filter((v) => v !== null && v !== undefined));
    if (seen.size > 1) return column;
  }
  return null;
}

function toCustomer(group: ParsedRow[]): PlannedCustomer {
  const first = group[0];
  const values = first.values as CustomerValues;
  const pick = <T>(f: (r: ParsedRow) => T | null | undefined): T | null => {
    for (const r of group) {
      const v = f(r);
      if (v !== null && v !== undefined) return v;
    }
    return null;
  };
  return {
    line: first.line,
    lines: group.map((r) => r.line),
    values: { ...values, birthdate: pick((r) => r.values?.birthdate), neighborhood: pick((r) => r.values?.neighborhood) },
    notes: [...new Set(group.flatMap((r) => (r.note ? [r.note] : [])))],
    prepaidBalance: pick((r) => r.prepaidBalance),
    passes: group.flatMap((r) => (r.pass ? [r.pass] : [])),
  };
}

/** 엣지 ③: 번호 없는 연속 행이 같은 이름·기본 칸이고 횟수권명만 다르면 둘 다 경고(합치지 않음). */
function suspectSamePerson(rows: ParsedRow[], status: Map<ParsedRow, ImportRowStatus>) {
  for (let i = 1; i < rows.length; i += 1) {
    const [a, b] = [rows[i - 1], rows[i]];
    const ok = (r: ParsedRow) => status.get(r) === "created" && r.values !== null && r.values.phone === null;
    if (!ok(a) || !ok(b) || !a.pass || !b.pass) continue;
    const va = a.values as CustomerValues;
    const vb = b.values as CustomerValues;
    const same = nameKey(va.name) === nameKey(vb.name) && a.prepaidBalance === b.prepaidBalance
      && (va.birthdate ?? null) === (vb.birthdate ?? null) && (va.neighborhood ?? null) === (vb.neighborhood ?? null);
    if (!same || nameKey(a.pass.name) === nameKey(b.pass.name)) continue;
    addRelated(a, b.line);
    addRelated(b, a.line);
  }
}

function addRelated(r: ParsedRow, line: number) {
  const found = r.issues.find((i) => i.code === "SAME_PERSON_SUSPECTED");
  if (found) found.relatedLines = [...(found.relatedLines ?? []), line];
  else r.issues.push({ code: "SAME_PERSON_SUSPECTED", severity: "warning", relatedLines: [line] });
}
