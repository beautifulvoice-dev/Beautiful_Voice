import { normalizePhone } from '@bv/customers';
import type { LedgerField, LedgerRow, TallyRule } from '@bv/contracts';

// 종이 장부 판독(v2.6.2 웹 W10) — AI가 옮겨 적은 글자(RawCustomer) → 고객 장부 CSV와 같은 칸(LedgerRow).
// 원칙: AI는 읽기만, 선불 잔액·남은 횟수는 여기 코드가 계산한다(AI가 직접 계산한 잔액은 시험에서 거의 틀렸다).
// 칸은 비우지 않고 가장 그럴듯한 값을 넣되, 의심되면 unsure에 넣어 화면이 노랗게 보인다(사람이 어차피 확인한다).

export interface RawVisit { line: number; date?: string; menu?: string; amount?: string; payment?: string; struck?: boolean; session?: string }
export interface RawMemo { fromLine: number; toLine: number; text: string; circled?: boolean; struck?: boolean; sure?: boolean }
export interface RawPass { name?: string; total?: number | null; mark?: number | null; sure?: boolean }
export interface RawCustomer {
  box?: unknown;
  name?: string;
  phone?: string;
  visits?: RawVisit[];
  memos?: RawMemo[];
  passes?: RawPass[];
  note?: string;
  unsure?: unknown[];
}

const FIELDS: readonly LedgerField[] = ['name', 'phone', 'prepaidBalance', 'passName', 'passRemaining', 'memo'];
// 천 단위 구분은 쉼표·점만: 공백까지 받으면 "잔액 90,000 100.000"이 한 숫자로 붙는다.
const MONEY = String.raw`(?:\d{1,3}(?:[,.]\d{3})+|\d+(?:\.\d+)?만(?:\d+천)?|\d+)`;
const DITTO = /^\s*(?:〃|"|''|“|”|\/\/|동|상동)\s*$/u;
/** 선불에서 빼지 않는 결제(그 자리에서 낸 돈·횟수권·무료). */
const ONSITE = /현장|카드|현금|계좌|이체|횟수|이용권|쿠폰|서비스|무료|체험/u;

/** 손글씨 금액 → 원. "70,000" "70 000" "7만" "3만5천" "1,000원". 다른 글자가 섞이면 null(추측하지 않는다). */
export function readMoney(text: unknown): number | null {
  const s = String(text ?? '').normalize('NFKC').replace(/\s*원\s*$/u, '').trim();
  const man = /^([+-]?)(\d+(?:\.\d+)?)\s*만(?:\s*(\d+)\s*천)?$/u.exec(s);
  if (man) return (man[1] === '-' ? -1 : 1) * Math.round(Number(man[2]) * 10000 + Number(man[3] ?? 0) * 1000);
  const m = /^([+-]?)(\d{1,3}(?:([,.]|\s+)\d{3})(?:\3\d{3})*|\d+)$/u.exec(s);
  return m ? (m[1] === '-' ? -1 : 1) * Number(m[2]!.replace(/[,.\s]+/gu, '')) : null;
}

/** 남은 횟수. AI는 표기 숫자(mark)와 전체 횟수(total)만 옮기고, 읽는 법에 따라 여기서 계산한다. 모르면 null. */
export function passRemaining(pass: RawPass, rule: TallyRule): number | null {
  const mark = Number.isInteger(pass.mark) && pass.mark! >= 0 ? pass.mark! : null;
  const total = Number.isInteger(pass.total) ? pass.total! : null;
  if (mark === null || (total !== null && mark > total)) return null; // 전체보다 크면 잘못 읽은 것 → 비워서 노랑
  if (rule === 'paren_remaining' || rule === 'strike_last_remaining') return mark;
  return total === null ? null : total - mark; // 쓴 횟수 → 전체에서 뺀다
}

interface Anchor { line: number; balance: number; deposit: number; marked: boolean; sure: boolean }
interface Change { line: number; amount: number; sure: boolean }

/** 메모 → 적힌 잔액(기준점)과 입금·적립·환불·추가 관리. 못 읽은 돈 메모는 unclear(줄 번호). */
function readMemos(customer: RawCustomer) {
  const anchors: Anchor[] = []; const changes: Change[] = []; const unclear: number[] = [];
  const one = (raw: string, from: number, to: number, circled: boolean, sure: boolean) => {
    const text = raw.normalize('NFKC').trim();
    const depositThen = new RegExp(String.raw`^(${MONEY})\s*원?\s*(?:입금|적립)\s*(${MONEY})\s*원?$`, 'u').exec(text);
    if (depositThen) return void anchors.push({ line: to, balance: readMoney(depositThen[2])!, deposit: readMoney(depositThen[1])!, marked: true, sure });
    const bare = text.replace(/^(?:잔액|잔)\s*[:：]?\s*|^→\s*/u, '');
    const balance = readMoney(bare);
    if (balance !== null && balance >= 0) return void anchors.push({ line: to, balance, deposit: 0, marked: bare !== text || circled, sure });
    // "+팩 1만" = 그 줄에 더한 관리(빼기), "+소개 포인트 4만" = 적립(더하기)
    const extra = new RegExp(String.raw`^\+\s*([가-힣A-Za-z][가-힣A-Za-z ]*?)\s*(${MONEY})\s*원?$`, 'u').exec(text);
    if (extra && !/입금|적립|환불/u.test(extra[1]!)) return void changes.push({ line: from, amount: (/포인트/u.test(extra[1]!) ? 1 : -1) * readMoney(extra[2])!, sure });
    const before = new RegExp(String.raw`^\+?\s*(${MONEY})\s*원?\s*(입금|적립|환불)$`, 'u').exec(text);
    const after = new RegExp(String.raw`^\+?\s*(입금|적립|환불|포인트)\s*\+?\s*(${MONEY})\s*원?$`, 'u').exec(text);
    if (before || after) {
      const amount = readMoney(before ? before[1] : after![2])!;
      return void changes.push({ line: from, amount: (before ? before[2] : after![1]) === '환불' ? -amount : amount, sure });
    }
    if (/\d|[?？]|입금|적립|잔액|환불|포인트/u.test(text)) unclear.push(from);
  };
  for (const memo of customer.memos ?? []) {
    if (memo.struck) continue;
    for (const part of String(memo.text ?? '').split('\n')) {
      // 글 속 "잔액 13,000"은 그 부분만 본다
      const labeled = new RegExp(String.raw`잔액\s*[:：]?\s*(${MONEY})`, 'u').exec(part.normalize('NFKC'));
      one(labeled && labeled[0] !== part.trim() ? labeled[0] : part, memo.fromLine, memo.toLine, memo.circled === true, memo.sure !== false);
    }
  }
  for (const visit of customer.visits ?? []) {
    const inline = new RegExp(String.raw`잔액\s*[:：]?\s*${MONEY}`, 'u').exec(String(visit.menu ?? '').normalize('NFKC'));
    if (inline) one(inline[0], visit.line, visit.line, false, true);
  }
  anchors.sort((a, b) => a.line - b.line);
  return { anchors, changes, unclear };
}

/** 줄마다 1회 금액: 적힌 값 → 〃면 윗줄 값 → 모르면 null. */
function visitAmounts(visits: readonly RawVisit[]): (number | null)[] {
  let previous: number | null = null;
  return visits.map((visit) => {
    const raw = String(visit.amount ?? '').trim();
    const amount = readMoney(raw) ?? (DITTO.test(raw) ? previous : null);
    if (amount !== null) previous = amount;
    return amount;
  });
}

/** from줄 다음부터 to줄까지 잔액 변화. 취소선·현장 결제·같은 회차가 연달아 두 줄인 것은 빼지 않는다. */
function delta(visits: readonly RawVisit[], amounts: readonly (number | null)[], changes: readonly Change[], from: number, to: number) {
  let sum = 0; let unknown = 0; let counted = 0; let repeated = 0;
  visits.forEach((visit, i) => {
    if (visit.line <= from || visit.line > to || visit.struck || ONSITE.test(String(visit.payment ?? ''))) return;
    const above = visits[i - 1];
    if (visit.session && above && !above.struck && String(above.session) === String(visit.session)) return void repeated++;
    if (amounts[i] === null) return void unknown++;
    sum -= amounts[i]!; counted++;
  });
  for (const change of changes) if (change.line > from && change.line <= to) sum += change.amount;
  return { sum, unknown, counted, repeated };
}

/**
 * 선불 잔액 = 마지막 적힌 잔액 + 그 뒤 입금·적립 − 그 뒤 방문 금액. 음수면 마지막 적힌 잔액.
 * sure는 마지막 적힌 잔액을 그대로 믿을 수 있고(표시 있음·확실), 그 뒤 계산·못 읽은 메모가 없고, 장부 안 검산이 맞을 때만.
 */
export function prepaidBalance(customer: RawCustomer): { value: number | null; sure: boolean } {
  const visits = [...(customer.visits ?? [])].sort((a, b) => a.line - b.line);
  const { anchors, changes, unclear } = readMemos(customer);
  if (anchors.length === 0 && changes.length === 0) return { value: null, sure: unclear.length === 0 };
  const amounts = visitAmounts(visits);
  const last = anchors.at(-1);
  const from = last?.line ?? 0;
  // 끝은 마지막 방문·입금 메모 가운데 아래쪽(마지막 방문 뒤에 적힌 입금도 넣는다)
  const d = delta(visits, amounts, changes, from, Math.max(0, ...visits.map((v) => v.line), ...changes.map((c) => c.line)));
  const computed = (last?.balance ?? 0) + d.sum;
  const value = computed < 0 ? (last?.balance ?? null) : computed;
  // 장부 안 검산: 적힌 잔액끼리 모두. 메모가 줄 사이에 걸쳐 적히니 앞뒤 한 줄 어긋남까지는 맞은 걸로 본다.
  // 사이에 금액을 못 읽은 방문이 있으면 검산할 수 없으니 맞은 걸로 치지 않는다(노랑).
  const consistent = anchors.slice(1).every((anchor, i) => {
    const prev = anchors[i]!;
    const tries = [0, -1, 1].flatMap((x) => [0, -1, 1].map((y) => delta(visits, amounts, changes, prev.line + x, anchor.line + y)));
    return tries.some((t) => !t.unknown && prev.balance + t.sum + anchor.deposit === anchor.balance);
  });
  const sure = !!last && last.marked && last.sure && computed >= 0 && consistent && d.counted === 0 && d.unknown === 0 && d.repeated === 0
    && !unclear.some((line) => line > from) && !changes.some((c) => c.line > from);
  return { value, sure };
}

/** 방문 줄 → 기록사항 한 줄(가져오기에 방문 기록 칸이 없어서). 날짜는 적힌 그대로, 〃는 윗줄 값, 취소선 줄은 뺀다. */
function historyText(customer: RawCustomer): string {
  let menu = ''; let amount = '';
  const visits: string[] = [];
  for (const visit of customer.visits ?? []) {
    const rawMenu = String(visit.menu ?? '').trim(); const rawAmount = String(visit.amount ?? '').trim();
    menu = DITTO.test(rawMenu) ? menu : rawMenu || menu;
    amount = DITTO.test(rawAmount) ? amount : rawAmount || amount;
    if (!visit.struck) visits.push([String(visit.date ?? '').trim(), menu, amount].filter(Boolean).join(' '));
  }
  const memos = (customer.memos ?? []).filter((m) => !m.struck).map((m) => String(m.text ?? '').replace(/\s+/gu, ' ').trim()).filter(Boolean);
  const parts = [...visits.filter(Boolean), ...(memos.length ? [`메모 ${memos.join(' / ')}`] : [])];
  return parts.length ? `종이 장부: ${parts.join(' · ')}` : '';
}

const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);
const ratio = (value: unknown): value is number => typeof value === 'number' && value >= 0 && value <= 1;

function boxOf(value: unknown): LedgerRow['box'] {
  const box = value as Record<string, unknown> | null;
  return box && ratio(box.x) && ratio(box.y) && ratio(box.w) && ratio(box.h) ? { x: box.x, y: box.y, w: box.w, h: box.h } : null;
}

/**
 * 읽은 손님 한 명 → 표 줄. 횟수권마다 한 줄이 원칙: 번호가 있으면 둘째 횟수권부터 같은 이름·번호의 줄을 더 둔다
 * (고객 장부 가져오기가 같은 번호 줄을 한 고객의 횟수권 여러 개로 묶는다). 번호가 없으면 가져오기가 묶지 못하므로
 * 첫 횟수권만 칸에 두고 나머지는 기록사항에 적어 노랗게 한다.
 */
export function toLedgerRows(customer: RawCustomer, photoIndex: number, rule: TallyRule): LedgerRow[] {
  const unsure = new Set<LedgerField>((customer.unsure ?? []).filter((f): f is LedgerField => FIELDS.includes(f as LedgerField)));
  const rawPhone = text(customer.phone);
  const phone = rawPhone === null ? null : normalizePhone(rawPhone);
  if (phone && !phone.ok) unsure.add('phone');
  const balance = prepaidBalance(customer);
  if (!balance.sure) unsure.add('prepaidBalance');
  // 남은 0회는 넣을 게 없어 뺀다
  const passes = (customer.passes ?? []).map((p) => ({ name: text(p.name), remaining: passRemaining(p, rule), sure: p.sure !== false }))
    .filter((p) => p.remaining !== 0);
  const [pass, ...others] = passes;
  const passUnsure = (p: typeof pass, into: Set<LedgerField>) => {
    if (p && (!p.name || !p.sure)) into.add('passName');
    if (p && (p.remaining === null || !p.sure)) into.add('passRemaining');
  };
  passUnsure(pass, unsure);
  const split = phone?.ok === true; // 번호가 맞아야 가져오기가 줄을 한 고객으로 묶는다
  if (others.length && !split) unsure.add('passName');
  const memo = [text(customer.note), historyText(customer),
    ...(split ? [] : others.map((p) => `다른 횟수권: ${p.name ?? '이름 모름'} ${p.remaining ?? '?'}회`))].filter(Boolean).join(' / ');
  const base = {
    photoIndex,
    box: boxOf(customer.box),
    name: text(customer.name),
    phone: phone === null ? null : phone.ok ? phone.phone : rawPhone,
  };
  const first: LedgerRow = {
    ...base,
    prepaidBalance: balance.value,
    passName: pass?.name ?? null,
    passRemaining: pass?.remaining ?? null,
    memo: memo || null,
    unsure: FIELDS.filter((f) => unsure.has(f)),
  };
  if (!split) return [first];
  // 더한 줄은 횟수권 칸만 — 잔액·기록사항은 첫 줄에만 둬서 두 번 들어가지 않게 한다.
  return [first, ...others.map((p): LedgerRow => {
    const own = new Set<LedgerField>([...unsure].filter((f) => f === 'name'));
    passUnsure(p, own);
    return { ...base, prepaidBalance: null, passName: p.name, passRemaining: p.remaining, memo: null, unsure: FIELDS.filter((f) => own.has(f)) };
  })];
}
