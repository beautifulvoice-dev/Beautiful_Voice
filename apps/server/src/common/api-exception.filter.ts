import type { CommonErrorCode, ErrorResponse, JsonFailure } from '@bv/contracts';
import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException, Logger } from '@nestjs/common';
import { ApiError } from './api-error';

// express 타입 의존성을 늘리지 않으려고 필요한 메서드만 적는다.
export interface HttpResponse {
  statusCode: number;
  vary(field: string): void;
  setHeader(name: string, value: string): void;
  status(code: number): { json(body: unknown): void };
}

export const ENVELOPE_MEDIA_TYPE = 'application/vnd.beautifulvoice.envelope+json';

export function wantsEnvelope(request: { headers: { accept?: string } }): boolean {
  return request.headers.accept?.split(',').some((range) => {
    const [type, ...parameters] = range.trim().toLowerCase().split(';');
    const quality = parameters.map((value) => value.trim()).find((value) => value.startsWith('q='));
    return type.trim() === ENVELOPE_MEDIA_TYPE && (quality === undefined || Number(quality.slice(2)) > 0);
  }) ?? false;
}

interface HttpRequest {
  headers: { accept?: string };
  method: string;
  path: string;
  route?: unknown;
}

interface ErrorContext {
  body: ErrorResponse<string>;
  status: number;
  host: ArgumentsHost;
}

const CODE_BY_STATUS: Record<number, CommonErrorCode> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
};

// 모든 오류 응답을 { code, message, details }로 통일한다(F-05, 02-architecture §4).
@Catch()
export class ApiExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger('ApiExceptionFilter');

  catch(exception: unknown, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<HttpResponse>();
    const { status, body } = this.toErrorResponse(exception);
    const request = host.switchToHttp().getRequest<HttpRequest>();
    if ([400, 413, 415].includes(status) && !request.route && hasNegotiatedJsonInput(request)) {
      response.vary('Accept');
      if (wantsEnvelope(request)) {
        response.setHeader('Content-Type', ENVELOPE_MEDIA_TYPE);
        const message = status === 413 ? '요청 내용이 너무 커요.' : '요청을 읽을 수 없어요. 입력값이나 형식을 확인해 주세요.';
        response.status(status).json(failure({ ...body, message, details: {} }, status));
        return;
      }
    }
    response.status(status).json(this.format({ body, status, host }));
  }

  protected format({ body }: ErrorContext): unknown {
    return body;
  }

  private toErrorResponse(exception: unknown): { status: number; body: ErrorResponse<string> } {
    if (exception instanceof ApiError) {
      return { status: exception.status, body: exception.toResponse() };
    }
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const code = CODE_BY_STATUS[status] ?? (status < 500 ? 'BAD_REQUEST' : 'INTERNAL_ERROR');
      return { status, body: { code, message: messageOf(exception), details: {} } };
    }
    // 예상 못 한 오류: 내부 메시지에 개인정보가 섞일 수 있어 응답·로그 모두 이름만 남긴다.
    const name = exception instanceof Error ? exception.name : typeof exception;
    this.logger.error(`Unhandled ${name}`);
    return {
      status: 500,
      body: { code: 'INTERNAL_ERROR', message: 'An unexpected error occurred', details: {} },
    };
  }
}

@Catch()
export class EnvelopeExceptionFilter extends ApiExceptionFilter {
  protected override format({ body: error, status }: ErrorContext): unknown {
    return failure(error, status);
  }
}

@Catch()
export class NegotiatedExceptionFilter extends EnvelopeExceptionFilter {
  protected override format(context: ErrorContext): unknown {
    const http = context.host.switchToHttp();
    const response = http.getResponse<HttpResponse>();
    response.vary('Accept');
    if (!wantsEnvelope(http.getRequest())) return context.body;
    response.setHeader('Content-Type', ENVELOPE_MEDIA_TYPE);
    return super.format(context);
  }
}

function failure(error: ErrorResponse<string>, status: number): JsonFailure<string> {
  return {
    success: false,
    data: null,
    error: status < 500 ? error : { code: error.code, message: '요청을 처리하지 못했어요. 잠시 뒤 다시 시도해 주세요.', details: {} },
  };
}

// 본문 파서가 라우팅 전 거절한 활성 쓰기 경로에도 같은 응답 표현을 적용한다.
function hasNegotiatedJsonInput({ method, path }: HttpRequest): boolean {
  if (method === 'POST') {
    return /^\/api\/(?:(?:shops\/[^/]+\/)?(?:appointments(?:\/preview-warnings)?|calendar-blocks)|wallet-entries|passes|actions\/(?:resolve-batch|[^/]+\/(?:preview|resolve|dismiss|undismiss|reopen)))\/?$/i.test(path);
  }
  return method === 'PATCH' && /^\/api\/(?:shops\/[^/]+\/)?(?:appointments|calendar-blocks)\/[^/]+\/?$/i.test(path);
}

function messageOf(exception: HttpException): string {
  const response = exception.getResponse();
  if (typeof response === 'string') return response;
  const message = (response as { message?: unknown }).message;
  if (typeof message === 'string') return message;
  return exception.message;
}
