// 가명 처리한 실제 연락 로그(CSV) → 평가 세트 둘(글 texts·통화 calls). 모델은 부르지 않는다.
// 실행: pnpm --filter @bv/judgment eval:from-log --file <저장소 밖 CSV> --out <저장소 밖 폴더> [--menus "수분관리,윤곽관리"]
// 그다음: eval:texts --file <폴더>/log-texts.json · eval:calls --file <폴더>/log-calls.json
// - 읽기·쓰기 모두 저장소 밖만(공개 저장소, 12/19 PM). 화면에는 건수만 찍고 본문은 찍지 않는다.
// - 정답(실제로 생긴 일)이 빈 줄은 사례로 만들지 않고, 같은 사람의 앞 연락(맥락)으로만 쓴다.
// - 맥락은 같은 가명 ID의 앞 연락(14일 안, 최근 10개)만 넣는다. 예정 예약·대기 카드는 로그에 없어 비운다 → refersTo는 채점하지 않는다.
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { ContactChannel } from '../src/context.ts';
import type { ExpectedAction, ExpectedTextAction } from './score.ts';
import { REPO_ROOT, suitePath } from './suite-file.ts';
import type { TextCase, TextSuite } from './text-cases.ts';

export interface LogRow { at: string; channel: ContactChannel; from: 'customer' | 'owner'; text: string; person: string; known: boolean; label: Label | null; date: string | null; time: string | null }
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
  person: ['보낸사람가명id', '가명id', '보낸사람id', '보낸사람', 'person', 'id'],
  known: ['명단손님여부', '명단손님', 'known'],
  label: ['정답', '실제로생긴일', '결과', 'label'],
  when: ['예약날짜시각', '해당예약날짜시각'],
  date: ['예약날짜', 'date'],
  time: ['예약시각', '예약시간'],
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
  const m = value.trim().match(/^(\d{4})[-./](\d{1,2})[-./](\d{1,2})[ T]+(\d{1,2}):(\d{2})/);
  return m ? `${m[1]}-${m[2]!.padStart(2, '0')}-${m[3]!.padStart(2, '0')}T${m[4]!.padStart(2, '0')}:${m[5]}` : null;
}
const dateOf = (v: string) => localAt(`${v.trim()} 00:00`)?.slice(0, 10) ?? null;
const timeOf = (v: string) => { const m = v.trim().match(/^(\d{1,2}):(\d{2})$/); return m ? `${m[1]!.padStart(2, '0')}:${m[2]}` : null; };

/** CSV 표 → 로그 줄. 못 읽은 줄은 번호만 모은다(본문은 남기지 않는다). */
export function readLog(table: string[][]): { rows: LogRow[]; skipped: number[] } {
  const [head, ...body] = table;
  if (!head) throw new Error('빈 파일이에요.');
  const names = head.map(norm);
  const col = (key: keyof typeof COLUMNS) => names.findIndex((n) => (COLUMNS[key] as readonly string[]).includes(n));
  const idx = Object.fromEntries(Object.keys(COLUMNS).map((k) => [k, col(k as keyof typeof COLUMNS)])) as Record<keyof typeof COLUMNS, number>;
  const missing = (['at', 'channel', 'text', 'person'] as const).filter((k) => idx[k] < 0);
  if (missing.length) throw new Error(`필요한 칸이 없어요: ${missing.join(', ')}`);
  const rows: LogRow[] = [];
  const skipped: number[] = [];
  body.forEach((cells, i) => {
    const get = (k: keyof typeof COLUMNS) => (idx[k] >= 0 ? (cells[idx[k]] ?? '').trim() : '');
    const at = localAt(get('at'));
    const channel = CHANNELS[norm(get('channel'))];
    const labelText = norm(get('label'));
    const label = labelText === '' ? null : LABELS[labelText];
    if (!at || !channel || get('text') === '' || get('person') === '' || label === undefined) { skipped.push(i + 2); return; }
    const when = get('when');
    rows.push({
      at, channel, text: get('text'), person: get('person'),
      from: /^(보냄|보낸|발신|out|owner)/i.test(get('direction')) ? 'owner' : 'customer',
      known: /^(예|y|yes|o|true|1)$/i.test(get('known')),
      label,
      date: dateOf(get('date')) ?? (when ? localAt(when)?.slice(0, 10) ?? null : null),
      time: timeOf(get('time')) ?? (when ? localAt(when)?.slice(11, 16) ?? null : null),
    });
  });
  rows.sort((a, b) => a.at.localeCompare(b.at));
  return { rows, skipped };
}

const KIND = { create: 'booking_create', change: 'booking_change', cancel: 'booking_cancel', inquiry: 'inquiry' } as const;
const DAY_MS = 86_400_000;
const ms = (at: string) => Date.parse(`${at}:00+09:00`);

function textExpect(row: LogRow): ExpectedTextAction[] {
  if (row.label === 'none' || row.label === null) return [];
  const kind = KIND[row.label];
  if (row.label === 'cancel') return [{ kind, ...(row.date || row.time ? { target: { ...(row.date ? { date: row.date } : {}), ...(row.time ? { time: row.time } : {}) } } : {}) }];
  return [{ kind, ...(row.date ? { date: row.date } : {}), ...(row.time ? { time: row.time } : {}) }];
}
function callExpect(row: LogRow): ExpectedAction[] {
  if (row.label === 'none' || row.label === null) return [];
  const kind = KIND[row.label];
  if (row.label === 'cancel') return [{ kind, ...(row.date || row.time ? { target: { date: row.date, time: row.time } } : {}) }];
  return [{ kind, ...(row.date ? { date: row.date } : {}), ...(row.time ? { time: row.time } : {}) }];
}

/** 로그 줄 → 글·통화 평가 세트. 정답이 있는 손님 연락만 사례가 되고, 사례마다 그 시각을 '지금'으로 둔다. */
export function buildSuites(rows: readonly LogRow[], menuNames: string[]) {
  const texts: TextCase[] = [];
  const calls: { id: string; tag: string; startedAt: string; transcript: string[]; expect: ExpectedAction[] }[] = [];
  rows.forEach((row, i) => {
    if (row.from !== 'customer' || row.label === null) return;
    const id = `L${String(i + 1).padStart(4, '0')}`;
    const tag = `${row.channel}·${row.label}`;
    if (row.channel === 'call') {
      calls.push({ id, tag, startedAt: new Date(ms(row.at)).toISOString(), transcript: row.text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean), expect: callExpect(row) });
      return;
    }
    const thread = rows.slice(0, i).filter((p) => p.person === row.person && ms(row.at) - ms(p.at) <= 14 * DAY_MS).slice(-10)
      .map((p) => ({ at: p.at, channel: p.channel, from: p.from, text: p.channel === 'call' ? p.text.slice(0, 300) : p.text }));
    texts.push({ id, tag, now: `${row.at}:00+09:00`, knownCustomer: row.known, channel: row.channel, text: row.text, ...(thread.length ? { thread } : {}), expect: { actions: textExpect(row) } });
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
  // 결과에도 원문이 들어가므로 저장소 밖에만 쓴다 — 폴더를 만들기 전에 막는다.
  const rel = relative(realpathSync(REPO_ROOT), resolve(outDir));
  if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) { console.error('결과 폴더는 저장소 밖에 두세요(공개 저장소).'); process.exit(2); }
  mkdirSync(outDir, { recursive: true });
  const menusAt = args.indexOf('--menus');
  const menus = menusAt >= 0 ? (args[menusAt + 1] ?? '').split(',').map((m) => m.trim()).filter(Boolean) : [];
  const { rows, skipped } = readLog(parseCsv(readFileSync(input.path, 'utf8')));
  const { texts, calls } = buildSuites(rows, menus);
  const dir = realpathSync(resolve(outDir));
  writeFileSync(join(dir, 'log-texts.json'), JSON.stringify(texts, null, 1));
  writeFileSync(join(dir, 'log-calls.json'), JSON.stringify(calls, null, 1));
  const count = (l: Label) => rows.filter((r) => r.from === 'customer' && r.label === l).length;
  console.log(`읽은 줄 ${rows.length} · 못 읽은 줄 ${skipped.length}${skipped.length ? ` (CSV ${skipped.slice(0, 20).join(', ')}번째 줄)` : ''}`);
  console.log(`글 사례 ${texts.cases.length} · 통화 사례 ${calls.calls.length} · 정답 신규 ${count('create')} 변경 ${count('change')} 취소 ${count('cancel')} 문의 ${count('inquiry')} 무관 ${count('none')}`);
  console.log(`쓴 파일: ${join(dir, 'log-texts.json')}, ${join(dir, 'log-calls.json')}`);
}
