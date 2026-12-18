const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const { LlmClient, LlmUnavailableError, llmTargetsFromEnv } = require('../dist/agent/llm-client.js');

// A4 모델 호출. 실제 공급자는 부르지 않는다(가짜 fetch). 요청 글은 합성이다.
const primary = { baseUrl: 'https://primary.invalid/v1', apiKey: 'test-key-primary', model: 'primary-model', structured: true };
const fallback = { baseUrl: 'https://fallback.invalid/v1', apiKey: 'test-key-fallback', model: 'fallback-model', structured: false };
const request = { system: '지시문', user: '지금 연락: 합성 글', jsonSchema: { type: 'object' } };
const ok = (content = '{"ok":true}') => new Response(JSON.stringify({
  choices: [{ message: { content } }], usage: { prompt_tokens: 1200, completion_tokens: 80 },
}), { status: 200, headers: { 'content-type': 'application/json' } });

function fakeFetch(responses) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body), auth: init.headers.authorization });
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return next;
  };
  return { impl, calls };
}

describe('LlmClient', () => {
  it('주 모델을 온도 0.1·구조화 출력으로 부르고 토큰 수를 돌려준다', async () => {
    const { impl, calls } = fakeFetch([ok()]);
    const answer = await new LlmClient({ primary, fallback }, impl).complete(request);
    assert.equal(calls[0].url, 'https://primary.invalid/v1/chat/completions');
    assert.equal(calls[0].body.temperature, 0.1);
    assert.equal(calls[0].body.response_format.type, 'json_schema');
    assert.equal(calls[0].auth, 'Bearer test-key-primary');
    assert.deepEqual({ ...answer, latencyMs: 0 }, { text: '{"ok":true}', model: 'primary-model', fallback: false, latencyMs: 0, inputTokens: 1200, outputTokens: 80 });
  });

  it('인프라 실패는 LlmUnavailableError(코드만), 3번 잇달아 실패하면 3분 동안 예비 모델', async () => {
    let now = 1_000_000;
    const { impl, calls } = fakeFetch([
      new Response('', { status: 503 }), new TypeError('fetch failed'), new Response('', { status: 429 }), ok(), ok(),
    ]);
    const client = new LlmClient({ primary, fallback }, impl, () => now);
    for (const code of ['http_503', 'network', 'http_429']) {
      await assert.rejects(client.complete(request), (e) => e instanceof LlmUnavailableError && e.code === code);
    }
    const viaFallback = await client.complete(request);
    assert.equal(viaFallback.fallback, true);
    assert.equal(calls[3].url, 'https://fallback.invalid/v1/chat/completions');
    assert.equal(calls[3].body.response_format, undefined, '구조화 출력을 못 받는 예비 모델은 지시문에 스키마를 붙인다');
    assert.match(calls[3].body.messages[0].content, /JSON 스키마:/);
    now += 3 * 60_000;
    assert.equal((await client.complete(request)).fallback, false, '3분 뒤에는 주 모델로 돌아간다');
  });

  it('성공하면 실패 횟수를 다시 센다', async () => {
    const { impl } = fakeFetch([new Response('', { status: 500 }), new Response('', { status: 500 }), ok(), new Response('', { status: 500 }), ok()]);
    const client = new LlmClient({ primary, fallback }, impl);
    await assert.rejects(client.complete(request));
    await assert.rejects(client.complete(request));
    await client.complete(request);
    await assert.rejects(client.complete(request));
    assert.equal((await client.complete(request)).fallback, false);
  });

  it('빈 답은 no_content, 키가 없으면 missing_api_key', async () => {
    const { impl } = fakeFetch([ok('  ')]);
    await assert.rejects(new LlmClient({ primary, fallback: null }, impl).complete(request), (e) => e.code === 'no_content');
    const none = new LlmClient({ primary: null, fallback: null }, impl);
    assert.equal(none.configured, false);
    await assert.rejects(none.complete(request), (e) => e.code === 'missing_api_key');
  });

  it('오류 메시지에 요청 글·키가 없다', async () => {
    const { impl } = fakeFetch([new Response('합성 글 echo', { status: 400 })]);
    await assert.rejects(new LlmClient({ primary, fallback: null }, impl).complete(request), (e) => {
      assert.ok(!e.message.includes('합성') && !e.message.includes('test-key'));
      return true;
    });
  });

  it('환경 변수: 세 값이 다 있어야 그 모델을 쓴다', () => {
    const targets = llmTargetsFromEnv({
      BV_LLM_BASE_URL: 'https://p.invalid/v1/', BV_LLM_API_KEY: 'k', BV_LLM_MODEL: 'm',
      BV_LLM_FALLBACK_BASE_URL: 'https://f.invalid/v1', BV_LLM_FALLBACK_API_KEY: 'k2', BV_LLM_FALLBACK_STRUCTURED: '0',
    });
    assert.deepEqual(targets.primary, { baseUrl: 'https://p.invalid/v1', apiKey: 'k', model: 'm', structured: true });
    assert.equal(targets.fallback, null);
  });
});
