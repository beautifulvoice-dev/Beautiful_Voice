// 합성 통화 10개 채점(S10-2 회귀). 모델 키가 필요해 CI에서는 돌리지 않는다.
// 주의: 옛 통화 지시문(call-judgment.ts) 회귀용이다. 서버는 받아쓴 통화도 글 판정 지시문으로 판정하므로(judge-worker),
// 판정 정확도(통과선 95%)는 eval:texts로 잰다 — 통화 사례(channel: call)가 그 세트에 들어 있다.
// 실행: BV_JUDGMENT_BASE_URL=… BV_JUDGMENT_API_KEY=… BV_JUDGMENT_MODEL=… pnpm --filter @bv/judgment eval:calls
// OpenAI 호환 /chat/completions를 부른다. 구조화 출력을 못 받는 모델은 BV_JUDGMENT_STRUCTURED=0(지시문에 스키마를 붙임).
// 주드 S04 공통 호출부가 생기면 이 최소 호출을 그것으로 바꾼다.
// 기본은 합성 세트. 가명 처리한 실제 파일은 --file <저장소 밖 경로>(설계 8절, 12/19 PM). 화면엔 정오답·틀린 칸 이름만.
import { buildCallJudgmentRequest, readJudgmentAnswer } from '../src/call-judgment.ts';
import { scoreCall, type ExpectedAction } from './score.ts';
import { failText, readSuite, realDataBlocked, suitePath } from './suite-file.ts';

interface EvalCall { id: string; tag: string; startedAt?: string; transcript: string[]; expect: ExpectedAction[] }
const input = suitePath(process.argv.slice(2), new URL('./calls.json', import.meta.url));
const blocked = realDataBlocked(input.external);
if (blocked) {
  console.error(blocked);
  process.exit(2);
}
const suite = readSuite<{ startedAt: string; timeZone: string; calls: EvalCall[] }>(input.path);

const { BV_JUDGMENT_BASE_URL: base, BV_JUDGMENT_API_KEY: key, BV_JUDGMENT_MODEL: model } = process.env;
if (!base || !key || !model) {
  console.error('BV_JUDGMENT_BASE_URL·BV_JUDGMENT_API_KEY·BV_JUDGMENT_MODEL을 넣어 주세요.');
  process.exit(2);
}
const structured = process.env.BV_JUDGMENT_STRUCTURED !== '0';

async function judge(call: EvalCall): Promise<string> {
  const request = buildCallJudgmentRequest({ startedAt: new Date(call.startedAt ?? suite.startedAt), timeZone: suite.timeZone, transcript: call.transcript });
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
for (const call of suite.calls) {
  let line: string;
  try {
    const parsed = readJudgmentAnswer(await judge(call));
    const wrong = parsed.ok ? scoreCall(call.expect, parsed.value.actions) : parsed.errors;
    if (wrong.length === 0) correct += 1;
    line = wrong.length === 0 ? '정답' : `오답 ${wrong.join(', ')}`;
  } catch (error) {
    line = `실패 ${failText(error)}`;
  }
  console.log(`${call.id} ${call.tag}: ${line}`);
}
console.log(`\n${model}: ${correct}/${suite.calls.length}`);
process.exit(correct === suite.calls.length ? 0 : 1);
