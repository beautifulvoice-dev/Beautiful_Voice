import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { Logger } from '@nestjs/common';

// 통화 녹음 원본 저장소(#297 가6). DB에는 저장소 키만 둔다(049 file_key). ADR-0007: 비공개 S3에 원본, RDS에 메타데이터.
// 사적 통화까지 남으므로 버킷은 공개 차단·서버 암호화, 읽기는 운영자 권한만(D-08). 키에는 매장·연락 id와 파일 해시만 — 번호·이름은 없다.
// 90일 보관 뒤 지우기와 말소 시 파일 지우기는 12/28 뒤 작업이다(D-06·D-76). 말소는 지금 DB 키만 비운다.

export const RECORDING_STORE = Symbol('RECORDING_STORE');

export interface RecordingStore {
  /** 같은 키에 같은 내용을 다시 써도 된다(재전송). 실패하면 던진다 — 호출자가 DB를 되돌린다. */
  put(key: string, data: Buffer, mimeType: string, sha256Hex: string): Promise<void>;
}

/** 저장소가 설정되지 않은 서버. 앱은 503을 받고 나중에 다시 올린다. */
export class RecordingStoreUnavailable extends Error {}

/** 녹음 저장은 통화 줄을 잠근 트랜잭션 안에서 한다. 저장소가 멈추면 DB 연결과 잠금을 붙잡으므로 끊는다(DB의 60초 제한보다 짧게). */
const PUT_TIMEOUT_MS = 45_000;

export class S3RecordingStore implements RecordingStore {
  private readonly client: S3Client;

  constructor(private readonly bucket: string, region: string) {
    // 자격 증명은 SDK 기본 순서(EC2 인스턴스 역할)를 쓴다. 키를 설정 파일에 두지 않는다.
    this.client = new S3Client({ region });
  }

  async put(key: string, data: Buffer, mimeType: string, sha256Hex: string): Promise<void> {
    await this.client.send(new PutObjectCommand({
      Bucket: this.bucket, Key: key, Body: data, ContentType: mimeType,
      ChecksumSHA256: Buffer.from(sha256Hex, 'hex').toString('base64'), ServerSideEncryption: 'AES256',
    }), { abortSignal: AbortSignal.timeout(PUT_TIMEOUT_MS) });
  }
}

class DisabledRecordingStore implements RecordingStore {
  put(): Promise<void> {
    return Promise.reject(new RecordingStoreUnavailable('recording storage is not configured'));
  }
}

/** BV_RECORDING_BUCKET이 있으면 S3, 없으면 받지 않는 저장소(503). */
export function recordingStoreFromEnv(env: NodeJS.ProcessEnv = process.env): RecordingStore {
  const bucket = env.BV_RECORDING_BUCKET?.trim();
  if (!bucket) {
    new Logger('RecordingStore').warn('BV_RECORDING_BUCKET is not set; call recordings are refused with 503');
    return new DisabledRecordingStore();
  }
  return new S3RecordingStore(bucket, env.AWS_REGION?.trim() || 'ap-northeast-2');
}
