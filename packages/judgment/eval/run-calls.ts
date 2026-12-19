// 합성 통화 10개 채점(S10-2 회귀). 모델 키가 필요해 CI에서는 돌리지 않는다.
// 실행: BV_JUDGMENT_BASE_URL=… BV_JUDGMENT_API_KEY=… BV_JUDGMENT_MODEL=… pnpm --filter @bv/judgment eval:calls
// OpenAI 호환 /chat/completions를 부른다. 구조화 출력을 못 받는 모델은 BV_JUDGMENT_STRUCTURED=0(지시문에 스키마를 붙임).
// 주드 S04 공통 호출부가 생기면 이 최소 호출을 그것으로 바꾼다.
// 기본은 합성 세트. 가명 처리한 실제 파일은 --file <저장소 밖 경로>(설계 8절, 12/19 PM). 화면엔 정오답·틀린 칸 이름만.
// 결과는 eval/out/(또는 --out <폴더>)에 JSON으로 남는다 → eval:report로 HTML 리포트.
import { buildCallJudgmentRequest, readJudgmentAnswer } from '../src/call-judgment.ts';
import { scoreCall, type ExpectedAction } from './score.ts';
import { labelArg, outDir, writeRecord, type CaseRun } from './results.ts';
import { failText, readSuite, suitePath } from './suite-file.ts';

interface EvalCall { id: string; tag: string; transcript: string[]; expect: ExpectedAction[] }
const args = process.argv.slice(2);
const source = suitePath(args, new URL('./calls.json', import.meta.url));
const suite = readSuite<{ startedAt: string; timeZone: string; calls: EvalCall[] }>(source.path);
const out = outDir(args);
const runStartedAt = new Date().toISOString();

const { BV_JUDGMENT_BASE_URL: base, BV_JUDGMENT_API_KEY: key, BV_JUDGMENT_MODEL: model } = process.env;
if (!base || !key || !model) {
  console.error('BV_JUDGMENT_BASE_URL·BV_JUDGMENT_API_KEY·BV_JUDGMENT_MODEL을 넣어 주세요.');
  process.exit(2);
}
const structured = process.env.BV_JUDGMENT_STRUCTURED !== '0';

async function judge(call: EvalCall): Promise<string> {
  const request = buildCallJudgmentRequest({ startedAt: new Date(suite.startedAt), timeZone: suite.timeZone, transcript: call.transcript });
  const system = structured ? request.system : `${request.system}\n\nJSON 스키마:\n${JSON.stringify(request.jsonSchema)}`;
  const res = await fetch(`${base!.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model,
      temperature: 0,
      messages: [{ role: 'system', content: system }, { role: 'user', content: request.user }],
      ...(structured ? { response_format: { type: 'json_schema', json_schema: { name: 'judgment', schema: request.jsonSchema } } } : {}),
    }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
  return data.choices?.[0]?.message?.content ?? '';
}

let correct = 0;
const run: CaseRun[] = [];
for (const call of suite.calls) {
  let line: string;
  const started = Date.now();
  let wrong: string[] | null = null;
  try {
    const parsed = readJudgmentAnswer(await judge(call));
    // 형식 오류는 리포트에서 따로 센다(오류 문구는 남기지 않는다).
    wrong = parsed.ok ? scoreCall(call.expect, parsed.value.actions) : null;
    if (wrong !== null && wrong.length === 0) correct += 1;
    line = wrong === null ? '형식 오류' : wrong.length === 0 ? '정답' : `오답 ${wrong.join(', ')}`;
  } catch (error) {
    line = `실패 ${failText(error)}`;
  }
  run.push({ id: call.id, wrong, refersToWrong: null, ms: Date.now() - started });
  console.log(`${call.id} ${call.tag}: ${line}`);
}
console.log(`\n${model}: ${correct}/${suite.calls.length}`);
const saved = writeRecord(out, {
  suite: 'calls', label: labelArg(args), model: model!, withContext: true, external: source.external, startedAt: runStartedAt,
  cases: suite.calls.map((c) => ({ id: c.id, tag: source.external ? null : c.tag })), runs: [run],
});
console.log(`결과 ${saved} — HTML 리포트: pnpm --filter @bv/judgment eval:report`);
process.exit(correct === suite.calls.length ? 0 : 1);
