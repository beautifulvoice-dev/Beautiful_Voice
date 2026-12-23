// A4 모델 호출 — OpenAI 호환 /chat/completions 한 번. 공급자·모델은 환경 변수로만 받는다(S-R4, 설계 5절).
// - 주 모델 BV_LLM_*, 예비 모델 BV_LLM_FALLBACK_*. 주 모델이 인프라 실패(연결·시간 초과·5xx·429)를 3번 잇달아 내면
//   3분 동안 예비 모델로 보낸다(파일럿 방식). 형식 오류는 인프라 실패가 아니다 — 판정 작업자가 재시도한다.
// - 온도 0.1, 45초 제한, 구조화 출력(json_schema). 구조화 출력을 못 받는 모델은 BV_LLM_STRUCTURED=0(지시문에 스키마를 붙인다).
// - 시간 초과·5xx는 그 자리에서 한 번 더 묻는다(모델이 오래 생각하거나 공급자가 잠깐 막힌 경우, 12/21 합성 평가 p95 18초).
// - 15초 안에 답이 없으면 같은 질문을 하나 더 보내고 먼저 온 답을 쓴다. 같은 글도 부를 때마다 몇 초~수십 초로 달라져서다.
//   한 연락에 부르는 횟수는 어느 쪽이든 두 번까지다. 늦은 쪽은 끊는다(공급자가 이미 쓴 토큰은 청구될 수 있고 기록에 잡히지 않는다).
//   그래도 실패하면 인프라 실패 한 번으로 센다. 작업자의 3분·10분… 재시도와 통화 3회 종료(DEC-203)는 그대로다.
//   최악 15+45초 = 60초 — 작업자가 연락마다 잡는 임대 3분(LEASE_MS) 안이다.
// - 오류·기록에는 상태 코드와 칸 이름만 남긴다. 요청·응답 글은 로그에 넣지 않는다.
// D-185: ZDR 확인 대기 없이 실제 매장 글도 보낸다(어느 매장을 판정할지는 judge-scheduler가 정한다).

export interface LlmTarget {
  baseUrl: string;
  apiKey: string;
  model: string;
  structured: boolean;
}

export interface LlmRequest {
  system: string;
  user: string;
  jsonSchema: object;
}

export interface LlmAnswer {
  text: string;
  model: string;
  fallback: boolean;
  latencyMs: number;
  inputTokens: number | null;
  outputTokens: number | null;
}

/** 인프라 실패. code는 기록용 짧은 영문 코드다(http_503, timeout, network, no_content). */
export class LlmUnavailableError extends Error {
  constructor(readonly code: string) {
    super(`LLM unavailable: ${code}`);
  }
}

export const LLM_TIMEOUT_MS = 45_000;
export const LLM_HEDGE_MS = 15_000;
const FALLBACK_AFTER_FAILURES = 3;
const FALLBACK_WINDOW_MS = 3 * 60_000;

/** 그 자리에서 한 번 더 물을 실패: 시간 초과와 5xx. 429(한도)·연결 실패·빈 답은 작업자 재시도에 맡긴다. */
const retryNow = (code: string) => code === 'timeout' || /^http_5\d\d$/.test(code);

export function llmTargetsFromEnv(env: NodeJS.ProcessEnv = process.env): { primary: LlmTarget | null; fallback: LlmTarget | null } {
  const read = (prefix: string): LlmTarget | null => {
    const baseUrl = env[`${prefix}_BASE_URL`];
    const apiKey = env[`${prefix}_API_KEY`];
    const model = env[`${prefix}_MODEL`];
    if (!baseUrl || !apiKey || !model) return null;
    return { baseUrl: baseUrl.replace(/\/$/, ''), apiKey, model, structured: env[`${prefix}_STRUCTURED`] !== '0' };
  };
  return { primary: read('BV_LLM'), fallback: read('BV_LLM_FALLBACK') };
}

type CallAnswer = Omit<LlmAnswer, 'fallback' | 'latencyMs'>;

export class LlmClient {
  private primaryFailures = 0;
  private fallbackUntil = 0;

  constructor(
    private readonly targets: { primary: LlmTarget | null; fallback: LlmTarget | null },
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
    private readonly hedgeMs: number = LLM_HEDGE_MS,
  ) {}

  get configured(): boolean {
    return this.targets.primary !== null || this.targets.fallback !== null;
  }

  async complete(request: LlmRequest): Promise<LlmAnswer> {
    const { primary, fallback } = this.targets;
    const useFallback = fallback !== null && (primary === null || this.now() < this.fallbackUntil);
    const target = useFallback ? fallback : primary;
    if (target === null) throw new LlmUnavailableError('missing_api_key');
    const started = this.now();
    try {
      const answer = await this.ask(target, request);
      if (!useFallback) this.primaryFailures = 0;
      // 걸린 시간은 다시 물은 시간까지 합친 값이다 — 원장이 실제로 기다린 시간(#380 리뷰).
      return { ...answer, latencyMs: this.now() - started, fallback: useFallback };
    } catch (error) {
      if (!useFallback && error instanceof LlmUnavailableError) {
        this.primaryFailures += 1;
        if (this.primaryFailures >= FALLBACK_AFTER_FAILURES) {
          this.primaryFailures = 0;
          this.fallbackUntil = this.now() + FALLBACK_WINDOW_MS;
        }
      }
      throw error;
    }
  }

  /** 두 번까지 묻는다: 첫 질문이 hedgeMs 안에 안 끝나면 하나 더, 그 전에 시간 초과·5xx로 끝나면 바로 하나 더. 먼저 온 답을 쓴다. */
  private async ask(target: LlmTarget, request: LlmRequest): Promise<CallAnswer> {
    const stop = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const first = this.call(target, request, stop.signal);
    const slow = new Promise<'slow'>((resolve) => { timer = setTimeout(() => resolve('slow'), this.hedgeMs); });
    try {
      const early = await Promise.race([first, slow]).catch((error: unknown) => {
        if (error instanceof LlmUnavailableError && retryNow(error.code)) return 'failed' as const;
        throw error;
      });
      if (early === 'failed') return await this.call(target, request, stop.signal);
      if (early !== 'slow') return early;
      return await Promise.any([first, this.call(target, request, stop.signal)]).catch((error: unknown) => {
        // 둘 다 실패하면 첫 질문의 실패로 적는다.
        throw error instanceof AggregateError ? error.errors[0] : error;
      });
    } finally {
      clearTimeout(timer);
      stop.abort();
    }
  }

  private async call(target: LlmTarget, request: LlmRequest, stop: AbortSignal): Promise<CallAnswer> {
    const system = target.structured ? request.system : `${request.system}\n\nJSON 스키마:\n${JSON.stringify(request.jsonSchema)}`;
    let res: Response;
    try {
      res = await this.fetchImpl(`${target.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${target.apiKey}`, 'content-type': 'application/json' },
        signal: AbortSignal.any([AbortSignal.timeout(LLM_TIMEOUT_MS), stop]),
        body: JSON.stringify({
          model: target.model,
          temperature: 0.1,
          messages: [{ role: 'system', content: system }, { role: 'user', content: request.user }],
          ...(target.structured ? { response_format: { type: 'json_schema', json_schema: { name: 'judgment', strict: true, schema: request.jsonSchema } } } : {}),
        }),
      });
    } catch (error) {
      throw new LlmUnavailableError((error as Error).name === 'TimeoutError' ? 'timeout' : 'network');
    }
    if (!res.ok) throw new LlmUnavailableError(`http_${res.status}`);
    const data = (await res.json().catch(() => null)) as {
      choices?: { message?: { content?: string } }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    } | null;
    const text = data?.choices?.[0]?.message?.content;
    if (typeof text !== 'string' || text.trim() === '') throw new LlmUnavailableError('no_content');
    return {
      text, model: target.model,
      inputTokens: data?.usage?.prompt_tokens ?? null, outputTokens: data?.usage?.completion_tokens ?? null,
    };
  }
}
