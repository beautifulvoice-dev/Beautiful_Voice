// 글 판정 평가 세트(texts.json) 채점 — 모델 비교(설계 5-1) 확인용. 모델 키가 필요해 CI에서는 돌리지 않는다.
// 실행: BV_LLM_BASE_URL=… BV_LLM_API_KEY=… BV_LLM_MODEL=… pnpm --filter @bv/judgment eval:texts [--runs 3] [--no-context]
// 서버와 같은 환경 변수 이름(BV_LLM_*)을 쓴다. OpenAI 호환 /chat/completions, 온도 0.1(설계 5-1).
// 구조화 출력을 못 받는 모델은 BV_LLM_STRUCTURED=0(지시문에 스키마를 붙임).
// 기본은 합성 세트. 가명 처리한 실제 파일은 --file <저장소 밖 경로>(설계 8절, 12/19 PM). 화면엔 정오답·틀린 칸 이름만.
// 결과는 eval/out/(또는 --out <폴더>)에 JSON으로 남는다 → eval:report로 HTML 리포트.
import { buildTextJudgmentRequest, readTextJudgmentAnswer } from '../src/text-judgment.ts';
import { scoreText } from './score.ts';
import { labelArg, outDir, writeRecord, type CaseRun } from './results.ts';
import { failText, readSuite, suitePath } from './suite-file.ts';
import { caseBundle, summarize, type TextSuite } from './text-cases.ts';

const { BV_LLM_BASE_URL: base, BV_LLM_API_KEY: key, BV_LLM_MODEL: model } = process.env;
if (!base || !key || !model) {
  console.error('BV_LLM_BASE_URL·BV_LLM_API_KEY·BV_LLM_MODEL을 넣어 주세요.');
  process.exit(2);
}
const args = process.argv.slice(2);
const source = suitePath(args, new URL('./texts.json', import.meta.url));
const suite = readSuite<TextSuite>(source.path);
const out = outDir(args);
const startedAt = new Date().toISOString();
const runsArg = args.indexOf('--runs');
const runCount = runsArg >= 0 ? Math.max(1, Number(args[runsArg + 1]) || 1) : 3;
const withContext = !args.includes('--no-context');
const structured = process.env.BV_LLM_STRUCTURED !== '0';

async function ask(system: string, user: string, schema: unknown): Promise<string> {
  const res = await fetch(`${base!.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model, temperature: 0.1,
      messages: [{ role: 'system', content: structured ? system : `${system}\n\nJSON 스키마:\n${JSON.stringify(schema)}` }, { role: 'user', content: user }],
      ...(structured ? { response_format: { type: 'json_schema', json_schema: { name: 'judgment', schema } } } : {}),
    }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
  return data.choices?.[0]?.message?.content ?? '';
}

const runs: CaseRun[][] = [];
for (let n = 1; n <= runCount; n += 1) {
  const run: CaseRun[] = [];
  for (const item of suite.cases) {
    const request = buildTextJudgmentRequest(caseBundle(suite, item, withContext));
    const started = Date.now();
    let wrong: string[] | null = null;
    let refersToWrong: boolean | null = null;
    try {
      const parsed = readTextJudgmentAnswer(await ask(request.system, request.user, request.jsonSchema), request);
      if (parsed.ok) {
        wrong = scoreText(item.expect, parsed.value);
        if (item.expect.actions.some((a) => a.refersTo !== undefined)) refersToWrong = wrong.some((w) => w.endsWith('.refersTo') || w.startsWith('actions:'));
      }
    } catch (error) {
      console.log(`${item.id} 실패 ${failText(error)}`);
    }
    const ms = Date.now() - started;
    run.push({ id: item.id, wrong, refersToWrong, ms });
    console.log(`[${n}] ${item.id} ${item.tag}: ${wrong === null ? '형식 오류' : wrong.length === 0 ? '정답' : `오답 ${wrong.join(', ')}`} (${ms}ms)`);
  }
  runs.push(run);
}

const s = summarize(suite, runs);
const pct = (a: number, b: number) => (b === 0 ? '-' : `${((a / b) * 100).toFixed(1)}%`);
console.log(`\n${model} · 맥락 ${withContext ? '있음' : '없음'} · ${runCount}번`);
console.log(`판정 정확도 ${pct(s.correct, s.cases)} (${s.correct}/${s.cases}, 통과선 95%)`);
console.log(`refersTo 정확도 ${pct(s.refersToRight, s.refersToTotal)} (통과선 90%)`);
console.log(`형식 오류 ${pct(s.formatErrors, s.cases)} (통과선 2%)`);
console.log(`답이 흔들린 사례 ${s.flips}/${suite.cases.length} (통과선 5%)`);
console.log(`응답 p95 ${s.p95Ms ?? '-'}ms (통과선 10,000ms)`);
const saved = writeRecord(out, {
  suite: 'texts', label: labelArg(args), model: model!, withContext, external: source.external, startedAt,
  cases: suite.cases.map((c) => ({ id: c.id, tag: source.external ? null : c.tag })), runs,
});
console.log(`결과 ${saved} — HTML 리포트: pnpm --filter @bv/judgment eval:report`);
