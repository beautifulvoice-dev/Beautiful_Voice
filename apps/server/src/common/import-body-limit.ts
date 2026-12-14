import type { INestApplication } from '@nestjs/common';
import { json } from 'body-parser';
import { ENVELOPE_MEDIA_TYPE, failure, wantsEnvelope } from './api-exception.filter';

// S7 CSV 가져오기(imports.openapi.yaml ImportFile): CSV는 1MB까지 받는다. Nest 기본 JSON 한도(100KB)로는 컨트롤러 전에 막히므로,
// 두 가져오기 경로에만 JSON 한도를 2MB로 올린다(따옴표 이스케이프·한글 오버헤드). content 1MB 검사는 서비스가 한다.
// Nest 기본 JSON 파서보다 먼저 등록해야 한다(app.listen/init 전에 부른다) — 이미 읽은 본문은 기본 파서가 다시 읽지 않는다.
export const IMPORT_JSON_LIMIT = '2mb';

interface JsonResponse {
  vary(field: string): void;
  setHeader(name: string, value: string): void;
  status(code: number): { json(body: unknown): void };
}
type ImportRequest = { headers: { accept?: string } };

export function useImportBodyLimit(app: INestApplication): void {
  const parse = json({ limit: IMPORT_JSON_LIMIT });
  app.use('/api/customer-imports', (request: ImportRequest, response: JsonResponse, next: (error?: unknown) => void) => {
    parse(request, response, (error) => {
      if ((error as { type?: string } | undefined)?.type === 'entity.too.large') {
        // 이 413은 Nest 필터를 거치지 않으므로, 가져오기 API와 같이 Accept로 표현을 고른다(CSV 공통 응답 설계 D4).
        const error = { code: 'PAYLOAD_TOO_LARGE', message: '파일이 너무 커요.', details: { maxBytes: 1_048_576 } };
        response.vary('Accept');
        if (!wantsEnvelope(request)) return response.status(413).json(error);
        response.setHeader('Content-Type', ENVELOPE_MEDIA_TYPE);
        response.status(413).json(failure(error, 413));
        return;
      }
      next(error);
    });
  });
  // A2 연락처 가져오기(contact-imports.openapi.yaml): 2,000명 JSON은 기본 한도를 넘는다. 이 경로는 처음부터 공통 응답만 쓰므로
  // 라우팅 전에 거절하는 413·깨진 JSON 400도 {success, data, error}로 낸다(컨트롤러 필터를 거치지 않는다).
  app.use('/api/contact-imports', (request: unknown, response: JsonResponse, next: (error?: unknown) => void) => {
    parse(request, response, (error) => {
      const type = (error as { type?: string } | undefined)?.type;
      if (type === 'entity.too.large') {
        response.status(413).json(failure({ code: 'PAYLOAD_TOO_LARGE', message: '요청 내용이 너무 커요.', details: {} }, 413));
        return;
      }
      if (type === 'entity.parse.failed') {
        response.status(400).json(failure({ code: 'BAD_REQUEST', message: '요청을 읽을 수 없어요. 입력값이나 형식을 확인해 주세요.', details: {} }, 400));
        return;
      }
      next(error);
    });
  });
  // 앱 글 연락 올리기(app-uplink.openapi.yaml): 50건 × 본문 20,000자(한글 3바이트)는 기본 한도를 넘는다. 4MB까지 받는다.
  // 이 경로는 맨몸·공통 응답을 Accept로 고르므로 413도 그렇게 낸다. 깨진 JSON은 Nest 필터(NEGOTIATED_JSON_INPUTS)가 맡는다.
  const parseUplink = json({ limit: APP_UPLINK_JSON_LIMIT });
  app.use('/api/app/contacts', (request: ImportRequest, response: JsonResponse, next: (error?: unknown) => void) => {
    parseUplink(request, response, (error) => {
      if ((error as { type?: string } | undefined)?.type === 'entity.too.large') {
        const error = { code: 'PAYLOAD_TOO_LARGE', message: '한 번에 올린 내용이 너무 커요.', details: { maxBytes: 4_194_304 } };
        response.vary('Accept');
        if (!wantsEnvelope(request)) return response.status(413).json(error);
        response.setHeader('Content-Type', ENVELOPE_MEDIA_TYPE);
        response.status(413).json(failure(error, 413));
        return;
      }
      next(error);
    });
  });
}

export const APP_UPLINK_JSON_LIMIT = '4mb';
