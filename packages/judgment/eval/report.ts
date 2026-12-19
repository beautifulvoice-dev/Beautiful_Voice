// 평가 리포트 — 결과 파일(results.ts) 여러 개를 HTML 한 장으로. 모델을 부르지 않는 순수 함수.
// 보여 주는 것: 통과선 대비 요약(설계 5-1), 사례별 정답 횟수(모델끼리 나란히), 틀린 칸 종류별 개수, 걸린 시간.
// 손님 글·모델 답 글은 결과 파일에 없으므로 리포트에도 없다. 실제(가명) 결과는 태그 없이 사례 id만.
import type { EvalRecord } from './results.ts';
import { summarize } from './text-cases.ts';

/** 설계 5-1 통과선. 통화 세트는 정확도만 본다. */
export const PASS = { accuracy: 0.95, refersTo: 0.9, formatErrors: 0.02, flips: 0.05, p95Ms: 10_000 } as const;

export interface RecordSummary {
  label: string;
  accuracy: number | null;
  refersTo: number | null;
  formatErrors: number | null;
  flips: number;
  flipRate: number | null;
  p50Ms: number | null;
  p95Ms: number | null;
  runs: number;
  cases: number;
}

const ratio = (a: number, b: number) => (b === 0 ? null : a / b);

export function recordLabel(r: EvalRecord): string {
  return `${r.model} · ${r.suite === 'texts' ? '글' : '통화'} · 맥락 ${r.withContext ? '있음' : '없음'} · ${r.runs.length}번`;
}

export function summarizeRecord(r: EvalRecord): RecordSummary {
  const s = summarize({ cases: r.cases }, r.runs);
  const ms = r.runs.flat().map((x) => x.ms).sort((a, b) => a - b);
  return {
    label: recordLabel(r),
    accuracy: ratio(s.correct, s.cases),
    refersTo: ratio(s.refersToRight, s.refersToTotal),
    formatErrors: ratio(s.formatErrors, s.cases),
    flips: s.flips,
    flipRate: ratio(s.flips, r.cases.length),
    p50Ms: ms.length === 0 ? null : ms[Math.min(ms.length - 1, Math.ceil(ms.length * 0.5) - 1)]!,
    p95Ms: s.p95Ms,
    runs: r.runs.length,
    cases: r.cases.length,
  };
}

/** "[0].kind" → "kind", "actions:count(1≠2)" → "actions:count". 형식 오류는 따로 센다. */
export function fieldOf(wrong: string): string {
  const field = wrong.replace(/^\[\d+\]\./, '');
  return field.startsWith('actions:count') ? 'actions:count' : field;
}

export const FIELD_NAMES: Record<string, string> = {
  kind: '종류', date: '날짜', time: '시각', refersTo: '가리킨 카드·예약', agreement: '합의 단계', target: '대상 예약',
  threadState: '대화 상태', nameHint: '이름', 'actions:count': '할 일 개수', format: '형식 오류·호출 실패',
};

/** 틀린 칸 종류별 횟수(모든 실행 합). 많은 순. */
export function wrongFields(r: EvalRecord): [string, number][] {
  const counts = new Map<string, number>();
  for (const run of r.runs.flat()) {
    const fields = run.wrong === null ? ['format'] : [...new Set(run.wrong.map(fieldOf))];
    for (const f of fields) counts.set(f, (counts.get(f) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

/** 사례 하나가 몇 번 맞았는지와 틀린 칸(실행마다 다르면 모두). */
export function caseResult(r: EvalRecord, id: string): { right: number; total: number; fields: string[]; flipped: boolean } | null {
  const rows = r.runs.map((run) => run.find((x) => x.id === id)).filter((x) => x !== undefined);
  if (rows.length === 0) return null;
  const keys = new Set(rows.map((x) => (x.wrong === null ? 'format' : x.wrong.join(','))));
  const fields = [...new Set(rows.flatMap((x) => (x.wrong === null ? ['format'] : x.wrong.map(fieldOf))))];
  return { right: rows.filter((x) => x.wrong !== null && x.wrong.length === 0).length, total: rows.length, fields, flipped: keys.size > 1 };
}

/** 매장 시간대(Asia/Seoul)로 "2026-12-20 10:00". */
const kst = (d: Date) => `${new Date(d.getTime() + 9 * 3_600_000).toISOString().slice(0, 16).replace('T', ' ')} (서울)`;
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const pct = (v: number | null) => (v === null ? '–' : `${(v * 100).toFixed(1)}%`);
const msText = (v: number | null) => (v === null ? '–' : `${v.toLocaleString('en-US')}ms`);

/** 통과 여부 표시. 값이 없으면 회색. */
function badge(ok: boolean | null, text: string): string {
  const cls = ok === null ? 'na' : ok ? 'pass' : 'fail';
  return `<span class="badge ${cls}">${esc(text)}</span>`;
}

function summaryTable(records: readonly EvalRecord[]): string {
  const rows = records.map((r) => {
    const s = summarizeRecord(r);
    const texts = r.suite === 'texts';
    return `<tr><th scope="row">${esc(s.label)}</th>
      <td>${badge(s.accuracy === null ? null : s.accuracy >= PASS.accuracy, pct(s.accuracy))}</td>
      <td>${texts ? badge(s.refersTo === null ? null : s.refersTo >= PASS.refersTo, pct(s.refersTo)) : '–'}</td>
      <td>${texts ? badge(s.formatErrors === null ? null : s.formatErrors <= PASS.formatErrors, pct(s.formatErrors)) : '–'}</td>
      <td>${s.runs > 1 ? badge(s.flipRate === null ? null : s.flipRate <= PASS.flips, `${s.flips}/${s.cases}`) : '–'}</td>
      <td>${msText(s.p50Ms)}</td>
      <td>${texts ? badge(s.p95Ms === null ? null : s.p95Ms <= PASS.p95Ms, msText(s.p95Ms)) : msText(s.p95Ms)}</td></tr>`;
  }).join('\n');
  return `<table class="summary"><thead><tr><th>실행</th><th>판정 정확도<br><small>통과선 95% 이상</small></th>
    <th>refersTo 정확도<br><small>90% 이상</small></th><th>형식 오류<br><small>2% 이하</small></th>
    <th>답이 흔들린 사례<br><small>5% 이하</small></th><th>응답 p50</th><th>응답 p95<br><small>10초 이하</small></th></tr></thead>
    <tbody>${rows}</tbody></table>`;
}

function caseTable(records: readonly EvalRecord[]): string {
  const ids: { id: string; tag: string | null }[] = [];
  for (const r of records) for (const c of r.cases) if (!ids.some((x) => x.id === c.id)) ids.push(c);
  const head = records.map((r, i) => `<th title="${esc(recordLabel(r))}">실행 ${i + 1}</th>`).join('');
  const rows = ids.map(({ id, tag }) => {
    const cells = records.map((r) => {
      const c = caseResult(r, id);
      if (c === null) return '<td class="cell na">–</td>';
      const level = c.right === c.total ? 'pass' : c.right === 0 ? 'fail' : 'part';
      const why = c.fields.map((f) => FIELD_NAMES[f] ?? f).join(', ');
      return `<td class="cell ${level}" title="${esc(why)}">${c.right}/${c.total}${c.flipped ? ' <span class="flip">흔들림</span>' : ''}${
        c.fields.length > 0 ? `<div class="why">${esc(why)}</div>` : ''}</td>`;
    }).join('');
    return `<tr><th scope="row"><code>${esc(id)}</code>${tag === null ? '' : ` <span class="tag">${esc(tag)}</span>`}</th>${cells}</tr>`;
  }).join('\n');
  return `<table class="cases"><thead><tr><th>사례</th>${head}</tr></thead><tbody>${rows}</tbody></table>`;
}

function fieldBars(records: readonly EvalRecord[]): string {
  return records.map((r, i) => {
    const fields = wrongFields(r);
    const total = r.runs.flat().length;
    const bars = fields.length === 0 ? '<p class="muted">틀린 칸 없음</p>' : fields.map(([f, n]) => `<div class="bar-row">
      <span class="bar-label">${esc(FIELD_NAMES[f] ?? f)}</span>
      <span class="bar"><span style="width:${((n / Math.max(1, total)) * 100).toFixed(1)}%"></span></span>
      <span class="bar-n">${n}</span></div>`).join('');
    return `<section class="fields"><h3>실행 ${i + 1} <small>${esc(recordLabel(r))} · 판정 ${total}번 중</small></h3>${bars}</section>`;
  }).join('\n');
}

/** 결과 파일들 → HTML 문서 한 장. */
export function buildReport(records: readonly EvalRecord[], generatedAt: Date = new Date()): string {
  const external = records.some((r) => r.external);
  return `<!DOCTYPE html>
<html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>에이전트 판정 평가 리포트</title>
<style>
  :root { --ink:#1f2328; --soft:#59636e; --line:#d8dee4; --pass:#1a7f37; --pass-bg:#dafbe1; --fail:#cf222e; --fail-bg:#ffebe9; --part-bg:#fff8c5; --na-bg:#f6f8fa; }
  body { font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Apple SD Gothic Neo", "Noto Sans KR", sans-serif; color: var(--ink); margin: 0; padding: 24px; max-width: 1200px; }
  h1 { font-size: 22px; margin: 0 0 4px; } h2 { font-size: 17px; margin: 32px 0 8px; } h3 { font-size: 14px; margin: 16px 0 6px; }
  small, .muted { color: var(--soft); font-weight: normal; }
  .scroll { overflow-x: auto; } table { border-collapse: collapse; width: 100%; min-width: 720px; }
  .summary th[scope=row], .cases th[scope=row] { min-width: 220px; } th, td { border: 1px solid var(--line); padding: 6px 8px; text-align: left; vertical-align: top; }
  thead th { background: var(--na-bg); font-size: 13px; }
  .badge { display: inline-block; padding: 1px 8px; border-radius: 10px; font-weight: 600; }
  .badge.pass { background: var(--pass-bg); color: var(--pass); } .badge.fail { background: var(--fail-bg); color: var(--fail); } .badge.na { background: var(--na-bg); color: var(--soft); }
  .cell { text-align: center; font-weight: 600; white-space: nowrap; } .cell.pass { background: var(--pass-bg); } .cell.fail { background: var(--fail-bg); }
  .cell.part { background: var(--part-bg); } .cell.na { background: var(--na-bg); color: var(--soft); }
  .why { font-size: 11px; font-weight: normal; color: var(--soft); white-space: normal; }
  .flip { font-size: 11px; color: var(--fail); } .tag { color: var(--soft); font-weight: normal; }
  .bar-row { display: grid; grid-template-columns: 140px 1fr 40px; gap: 8px; align-items: center; margin: 3px 0; }
  .bar { background: var(--na-bg); height: 12px; border-radius: 6px; overflow: hidden; } .bar span { display: block; height: 100%; background: var(--fail); }
  .bar-n { text-align: right; color: var(--soft); } .note { background: var(--na-bg); padding: 8px 12px; border-radius: 6px; }
</style></head><body>
<h1>에이전트 판정 평가 리포트</h1>
<p class="muted">만든 시각 ${esc(kst(generatedAt))} · 실행 ${records.length}개 · 통과선은 설계 5-1</p>
<p class="note">사례 id·${external ? '' : '태그·'}틀린 칸 이름·걸린 시간만 담았어요. 손님 글과 모델 답은 없어요.${external ? ' 실제(가명) 자료 결과가 있어 태그는 빼고 id만 보여요.' : ''}</p>
<h2>요약</h2>
<div class="scroll">${summaryTable(records)}</div>
<h2>사례별 결과 <small>맞은 횟수/돌린 횟수 · 칸에 마우스를 올리면 틀린 칸</small></h2>
<div class="scroll">${caseTable(records)}</div>
<h2>어디서 틀렸나 <small>틀린 칸 종류별 횟수</small></h2>
${fieldBars(records)}
</body></html>
`;
}
