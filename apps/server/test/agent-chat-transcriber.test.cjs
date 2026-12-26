const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const { ChatTranscriber, audioFormat, withoutAmrSid, sttTargetFromEnv, STT_TIMEOUT_MS, NO_SPEECH } = require('../dist/agent/chat-transcriber.js');
const { TranscriberUnavailableError } = require('../dist/agent/transcriber.js');

// A11 받아쓰기 공급자. 실제 공급자·저장소는 부르지 않는다(가짜 fetch·가짜 저장소). 녹음은 합성 바이트다.
const target = { baseUrl: 'https://stt.invalid/v1', apiKey: 'test-key-stt', model: 'stt-model' };
const input = { shopId: 'shop', contactId: 'contact', fileKey: 'recordings/shop/contact/abc.m4a', durationMs: 60_000 };
const audio = Buffer.from('synthetic-audio-bytes');
const reader = (over = {}) => ({ get: async (key) => { reader.lastKey = key; return { data: audio, mimeType: 'audio/mp4', ...over }; } });
const answer = (content, status = 200) => new Response(JSON.stringify({ choices: [{ message: { content } }] }),
  { status, headers: { 'content-type': 'application/json' } });
function fakeFetch(response) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body), auth: init.headers.authorization, signal: init.signal });
    if (response instanceof Error) throw response;
    return response;
  };
  return { impl, calls };
}
const code = (promise) => promise.then(() => null, (e) => { assert.ok(e instanceof TranscriberUnavailableError, String(e)); return e.code; });

describe('ChatTranscriber', () => {
  it('저장소의 녹음을 input_audio(base64·형식)로 온도 0에 보내고 받아쓴 글을 돌려준다', async () => {
    const { impl, calls } = fakeFetch(answer('  원장: 네 피부관리실입니다\n손님: 토요일 3시 30분 되나요  '));
    const result = await new ChatTranscriber(target, reader(), impl).transcribe(input);
    assert.deepEqual(result, { text: '원장: 네 피부관리실입니다\n손님: 토요일 3시 30분 되나요', model: 'stt-model' });
    assert.equal(reader.lastKey, input.fileKey);
    assert.equal(calls[0].url, 'https://stt.invalid/v1/chat/completions');
    assert.equal(calls[0].auth, 'Bearer test-key-stt');
    assert.equal(calls[0].body.model, 'stt-model');
    assert.equal(calls[0].body.temperature, 0);
    const [prompt, sound] = calls[0].body.messages[0].content;
    assert.equal(prompt.type, 'text');
    assert.match(prompt.text, /\[NO_SPEECH\]/);
    assert.deepEqual(sound, { type: 'input_audio', input_audio: { data: audio.toString('base64'), format: 'mp3' } });
    assert.ok(calls[0].signal, '시간 제한이 있다');
    assert.ok(STT_TIMEOUT_MS < 180_000, '판정 임대(3분) 안에 끝난다');
  });

  it('말소리 없음 표식·빈 답은 null(call_no_speech), 표식 뒤에 글이 붙으면 글만', async () => {
    for (const content of [NO_SPEECH, ` ${NO_SPEECH} `, '   ']) {
      const { impl } = fakeFetch(answer(content));
      assert.equal((await new ChatTranscriber(target, reader(), impl).transcribe(input)).text, null);
    }
    const { impl } = fakeFetch(answer(`${NO_SPEECH} 여보세요`));
    assert.equal((await new ChatTranscriber(target, reader(), impl).transcribe(input)).text, '여보세요');
  });

  it('일시 실패는 코드만: 설정 없음·녹음 못 읽음·빈 녹음·연결 실패·시간 초과·5xx·429·이상한 답', async () => {
    assert.equal(await code(new ChatTranscriber(null, reader(), fakeFetch(answer('x')).impl).transcribe(input)), 'missing_api_key');
    assert.equal(await code(new ChatTranscriber(target, { get: async () => { throw new Error('NoSuchKey'); } }, fakeFetch(answer('x')).impl).transcribe(input)), 'file_unavailable');
    assert.equal(await code(new ChatTranscriber(target, reader({ data: Buffer.alloc(0) }), fakeFetch(answer('x')).impl).transcribe(input)), 'file_unavailable');
    assert.equal(await code(new ChatTranscriber(target, reader(), fakeFetch(new TypeError('fetch failed')).impl).transcribe(input)), 'provider_error');
    const timeout = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    assert.equal(await code(new ChatTranscriber(target, reader(), fakeFetch(timeout).impl).transcribe(input)), 'timeout');
    for (const status of [500, 429, 400]) {
      assert.equal(await code(new ChatTranscriber(target, reader(), fakeFetch(answer('x', status)).impl).transcribe(input)), 'provider_error');
    }
    const odd = new Response('not json', { status: 200 });
    assert.equal(await code(new ChatTranscriber(target, reader(), fakeFetch(odd).impl).transcribe(input)), 'provider_error');
  });

  it('형식: 공급자가 받는 이름은 wav·mp3뿐 — 폰 녹음(m4a)도 mp3로 적는다', () => {
    for (const mime of ['audio/wav', 'audio/x-wav', 'audio/wave', 'AUDIO/WAV; codecs=1']) assert.equal(audioFormat(mime), 'wav');
    for (const mime of ['audio/mpeg', 'audio/mp4', 'audio/mp4; codecs=mp4a.40.2', 'audio/x-m4a', 'audio/aac', 'audio/amr', 'audio/3gpp', null]) {
      assert.equal(audioFormat(mime), 'mp3', String(mime));
    }
  });

  it('AMR 통화 녹음은 무음 설명(SID) 조각만 빈 조각으로 바꿔 보낸다 — 있으면 공급자가 파일 전체를 거절한다', async () => {
    const frame = (type, size) => Buffer.concat([Buffer.from([(type << 3) | 4]), Buffer.alloc(size - 1, type + 1)]);
    const empty = frame(15, 1);
    for (const [head, speech, sid] of [['#!AMR-WB\n', frame(8, 61), frame(9, 6)], ['#!AMR\n', frame(7, 32), frame(8, 6)]]) {
      const magic = Buffer.from(head, 'latin1');
      const recorded = Buffer.concat([magic, speech, sid, empty, speech]);
      const expected = Buffer.concat([magic, speech, empty, empty, speech]);
      const { impl, calls } = fakeFetch(answer('여보세요'));
      await new ChatTranscriber(target, reader({ data: recorded, mimeType: 'audio/amr-wb' }), impl).transcribe(input);
      assert.equal(calls[0].body.messages[0].content[1].input_audio.data, expected.toString('base64'), head);
      // 구조가 어긋난 파일(잘린 조각·없는 종류)은 손대지 않는다.
      for (const broken of [recorded.subarray(0, -1), Buffer.concat([magic, sid, frame(12, 1)])]) assert.equal(withoutAmrSid(broken), broken);
    }
    assert.equal(withoutAmrSid(audio), audio);
  });

  it('설정: BV_STT_* 셋이 한 묶음, 셋 다 비면 BV_LLM_* 묶음, 일부만 채우면 null(섞지 않음)', () => {
    const llm = { BV_LLM_BASE_URL: 'https://llm.invalid/v1/', BV_LLM_API_KEY: 'llm-key', BV_LLM_MODEL: 'llm-model' };
    const stt = { BV_STT_BASE_URL: 'https://stt.invalid/v1', BV_STT_API_KEY: 'stt-key', BV_STT_MODEL: 'stt-model' };
    assert.deepEqual(sttTargetFromEnv(llm), { baseUrl: 'https://llm.invalid/v1', apiKey: 'llm-key', model: 'llm-model' });
    assert.deepEqual(sttTargetFromEnv({ ...llm, ...stt }), { baseUrl: 'https://stt.invalid/v1', apiKey: 'stt-key', model: 'stt-model' });
    assert.deepEqual(sttTargetFromEnv({ ...llm, BV_STT_BASE_URL: ' ', BV_STT_API_KEY: '', BV_STT_MODEL: '' }), sttTargetFromEnv(llm));
    // 일부만 채우면 판정 값으로 메우지 않고 끈다.
    assert.equal(sttTargetFromEnv({ ...llm, BV_STT_BASE_URL: 'https://stt.invalid/v1' }), null);
    assert.equal(sttTargetFromEnv({ ...llm, BV_STT_MODEL: 'stt-model' }), null);
    assert.equal(sttTargetFromEnv({ ...llm, BV_STT_BASE_URL: 'https://stt.invalid/v1', BV_STT_MODEL: 'stt-model' }), null);
    assert.equal(sttTargetFromEnv({}), null);
  });

  it('주소만 바꾸면 받아쓰기 요청을 만들지 않는다 — 판정 키로 새 주소에 녹음을 보내지 않음', () => {
    const env = { BV_LLM_BASE_URL: 'https://llm.invalid/v1', BV_LLM_API_KEY: 'llm-key', BV_LLM_MODEL: 'llm-model', BV_STT_BASE_URL: 'https://stt.invalid/v1' };
    const { impl, calls } = fakeFetch(answer('안녕하세요'));
    const sttTarget = sttTargetFromEnv(env);
    // 스케줄러는 null이면 ChatTranscriber를 만들지 않는다(받아쓰기 끔). 요청은 하나도 나가지 않는다.
    const made = sttTarget ? new ChatTranscriber(sttTarget, reader(), impl) : null;
    assert.equal(made, null);
    assert.equal(calls.length, 0);
  });
});
