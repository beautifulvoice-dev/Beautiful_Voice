// 글 판정 평가 세트(texts.json) 채점 — 모델 비교(설계 5-1) 확인용. 모델 키가 필요해 CI에서는 돌리지 않는다.
// 실행: BV_LLM_BASE_URL=… BV_LLM_API_KEY=… BV_LLM_MODEL=… pnpm --filter @bv/judgment eval:texts [--runs 3] [--no-context]
// 서버와 같은 환경 변수 이름(BV_LLM_*)을 쓴다. OpenAI 호환 /chat/completions, 온도 0.1(설계 5-1), 서버(llm-client)처럼 strict 구조화 출력.
// 구조화 출력을 못 받는 모델은 BV_LLM_STRUCTURED=0(지시문에 스키마를 붙임).
// 공급자 오류·시간 초과(기본 25초, BV_EVAL_TIMEOUT_MS)는 한 번 다시 묻고, 그래도 실패하면 판정 오답과 따로 센다.
// 원본 칸 채점과 함께 카드 기준 채점(card-score.ts — 원장에게 뜨는 카드가 같은지)도 낸다.
// 기본은 합성 세트. 가명 처리한 실제 파일은 --file <저장소 밖 경로>(설계 8절, 12/19 PM). 화면엔 정오답·틀린 칸 이름만.
import { buildTextJudgmentRequest, readTextJudgmentAnswer } from '../src/text-judgment.ts';
import { scoreText } from './score.ts';
import { failText, readSuite, realDataBlocked, suitePath } from './suite-file.ts';
import { caseBundle, summarize, type RunRow, type TextSuite } from './text-cases.ts';
import { scoreCaseCards } from './card-score.ts';

const { BV_LLM_BASE_URL: base, BV_LLM_API_KEY: key, BV_LLM_MODEL: model } = process.env;
if (!base || !key || !model) {
  console.error('BV_LLM_BASE_URL·BV_LLM_API_KEY·BV_LLM_MODEL을 넣어 주세요.');
  process.exit(2);
}
const args = process.argv.slice(2);
const input = suitePath(args, new URL('./texts.json', import.meta.url));
const blocked = realDataBlocked(input.external);
if (blocked) {
  console.error(blocked);
  process.exit(2);
}
const suite = readSuite<TextSuite>(input.path);
const runsArg = args.indexOf('--runs');
const runCount = runsArg >= 0 ? Math.max(1, Number(args[runsArg + 1]) || 1) : 3;
const withContext = !args.includes('--no-context');
const structured = process.env.BV_LLM_STRUCTURED !== '0';
const timeoutMs = Number(process.env.BV_EVAL_TIMEOUT_MS) || 25_000;

async function ask(system: string, user: string, schema: unknown): Promise<string> {
  const res = await fetch(`${base!.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
    body: JSON.stringify({
      model, temperature: 0.1,
      messages: [{ role: 'system', content: structured ? system : `${system}\n\nJSON 스키마:\n${JSON.stringify(schema)}` }, { role: 'user', content: user }],
      ...(structured ? { response_format: { type: 'json_schema', json_schema: { name: 'judgment', strict: true, schema } } } : {}),
    }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
  return data.choices?.[0]?.message?.content ?? '';
}

/** 공급자 오류·시간 초과는 한 번 더 묻는다. 형식 오류(답은 왔는데 못 읽음)는 다시 묻지 않는다 — 판정 실력이라서. */
async function askOnceMore(system: string, user: string, schema: unknown): Promise<string> {
  try {
    return await ask(system, user, schema);
  } catch {
    await new Promise((r) => setTimeout(r, 2_000));
    return ask(system, user, schema);
  }
}

const runs: RunRow[][] = [];
for (let n = 1; n <= runCount; n += 1) {
  const run: RunRow[] = [];
  for (const item of suite.cases) {
    const request = buildTextJudgmentRequest(caseBundle(suite, item, withContext));
    const started = Date.now();
    let wrong: string[] | null = null;
    let refersToWrong: boolean | null = null;
    let cardWrong: string[] | null = null;
    let infra = false;
    try {
      const parsed = readTextJudgmentAnswer(await askOnceMore(request.system, request.user, request.jsonSchema), request);
      if (parsed.ok) {
        wrong = scoreText(item.expect, parsed.value);
        if (withContext) cardWrong = scoreCaseCards(suite, item, parsed.value, request.openItemMap);
        if (item.expect.actions.some((a) => a.refersTo !== undefined)) refersToWrong = wrong.some((w) => w.endsWith('.refersTo') || w.startsWith('actions:'));
      }
    } catch (error) {
      infra = true;
      console.log(`${item.id} 공급자 실패 ${failText(error)}`);
    }
    const ms = Date.now() - started;
    run.push({ id: item.id, wrong, refersToWrong, ms, infra, cardWrong });
    const verdict = infra ? '공급자 실패' : wrong === null ? '형식 오류' : wrong.length === 0 ? '정답' : `오답 ${wrong.join(', ')}`;
    const card = cardWrong === null ? '' : cardWrong.length === 0 ? ' · 카드 정답' : ` · 카드 오답 ${cardWrong.join(', ')}`;
    console.log(`[${n}] ${item.id} ${item.tag}: ${verdict}${card} (${ms}ms)`);
  }
  runs.push(run);
}

const s = summarize(suite, runs);
const pct = (a: number, b: number) => (b === 0 ? '-' : `${((a / b) * 100).toFixed(1)}%`);
console.log(`\n${model} · 맥락 ${withContext ? '있음' : '없음'} · ${runCount}번`);
console.log(`판정 정확도 ${pct(s.correct, s.cases)} (${s.correct}/${s.cases}, 통과선 95%)`);
console.log(`  공급자 실패 뺀 정확도 ${pct(s.correct, s.answered)} (${s.correct}/${s.answered}, 공급자 실패 ${s.infraErrors}번 — 다시 물어도 실패)`);
if (withContext) console.log(`  카드 기준 정확도 ${pct(s.cardCorrect, s.answered)} (${s.cardCorrect}/${s.answered}, 원장에게 뜨는 카드가 같음)`);
console.log(`refersTo 정확도 ${pct(s.refersToRight, s.refersToTotal)} (통과선 90%)`);
console.log(`형식 오류 ${pct(s.formatErrors, s.cases)} (통과선 2%)`);
console.log(`답이 흔들린 사례 ${s.flips}/${suite.cases.length} (통과선 5%)`);
console.log(`응답 p95 ${s.p95Ms ?? '-'}ms (통과선 10,000ms, 답 받은 회차만)`);
