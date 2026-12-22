// 글 판정 평가 세트(texts.json) 채점 — 모델 비교(설계 5-1) 확인용. 모델 키가 필요해 CI에서는 돌리지 않는다.
// 실행: BV_LLM_BASE_URL=… BV_LLM_API_KEY=… BV_LLM_MODEL=… pnpm --filter @bv/judgment eval:texts [--runs 3] [--no-context]
// 서버와 같은 환경 변수 이름(BV_LLM_*)을 쓴다. OpenAI 호환 /chat/completions, 온도 0.1(설계 5-1), 서버(llm-client)처럼 strict 구조화 출력.
// 구조화 출력을 못 받는 모델은 BV_LLM_STRUCTURED=0(지시문에 스키마를 붙임).
// 공급자 오류·시간 초과(기본 25초, BV_EVAL_TIMEOUT_MS)는 한 번 다시 묻고, 그래도 실패하면 판정 오답과 따로 센다.
// 원본 칸 채점과 함께 카드 기준 채점(card-score.ts — 원장에게 뜨는 카드가 같은지)도 낸다.
// --cases X01,X02로 일부만, --retry-format이면 형식 오류 뒤 한 번 더 물어 따로 센다(본 정확도는 첫 답 기준).
// 토큰(usage)과 비용을 적는다. 단가는 라우터 /models의 pricing(1토큰당 달러), 없으면 BV_EVAL_PRICE_IN·OUT(100만 토큰당 달러).
// BV_EVAL_EXTRA='{"reasoning_effort":"low"}'처럼 요청 본문에 칸을 더할 수 있다(모델 비교용).
// 기본은 합성 세트. 가명 처리한 실제 파일은 --file <저장소 밖 경로>(설계 8절, 12/19 PM). 화면엔 정오답·틀린 칸 이름만.
import { buildTextJudgmentRequest, readTextJudgmentAnswer } from '../src/text-judgment.ts';
import { scoreText } from './score.ts';
import { failText, readSuite, realDataBlocked, suitePath } from './suite-file.ts';
import { byGroup, caseBundle, summarize, type RunRow, type TextSuite, type TokenUsage } from './text-cases.ts';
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
const fullSuite = readSuite<TextSuite>(input.path);
const casesArg = args.indexOf('--cases');
const only = casesArg >= 0 ? new Set(String(args[casesArg + 1] ?? '').split(',')) : null;
const suite: TextSuite = only === null ? fullSuite : { ...fullSuite, cases: fullSuite.cases.filter((c) => only.has(c.id)) };
const retryFormat = args.includes('--retry-format');
const extra = JSON.parse(process.env.BV_EVAL_EXTRA || '{}') as Record<string, unknown>;
const runsArg = args.indexOf('--runs');
const runCount = runsArg >= 0 ? Math.max(1, Number(args[runsArg + 1]) || 1) : 3;
const withContext = !args.includes('--no-context');
const structured = process.env.BV_LLM_STRUCTURED !== '0';
const timeoutMs = Number(process.env.BV_EVAL_TIMEOUT_MS) || 25_000;

interface Answer { content: string; usage?: TokenUsage }

async function ask(system: string, user: string, schema: unknown): Promise<Answer> {
  const res = await fetch(`${base!.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
    body: JSON.stringify({
      model, temperature: 0.1,
      messages: [{ role: 'system', content: structured ? system : `${system}\n\nJSON 스키마:\n${JSON.stringify(schema)}` }, { role: 'user', content: user }],
      ...(structured ? { response_format: { type: 'json_schema', json_schema: { name: 'judgment', strict: true, schema } } } : {}),
      ...extra,
    }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = (await res.json()) as {
    choices?: { message?: { content?: string } }[];
    usage?: { prompt_tokens?: number; completion_tokens?: number; completion_tokens_details?: { reasoning_tokens?: number } };
  };
  const u = data.usage;
  return {
    content: data.choices?.[0]?.message?.content ?? '',
    usage: u === undefined ? undefined : { input: u.prompt_tokens ?? 0, output: u.completion_tokens ?? 0, reasoning: u.completion_tokens_details?.reasoning_tokens ?? 0 },
  };
}

const addUsage = (a: TokenUsage | undefined, b: TokenUsage | undefined): TokenUsage | undefined =>
  a === undefined ? b : b === undefined ? a : { input: a.input + b.input, output: a.output + b.output, reasoning: a.reasoning + b.reasoning };

/** 1토큰당 달러. 라우터 /models의 pricing을 먼저, 없으면 환경 변수(100만 토큰당). 모르면 null. */
async function price(): Promise<{ input: number; output: number; from: string } | null> {
  try {
    const res = await fetch(`${base!.replace(/\/$/, '')}/models`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15_000) });
    const list = ((await res.json()) as { data?: { id: string; pricing?: { prompt?: string; completion?: string } }[] }).data ?? [];
    const p = list.find((m) => m.id === model)?.pricing;
    if (p?.prompt !== undefined && p.completion !== undefined) return { input: Number(p.prompt), output: Number(p.completion), from: '라우터 /models' };
  } catch { /* 환경 변수로 */ }
  const pin = Number(process.env.BV_EVAL_PRICE_IN), pout = Number(process.env.BV_EVAL_PRICE_OUT);
  return pin > 0 && pout > 0 ? { input: pin / 1e6, output: pout / 1e6, from: 'BV_EVAL_PRICE_*' } : null;
}

/** 공급자 오류·시간 초과는 한 번 더 묻는다. 형식 오류(답은 왔는데 못 읽음)는 다시 묻지 않는다 — 판정 실력이라서. */
async function askOnceMore(system: string, user: string, schema: unknown): Promise<Answer> {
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
    let usage: TokenUsage | undefined;
    let retryWrong: string[] | null | undefined;
    let retryInfra = false;
    try {
      const answer = await askOnceMore(request.system, request.user, request.jsonSchema);
      usage = answer.usage;
      const parsed = readTextJudgmentAnswer(answer.content, request);
      if (!parsed.ok && retryFormat) {
        // 다시 묻기가 공급자 오류로 끝나도 첫 답의 형식 오류는 그대로 센다(#382 리뷰).
        try {
          const again = await askOnceMore(request.system, request.user, request.jsonSchema);
          usage = addUsage(usage, again.usage);
          const reparsed = readTextJudgmentAnswer(again.content, request);
          retryWrong = reparsed.ok ? scoreText(item.expect, reparsed.value) : null;
        } catch (error) {
          retryInfra = true;
          console.log(`${item.id} 다시 묻기 공급자 실패 ${failText(error)}`);
        }
      }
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
    run.push({ id: item.id, wrong, refersToWrong, ms, infra, cardWrong, usage, retryWrong, retryInfra });
    const retried = retryInfra ? '(다시 묻기 공급자 실패)' : retryWrong === undefined ? '' : retryWrong === null ? '(다시 물어도 형식 오류)' : retryWrong.length === 0 ? '(다시 물어 정답)' : '(다시 물어 오답)';
    const verdict = infra ? '공급자 실패' : wrong === null ? `형식 오류${retried}` : wrong.length === 0 ? '정답' : `오답 ${wrong.join(', ')}`;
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
if (retryFormat) console.log(`형식 오류 한 번 더 묻기: ${s.fixedByFormatRetry}/${s.formatErrors} 정답 → 정확도 ${pct(s.correct + s.fixedByFormatRetry, s.cases)} · 다시 묻기 공급자 실패 ${s.formatRetryInfra}`);
console.log('\n종류별 정확도');
for (const g of byGroup(suite, runs)) console.log(`  ${g.group} ${pct(g.correct, g.runs)} (${g.correct}/${g.runs})`);
const t = s.tokens;
if (t.calls > 0) {
  const per = (n: number) => Math.round(n / t.calls);
  console.log(`\n토큰(회차 평균, ${t.calls}회차) 입력 ${per(t.input)} · 출력 ${per(t.output)} (그중 생각 ${per(t.reasoning)})`);
  const p = await price();
  if (p === null) console.log('비용: 단가를 몰라 생략(BV_EVAL_PRICE_IN·OUT, 100만 토큰당 달러)');
  else {
    const usd = t.input * p.input + t.output * p.output;
    console.log(`비용(${p.from} 단가) 합계 $${usd.toFixed(4)} · 1회 $${(usd / t.calls).toFixed(6)} · 1,000회 $${((usd / t.calls) * 1000).toFixed(3)}`);
  }
}
