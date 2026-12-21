// 가명 처리한 실제 연락 로그(CSV) → 평가 세트 둘(글 texts·통화 calls). 모델은 부르지 않는다.
// 실행: pnpm --filter @bv/judgment eval:from-log --file <저장소 밖 CSV> --out <저장소 밖 폴더> [--appointments <예약 CSV>] [--menus "수분관리,윤곽관리"]
// 그다음: eval:texts --file <폴더>/log-texts.json (통화 포함, 서버와 같은 판정 길) · eval:calls --file <폴더>/log-calls.json (옛 통화 지시문)
// - 읽기·쓰기 모두 저장소 밖만(공개 저장소, 12/19 PM). 화면에는 건수만 찍고 본문은 찍지 않는다.
// - 정답(실제로 생긴 일)이 빈 줄은 사례로 만들지 않고, 같은 사람의 앞 연락(맥락)으로만 쓴다.
// - 맥락: 같은 가명 ID 또는 같은 대화 묶음 ID의 앞 연락(14일 안, 최근 10개). 예약 CSV가 있으면 그 시각에 있던 그 손님의 예정 예약(b1…)도 넣는다.
// - 변경·취소의 대상(refersTo)은 예약 CSV가 있을 때만 정답에 넣는다. 대상 예약이 없으면 정답에 refersTo: null(B09: 없으면 신규 카드로 간다).
// - 시각은 한국 시간(KST). 오프셋이 붙은 값(Z·+00:00)은 KST로 바꾼다.
// - 실제(가명) 세트를 모델에 돌리는 것은 D-175(ZDR 확인, BVphaseweb #177) 뒤에만 — run-texts·run-calls가 따로 막는다.
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { ContactChannel } from '../src/context.ts';
import type { ExpectedAction, ExpectedTextAction } from './score.ts';
import { REPO_ROOT, suitePath } from './suite-file.ts';
import type { TextCase, TextSuite } from './text-cases.ts';

export interface LogRow { at: string; channel: ContactChannel; from: 'customer' | 'owner'; text: string; person: string; thread: string | null; known: boolean; label: Label | null; date: string | null; time: string | null; targetDate: string | null; targetTime: string | null }
/** 예약 시트 한 줄. createdAt·cancelledAt은 그 사례 시각에 예약이 있었는지 가르는 데 쓴다. */
export interface LogAppointment { person: string; startAt: string; menuName: string | null; createdAt: string | null; cancelledAt: string | null }
export type Label = 'create' | 'change' | 'cancel' | 'inquiry' | 'none';

/** 따옴표·줄바꿈을 품은 칸까지 읽는 CSV(RFC 4180). 맨 앞 BOM은 버린다. */
export function parseCsv(input: string): string[][] {
  const text = input.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i += 1; } else if (ch === '"') quoted = false; else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += ch;
  }
  if (cell !== '' || row.length > 0) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim() !== ''));
}

const norm = (s: string) => s.replace(/[\s·/()]/g, '').toLowerCase();
/** 칸 이름 — 요청서(12/20 카톡)의 이름과 흔한 다른 이름. */
const COLUMNS = {
  at: ['받은시각', '시각', '일시', 'at', 'time'],
  channel: ['채널', 'channel'],
  direction: ['받음보냄', '방향', 'direction'],
  text: ['본문또는받아쓰기', '본문', '받아쓰기', '내용', 'text'],
  person: ['보낸사람가명id', '가명id', '손님가명id', '보낸사람id', '보낸사람', 'person', 'id'],
  thread: ['대화묶음id', '묶음id', '대화id', 'thread'],
  known: ['명단손님여부', '명단손님', 'known'],
  label: ['정답', '실제로생긴일', '결과', 'label'],
  when: ['예약날짜시각', '해당예약날짜시각'],
  date: ['예약날짜', 'date'],
  time: ['예약시각', '예약시간'],
  targetDate: ['원래예약날짜', '대상예약날짜'],
  targetTime: ['원래예약시각', '대상예약시각'],
  menu: ['메뉴', 'menu'],
  created: ['예약만든시각', '만든시각', '등록시각'],
  cancelled: ['취소된시각', '취소시각'],
  status: ['상태', 'status'],
} as const;

const CHANNELS: Record<string, ContactChannel> = {
  문자: 'sms', sms: 'sms', 통화: 'call', 전화: 'call', call: 'call', 카카오톡: 'kakao', 카톡: 'kakao', kakao: 'kakao',
  네이버톡톡: 'naver_talktalk', 톡톡: 'naver_talktalk', naver_talktalk: 'naver_talktalk', 네이버: 'naver', naver: 'naver',
};
const LABELS: Record<string, Label> = {
  신규예약: 'create', 신규: 'create', 예약: 'create', 변경: 'change', 예약변경: 'change', 취소: 'cancel', 예약취소: 'cancel',
  문의: 'inquiry', 예약무관: 'none', 무관: 'none', 없음: 'none',
};

/** 'YYYY-MM-DD HH:MM'·'YYYY.MM.DD HH:MM'·ISO → 매장 현지 'YYYY-MM-DDTHH:MM'. 못 읽으면 null. */
export function localAt(value: string): string | null {
  const v = value.trim();
  const m = v.match(/^(\d{4})[-./](\d{1,2})[-./](\d{1,2})[ T]+(\d{1,2}):(\d{2})/);
  if (!m) return null;
  const at = `${m[1]}-${m[2]!.padStart(2, '0')}-${m[3]!.padStart(2, '0')}T${m[4]!.padStart(2, '0')}:${m[5]}`;
  const offset = v.match(/(?:[zZ]|[+-]\d{2}:?\d{2})$/);
  if (!offset || /^\+09:?00$/.test(offset[0])) return at;
  const t = Date.parse(`${v.replace(' ', 'T')}`);
  return Number.isNaN(t) ? null : new Date(t + 9 * 3_600_000).toISOString().slice(0, 16);
}
const dateOf = (v: string) => localAt(`${v.trim()} 00:00`)?.slice(0, 10) ?? null;
const timeOf = (v: string) => { const m = v.trim().match(/^(\d{1,2}):(\d{2})$/); return m ? `${m[1]!.padStart(2, '0')}:${m[2]}` : null; };

/** CSV 표 → 로그 줄. 못 읽은 줄은 번호만 모은다(본문은 남기지 않는다). */
type Column = keyof typeof COLUMNS;
function columns(table: string[][], need: readonly Column[]) {
  const [head, ...body] = table;
  if (!head) throw new Error('빈 파일이에요.');
  const names = head.map(norm);
  const idx = Object.fromEntries(Object.keys(COLUMNS).map((k) => [k, names.findIndex((n) => (COLUMNS[k as Column] as readonly string[]).includes(n))])) as Record<Column, number>;
  const missing = need.filter((k) => idx[k] < 0);
  if (missing.length) throw new Error(`필요한 칸이 없어요: ${missing.join(', ')}`);
  return { body, cell: (cells: string[], k: Column) => (idx[k] >= 0 ? (cells[idx[k]] ?? '').trim() : '') };
}

export function readLog(table: string[][]): { rows: LogRow[]; skipped: number[] } {
  const { body, cell } = columns(table, ['at', 'channel', 'direction', 'text', 'person']);
  const rows: LogRow[] = [];
  const skipped: number[] = [];
  body.forEach((cells, i) => {
    const get = (k: Column) => cell(cells, k);
    const at = localAt(get('at'));
    const channel = CHANNELS[norm(get('channel'))];
    const labelText = norm(get('label'));
    const label = labelText === '' ? null : LABELS[labelText];
    const direction = /^(받음|받은|수신|in|customer)/i.test(get('direction')) ? 'customer'
      : /^(보냄|보낸|발신|out|owner)/i.test(get('direction')) ? 'owner' : null;
    // 방향을 모르면 손님 줄로 짐작하지 않는다(원장 발신 줄이 손님 사례로 들어가지 않게).
    if (!at || !channel || !direction || get('text') === '' || get('person') === '' || label === undefined) { skipped.push(i + 2); return; }
    const when = get('when');
    rows.push({
      at, channel, text: get('text'), person: get('person'), thread: get('thread') || null,
      from: direction,
      known: /^(예|y|yes|o|true|1)$/i.test(get('known')),
      label,
      date: dateOf(get('date')) ?? (when ? localAt(when)?.slice(0, 10) ?? null : null),
      time: timeOf(get('time')) ?? (when ? localAt(when)?.slice(11, 16) ?? null : null),
      targetDate: dateOf(get('targetDate')), targetTime: timeOf(get('targetTime')),
    });
  });
  rows.sort((a, b) => a.at.localeCompare(b.at));
  return { rows, skipped };
}

/** 예약 시트 → 예약 줄. 상태가 취소인데 취소 시각이 없으면 처음부터 없던 예약으로 본다. */
export function readAppointments(table: string[][]): { appointments: LogAppointment[]; skipped: number[] } {
  const { body, cell } = columns(table, ['person', 'date', 'time']);
  const appointments: LogAppointment[] = [];
  const skipped: number[] = [];
  body.forEach((cells, i) => {
    const date = dateOf(cell(cells, 'date'));
    const time = timeOf(cell(cells, 'time'));
    const person = cell(cells, 'person');
    if (!date || !time || !person) { skipped.push(i + 2); return; }
    const cancelledAt = localAt(cell(cells, 'cancelled'));
    if (!cancelledAt && /취소/.test(cell(cells, 'status'))) return;
    appointments.push({ person, startAt: `${date}T${time}`, menuName: cell(cells, 'menu') || null, createdAt: localAt(cell(cells, 'created')), cancelledAt });
  });
  return { appointments, skipped };
}

const KIND = { create: 'booking_create', change: 'booking_change', cancel: 'booking_cancel', inquiry: 'inquiry' } as const;
const DAY_MS = 86_400_000;
const ms = (at: string) => Date.parse(`${at}:00+09:00`);

/** 변경·취소의 대상 시각: 취소는 예약 날짜·시각, 변경은 원래 예약 날짜·시각. */
const targetOf = (row: LogRow) => (row.label === 'cancel' ? { date: row.date, time: row.time } : { date: row.targetDate, time: row.targetTime });

function textExpect(row: LogRow, refersTo?: string | null): ExpectedTextAction[] {
  if (row.label === 'none' || row.label === null) return [];
  const kind = KIND[row.label];
  const ref = refersTo === undefined ? {} : { refersTo };
  const t = targetOf(row);
  const target = t.date || t.time ? { target: { ...(t.date ? { date: t.date } : {}), ...(t.time ? { time: t.time } : {}) } } : {};
  if (row.label === 'cancel') return [{ kind, ...target, ...ref }];
  return [{ kind, ...(row.date ? { date: row.date } : {}), ...(row.time ? { time: row.time } : {}), ...(row.label === 'change' ? { ...target, ...ref } : {}) }];
}
function callExpect(row: LogRow): ExpectedAction[] {
  if (row.label === 'none' || row.label === null) return [];
  const kind = KIND[row.label];
  const t = targetOf(row);
  const target = t.date || t.time ? { target: { date: t.date, time: t.time } } : {};
  if (row.label === 'cancel') return [{ kind, ...target }];
  return [{ kind, ...(row.date ? { date: row.date } : {}), ...(row.time ? { time: row.time } : {}), ...(row.label === 'change' ? target : {}) }];
}

/** 로그 줄 → 글·통화 평가 세트. 정답이 있는 손님 연락만 사례가 되고, 사례마다 그 시각을 '지금'으로 둔다. */
export function buildSuites(rows: readonly LogRow[], menuNames: string[], appointments?: readonly LogAppointment[]) {
  const texts: TextCase[] = [];
  const calls: { id: string; tag: string; startedAt: string; transcript: string[]; expect: ExpectedAction[] }[] = [];
  rows.forEach((row, i) => {
    if (row.from !== 'customer' || row.label === null) return;
    const id = `L${String(i + 1).padStart(4, '0')}`;
    const tag = `${row.channel}·${row.label}`;
    // 통화는 글 세트에도 넣는다 — 서버(judge-worker)는 받아쓴 통화를 글 판정 지시문으로 판정한다(X22~X24와 같은 길).
    // 통화 세트(log-calls.json)는 옛 통화 지시문 비교용으로만 남긴다.
    if (row.channel === 'call') {
      calls.push({ id, tag, startedAt: new Date(ms(row.at)).toISOString(), transcript: row.text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean), expect: callExpect(row) });
    }
    const linked = (p: LogRow) => p.person === row.person || (row.thread !== null && p.thread === row.thread);
    const thread = rows.slice(0, i).filter((p) => linked(p) && ms(row.at) - ms(p.at) <= 14 * DAY_MS).slice(-10)
      // 통화는 서버 맥락처럼 본문 대신 요약 칸으로 넣는다(#362 — 평가기가 통화 text를 버린다). 받아쓰기 앞 300자를 요약으로 쓴다.
      .map((p) => (p.channel === 'call'
        ? { at: p.at, channel: p.channel, from: p.from, summary: p.text.replace(/\s+/g, ' ').slice(0, 300) }
        : { at: p.at, channel: p.channel, from: p.from, text: p.text }));
    // 그 시각에 있던 이 손님의 예정 예약(만든 시각 ≤ 지금 < 취소 시각, 시작 ≥ 지금). 이름은 시작 순 b1…
    const booked = appointments === undefined ? undefined : appointments
      .filter((a) => a.person === row.person && ms(a.startAt) >= ms(row.at) && (a.createdAt === null || a.createdAt <= row.at) && (a.cancelledAt === null || a.cancelledAt > row.at))
      .sort((a, b) => a.startAt.localeCompare(b.startAt)).map((a, n) => ({ key: `b${n + 1}`, startAt: a.startAt, menuName: a.menuName }));
    let refersTo: string | null | undefined;
    if (booked !== undefined && (row.label === 'change' || row.label === 'cancel')) {
      const t = targetOf(row);
      const hit = t.date && t.time ? booked.find((b) => b.startAt === `${t.date}T${t.time}`) : booked.length === 1 ? booked[0] : undefined;
      refersTo = hit?.key ?? (booked.length === 0 ? null : undefined);
    }
    texts.push({ id, tag, now: `${row.at}:00+09:00`, knownCustomer: row.known, channel: row.channel, text: row.text,
      ...(thread.length ? { thread } : {}), ...(booked?.length ? { appointments: booked } : {}), expect: { actions: textExpect(row, refersTo) } });
  });
  const first = rows[0]?.at ?? '2026-01-01T00:00';
  const textSuite: TextSuite = { now: `${first}:00+09:00`, timeZone: 'Asia/Seoul', closedDates: [], menuNames, cases: texts };
  return { texts: textSuite, calls: { startedAt: new Date(ms(first)).toISOString(), timeZone: 'Asia/Seoul', calls } };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const input = suitePath(args, new URL('./texts.json', import.meta.url));
  if (!input.external) { console.error('--file <저장소 밖 CSV>를 주세요.'); process.exit(2); }
  const outAt = args.indexOf('--out');
  const outDir = outAt >= 0 ? args[outAt + 1] : undefined;
  if (!outDir) { console.error('--out <저장소 밖 폴더>를 주세요.'); process.exit(2); }
  // 결과에도 원문이 들어가므로 저장소 밖에만 쓴다. 적힌 경로로 한 번(폴더를 만들기 전), 링크를 따라간 실제 위치로 한 번 더 —
  // 저장소 밖 링크가 저장소 안을 가리키면 여기서 막는다. 쓰기도 그 실제 위치로만 한다.
  const repo = realpathSync(REPO_ROOT);
  const insideRepo = (path: string) => { const rel = relative(repo, path); return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel)); };
  // 아직 없는 폴더는 있는 조상까지 올라가 링크를 풀어 본다 — 저장소 안에 빈 폴더도 만들지 않게.
  const realTarget = (path: string): string => (existsSync(path) ? realpathSync(path) : join(realTarget(dirname(path)), basename(path)));
  if (insideRepo(resolve(outDir)) || insideRepo(realTarget(resolve(outDir)))) {
    console.error('결과 폴더는 저장소 밖 실제 폴더로 주세요(링크로 저장소 안을 가리켜도 안 돼요, 공개 저장소).');
    process.exit(2);
  }
  mkdirSync(outDir, { recursive: true });
  const dir = realpathSync(resolve(outDir));
  if (insideRepo(dir)) { console.error('결과 폴더가 링크로 저장소 안을 가리켜요. 저장소 밖 실제 폴더를 주세요(공개 저장소).'); process.exit(2); }
  const menusAt = args.indexOf('--menus');
  const menus = menusAt >= 0 ? (args[menusAt + 1] ?? '').split(',').map((m) => m.trim()).filter(Boolean) : [];
  const { rows, skipped } = readLog(parseCsv(readFileSync(input.path, 'utf8')));
  const apptAt = args.indexOf('--appointments');
  const appts = apptAt >= 0 ? readAppointments(parseCsv(readFileSync(suitePath(['--file', args[apptAt + 1] ?? ''], new URL('./texts.json', import.meta.url)).path, 'utf8'))) : undefined;
  const { texts, calls } = buildSuites(rows, menus, appts?.appointments);
  writeFileSync(join(dir, 'log-texts.json'), JSON.stringify(texts, null, 1));
  writeFileSync(join(dir, 'log-calls.json'), JSON.stringify(calls, null, 1));
  const count = (l: Label) => rows.filter((r) => r.from === 'customer' && r.label === l).length;
  console.log(`읽은 줄 ${rows.length} · 못 읽은 줄 ${skipped.length}${skipped.length ? ` (CSV ${skipped.slice(0, 20).join(', ')}번째 줄)` : ''}`);
  console.log(`글 사례 ${texts.cases.length} · 통화 사례 ${calls.calls.length} · 정답 신규 ${count('create')} 변경 ${count('change')} 취소 ${count('cancel')} 문의 ${count('inquiry')} 무관 ${count('none')}`);
  if (appts) console.log(`예약 ${appts.appointments.length}건 · 못 읽은 예약 줄 ${appts.skipped.length}`);
  else console.log('예약 시트 없음 — 변경·취소의 대상(refersTo)은 채점하지 않아요.');
  console.log(`쓴 파일: ${join(dir, 'log-texts.json')}, ${join(dir, 'log-calls.json')}`);
  console.log('주의: 이 세트를 모델에 돌리는 건 ZDR 확인(D-175, BVphaseweb #177) 뒤에만 — eval:texts·eval:calls에 BV_EVAL_REAL_DATA=zdr-confirmed가 필요해요.');
}
