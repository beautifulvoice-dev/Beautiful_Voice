// A11 받아쓰기 공급자 — 파일럿과 같은 공급자(OpenAI 호환 /chat/completions에 녹음을 input_audio로 보낸다).
// 공급자 주소·키·모델은 설정으로만 정한다(BV_STT_*, 없으면 판정 모델 BV_LLM_*). 코드에 공급자 이름을 두지 않는다.
// D-185: ZDR 확인 대기 없이 실제 매장 녹음도 보낸다. 범위는 판정과 같은 매장(BV_AGENT_JUDGE_SHOP_IDS, 비면 모든 매장).
// 녹음·받아쓴 글은 로그에 남기지 않는다. 오류는 코드만 던진다.
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { TranscriberUnavailableError, type TranscribeInput, type Transcriber, type Transcript } from './transcriber';

/** 받아쓰기는 판정 임대(3분) 안에 끝나야 한다 — 늦게 돌아오면 임대를 잃어 저장하지 않는다. */
export const STT_TIMEOUT_MS = 150_000;
/** 말소리가 없을 때 모델이 내는 표식. 이것만 오면 null(call_no_speech). */
export const NO_SPEECH = '[NO_SPEECH]';

// ASSUMPTION: 손님 명단·메뉴를 주지 않는다 — 들리지 않은 이름을 명단에서 지어내지 않게, 그리고 보내는 개인정보를 줄이려고.
// 이름 맞추기는 판정·카드 쓰기(고객 찾기)가 한다.
const PROMPT = [
  '한국 1인 피부관리실 원장과 손님(또는 발신자)의 전화 통화 녹음이다. 들리는 그대로 한국어로 받아써라.',
  '- 말소리가 없거나 잡음·신호음뿐이거나 알아들을 수 없으면 다른 글 없이 [NO_SPEECH]만 써라. 추측해서 문장을 만들지 마라.',
  '- 요약·설명·따옴표·마크다운·시각 표시 없이 받아쓴 글만 써라. 말하는 사람이 바뀌면 줄을 바꿔라.',
  '- 날짜·시각·금액·번호는 아라비아 숫자로 써라(예: 3시 30분).',
].join('\n');

export interface SttTarget { baseUrl: string; apiKey: string; model: string }

/**
 * 받아쓰기 주소·키·모델은 한 묶음이다(#346 리뷰). BV_STT_BASE_URL·BV_STT_API_KEY·BV_STT_MODEL 셋이 다 있으면 그것을,
 * 셋 다 비었으면 판정 모델(BV_LLM_*) 묶음을 쓴다. 일부만 채웠으면 null(받아쓰기 끔) — 새 주소에 판정 키·모델을 섞어 녹음을 보내지 않게.
 */
export function sttTargetFromEnv(env: NodeJS.ProcessEnv = process.env): SttTarget | null {
  const read = (prefix: string) => ['BASE_URL', 'API_KEY', 'MODEL'].map((name) => env[`${prefix}_${name}`]?.trim() ?? '');
  const stt = read('BV_STT');
  const [baseUrl, apiKey, model] = stt.some(Boolean) ? stt : read('BV_LLM');
  return baseUrl && apiKey && model ? { baseUrl: baseUrl.replace(/\/$/, ''), apiKey, model } : null;
}

/** 저장소(#311 비공개 S3)에서 녹음을 읽는다. 없거나 못 읽으면 던진다. */
export interface RecordingReader {
  get(key: string): Promise<{ data: Buffer; mimeType: string | null }>;
}

/** 저장소가 멈춰도 그 매장의 받아쓰기·판정이 끝없이 기다리지 않게 한다. 본문을 다 받을 때까지의 제한이다. */
const GET_TIMEOUT_MS = 45_000;

export class S3RecordingReader implements RecordingReader {
  private readonly client: S3Client;

  constructor(private readonly bucket: string, region: string) {
    // 자격 증명은 SDK 기본 순서(EC2 인스턴스 역할). 저장소 쓰기(recording-store.ts)와 같은 버킷.
    this.client = new S3Client({ region });
  }

  async get(key: string): Promise<{ data: Buffer; mimeType: string | null }> {
    const res = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }), { abortSignal: AbortSignal.timeout(GET_TIMEOUT_MS) });
    if (!res.Body) throw new Error('empty recording');
    return { data: Buffer.from(await res.Body.transformToByteArray()), mimeType: res.ContentType ?? null };
  }
}

/** BV_RECORDING_BUCKET이 있으면 S3, 없으면 null(받아쓰기를 켜지 않는다). */
export function recordingReaderFromEnv(env: NodeJS.ProcessEnv = process.env): RecordingReader | null {
  const bucket = env.BV_RECORDING_BUCKET?.trim();
  return bucket ? new S3RecordingReader(bucket, env.AWS_REGION?.trim() || 'ap-northeast-2') : null;
}

const WAV = new Set(['audio/wav', 'audio/x-wav', 'audio/wave']);
/**
 * input_audio.format은 규격상 wav·mp3뿐이다. 다른 이름(m4a·mp4·aac)을 보내면 공급자가 422로 거절해 매장 폰 통화가 모두 실패했다(12/23 dev).
 * 모델은 이름이 아니라 파일 내용으로 형식을 알아낸다 — m4a 녹음을 mp3로 적어 보내도 그대로 받아쓴다(12/23 dev 실측). 그래서 wav가 아니면 mp3로 적는다.
 */
export function audioFormat(mimeType: string | null): 'wav' | 'mp3' {
  return WAV.has(mimeType?.split(';')[0]?.trim().toLowerCase() ?? '') ? 'wav' : 'mp3';
}

/** AMR 파일 앞머리마다 조각(20ms) 종류별 크기와 무음 설명(SID) 번호. 3GPP TS 26.101·26.201, RFC 4867 5절. 15번은 빈 조각(NO_DATA)이다. */
const AMR = [
  { magic: Buffer.from('#!AMR-WB\n', 'latin1'), sizes: [18, 24, 33, 37, 41, 47, 51, 59, 61, 6], sid: 9 },
  { magic: Buffer.from('#!AMR\n', 'latin1'), sizes: [13, 14, 16, 18, 20, 21, 27, 32, 6], sid: 8 },
];
const AMR_NO_DATA = Buffer.from([0x7c]);

/**
 * 폰이 AMR로 녹음한 통화에는 조용한 구간마다 SID 조각이 들어간다. 공급자는 이 조각이 하나라도 있으면 "지원하지 않는 형식"이라며
 * 파일 전체를 거절한다(12/26 dev 실측). 길이가 같은 빈 조각으로 바꾸면 그대로 받아쓴다. 보낼 때만 바꾸고 저장된 원본은 그대로다.
 * AMR이 아니거나 구조가 어긋나면 받은 그대로 보낸다.
 */
export function withoutAmrSid(data: Buffer): Buffer {
  const amr = AMR.find(({ magic }) => data.subarray(0, magic.length).equals(magic));
  if (!amr) return data;
  const parts: Buffer[] = [amr.magic];
  for (let at = amr.magic.length; at < data.length;) {
    const type = (data[at]! >> 3) & 15;
    const size = type >= 14 ? 1 : amr.sizes[type];
    if (size === undefined || at + size > data.length) return data;
    parts.push(type === amr.sid ? AMR_NO_DATA : data.subarray(at, at + size));
    at += size;
  }
  return Buffer.concat(parts);
}

export class ChatTranscriber implements Transcriber {
  constructor(
    private readonly target: SttTarget | null,
    private readonly reader: RecordingReader,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async transcribe(input: TranscribeInput): Promise<Transcript> {
    const target = this.target;
    if (target === null) throw new TranscriberUnavailableError('missing_api_key');
    let recording: { data: Buffer; mimeType: string | null };
    try {
      recording = await this.reader.get(input.fileKey);
    } catch {
      throw new TranscriberUnavailableError('file_unavailable');
    }
    if (recording.data.length === 0) throw new TranscriberUnavailableError('file_unavailable');
    let res: Response;
    try {
      res = await this.fetchImpl(`${target.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${target.apiKey}`, 'content-type': 'application/json' },
        signal: AbortSignal.timeout(STT_TIMEOUT_MS),
        body: JSON.stringify({
          model: target.model,
          temperature: 0,
          messages: [{ role: 'user', content: [
            { type: 'text', text: PROMPT },
            { type: 'input_audio', input_audio: { data: withoutAmrSid(recording.data).toString('base64'), format: audioFormat(recording.mimeType) } },
          ] }],
        }),
      });
    } catch (error) {
      throw new TranscriberUnavailableError((error as Error).name === 'TimeoutError' ? 'timeout' : 'provider_error');
    }
    if (!res.ok) throw new TranscriberUnavailableError('provider_error');
    const data = (await res.json().catch(() => null)) as { choices?: { message?: { content?: unknown } }[] } | null;
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== 'string') throw new TranscriberUnavailableError('provider_error');
    const text = content.trim();
    // 빈 답과 표식만 있는 답은 말소리 없음. 표식 뒤에 글이 붙어 오면 표식만 떼고 글을 쓴다.
    const spoken = text.replaceAll(NO_SPEECH, '').trim();
    return { text: spoken === '' ? null : spoken, model: target.model };
  }
}
