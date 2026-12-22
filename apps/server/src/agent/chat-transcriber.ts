// A11 받아쓰기 공급자 — D-175: 파일럿과 같은 공급자(OpenAI 호환 /chat/completions에 녹음을 input_audio로 보낸다).
// 공급자 주소·키·모델은 설정으로만 정한다(BV_STT_*, 없으면 판정 모델 BV_LLM_*). 코드에 공급자 이름을 두지 않는다.
// D-175: 무보존·학습 제외(ZDR)를 확인하기 전에는 실제 매장 녹음을 보내지 않는다 — 합성 녹음이 든 dev 매장에서만 켠다.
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
 * 받아쓰기 주소·키·모델은 한 묶음이다(#346 리뷰, D-175). BV_STT_BASE_URL·BV_STT_API_KEY·BV_STT_MODEL 셋이 다 있으면 그것을,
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

const FORMATS: Record<string, string> = {
  'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/wave': 'wav',
  'audio/mp4': 'm4a', 'audio/m4a': 'm4a', 'audio/x-m4a': 'm4a', 'audio/aac': 'aac', 'audio/ogg': 'ogg',
  'audio/flac': 'flac', 'audio/webm': 'webm', 'audio/amr': 'amr', 'audio/3gpp': '3gp',
};
/** 저장소의 MIME → input_audio.format. 모르는 것은 하위 형식 이름 그대로, 아예 없으면 m4a(안드로이드 통화 녹음 기본). */
export function audioFormat(mimeType: string | null): string {
  const mime = mimeType?.split(';')[0]?.trim().toLowerCase() ?? '';
  return FORMATS[mime] ?? (mime.startsWith('audio/') ? mime.slice(6) : 'm4a');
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
            { type: 'input_audio', input_audio: { data: recording.data.toString('base64'), format: audioFormat(recording.mimeType) } },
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
