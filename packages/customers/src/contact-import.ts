import { type CustomerValues, normalizeName, normalizePhone } from "./customer.ts";

// A2 폰 연락처 가져오기 계획(contact-imports.openapi.yaml, 정본 M01 1-1·D-78). 순수 함수 — 서버가 매장 잠금 안에서 읽은 번호로 부른다.
// 이름·번호는 고객 화면과 같은 normalizeName·normalizePhone을 쓴다(미-09: 이름 다듬기 규칙은 개발팀 몫, LLM 다듬기는 12/09 뒤).

// 아래 타입은 @bv/contracts contact-imports.d.ts와 같은 모양이다(이 패키지는 계약 패키지에 의존하지 않는다). 서버가 그대로 응답에 쓴다.
export interface PhoneContact {
  name: string;
  phone: string | null;
}
export type ContactImportIssueCode = "NAME_REQUIRED" | "PHONE_INVALID" | "PHONE_EXISTS" | "PHONE_REPEATED" | "PHONE_MISSING" | "LANDLINE";
export interface ContactImportIssue {
  code: ContactImportIssueCode;
  relatedIndex: number | null;
}
export interface ContactImportRow {
  index: number;
  status: "created" | "skipped" | "error";
  issue: ContactImportIssue | null;
}
export interface ContactImport {
  totals: { contacts: number; created: number; skipped: number; errors: number };
  rows: ContactImportRow[];
}

export interface PlannedContact {
  index: number;
  values: CustomerValues;
}

export interface ContactImportPlan {
  /** 만들 고객(보낸 순서). 서버가 insertCustomer(source = onboarding)로 넣는다. */
  customers: PlannedContact[];
  result: ContactImport;
}

/**
 * existingPhones = 매장 고객(활성·숨김)의 정규화된 번호. 이미 있으면 덮어쓰지 않고 건너뛴다(1-1-R2, AC-1-1-1).
 * 같은 요청에서 같은 번호가 또 나오면 처음 줄만 넣는다(PHONE_REPEATED, relatedIndex = 처음 줄).
 */
export function planContactImport(contacts: readonly PhoneContact[], existingPhones: ReadonlySet<string>): ContactImportPlan {
  const firstIndexByPhone = new Map<string, number>();
  const customers: PlannedContact[] = [];
  const rows: ContactImportRow[] = contacts.map((contact, index) => {
    const skipped = (issue: ContactImportIssue): ContactImportRow => ({ index, status: "skipped", issue });
    const error = (code: "NAME_REQUIRED" | "PHONE_INVALID"): ContactImportRow =>
      ({ index, status: "error", issue: { code, relatedIndex: null } });

    // 폰 주소록 이름에 NUL(U+0000)이 섞여 오면 PostgreSQL text에 저장되지 않아 같은 요청의 정상 줄까지 롤백된다.
    // 화면에 보이지 않는 문자라 지우고 다듬는다. 지우고 나서 비면 NAME_REQUIRED.
    const name = normalizeName(contact.name.replaceAll("\u0000", ""));
    const rawPhone = contact.phone?.trim() ?? "";
    // 번호를 먼저 본다: 번호 없는 줄은 이름이 비어도 "번호 없음"으로 건너뛴다(넣을 수 없는 줄이라 이유는 하나만).
    // 번호 없는 연락처는 고객으로 만들지 않는다(정본 D-130. 앱 목록에서도 빠진다).
    if (rawPhone === "") return skipped({ code: "PHONE_MISSING", relatedIndex: null });
    const phone = normalizePhone(rawPhone);
    if (!phone.ok) return error("PHONE_INVALID");
    if (name === null) return error("NAME_REQUIRED");
    if (existingPhones.has(phone.phone)) return skipped({ code: "PHONE_EXISTS", relatedIndex: null });
    const first = firstIndexByPhone.get(phone.phone);
    if (first !== undefined) return skipped({ code: "PHONE_REPEATED", relatedIndex: first });

    firstIndexByPhone.set(phone.phone, index);
    customers.push({
      index,
      values: { name, phone: phone.phone, memo: null, birthdate: null, address: null, neighborhood: null },
    });
    return { index, status: "created", issue: phone.kind === "landline" ? { code: "LANDLINE", relatedIndex: null } : null };
  });
  const count = (status: ContactImportRow["status"]) => rows.filter((r) => r.status === status).length;
  return {
    customers,
    result: {
      totals: { contacts: rows.length, created: count("created"), skipped: count("skipped"), errors: count("error") },
      rows,
    },
  };
}
