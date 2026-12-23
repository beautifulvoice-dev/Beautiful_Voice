import type { CommonErrorCode, ErrorResponse, JsonFailure } from '@bv/contracts';
import { errorCause } from './error-cause';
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

const PARSER_REJECTIONS = [400, 413, 415];
const SERVER_ERROR_MESSAGE = '요청을 처리하지 못했어요. 잠시 뒤 다시 시도해 주세요.';

// 라우팅 전에 난 오류(본문 파서 거절·없는 주소)의 원래 문구는 영어이고 입력 일부가 섞일 수 있어, 고정 안내 문구로 바꾼다.
function unroutedMessage(status: number): string | null {
  if (status === 404) return '없는 주소예요. 주소를 확인해 주세요.';
  if (status === 413) return '요청 내용이 너무 커요.';
  return PARSER_REJECTIONS.includes(status) ? '요청을 읽을 수 없어요. 입력값이나 형식을 확인해 주세요.' : null;
}

// 공통 응답(@JsonRepresentation)으로 옮긴 JSON 본문 쓰기 경로. 메서드마다 실제 등록된 경로만 적는다(#169 리뷰).
// 세션 주소만 받고, 경로 변수는 한 칸만 허용한다(ID 검사는 컨트롤러 몫). 새 리소스를 옮기면 같은 메서드 줄에 경로를 더한다.
const ID = '[^/]+';
const routes = (...paths: string[]) => new RegExp(`^/api/(?:${paths.join('|')})/?$`, 'i');
const NEGOTIATED_JSON_INPUTS: readonly { method: string; path: RegExp }[] = [
  // 고객 등록·동명이인 확인·기록 추가, 예약 등록·겹침 미리 보기(옛 PUT …/status는 공통 응답이 아니다), 휴무·메뉴·담당자 추가, 관리 불가 시간 등록
  { method: 'POST', path: routes('customers', 'customers/same-name-check', `customers/${ID}/notes`, 'appointments', 'appointments/preview-warnings', 'closures', 'menus', 'staff', 'calendar-blocks') },
  // 지갑: 거래 기록·횟수권 발급·차감취소(세션 주소만 있다)
  { method: 'POST', path: /^\/api\/(?:wallet-entries(?:\/[^/]+\/cancellations)?|passes)\/?$/i },
  // 홈 카드: 미리 보기·승인·일괄 승인·치우기·실행 취소·다시 열기·수락(미리 보기)·손님 잇기·답장, 자동 반영 되돌리기(세션 주소만 있다)
  { method: 'POST', path: new RegExp(`^/api/actions/(?:resolve-batch|${ID}/(?:preview|resolve|dismiss|undismiss|reopen|accept|accept/preview|link-customer|reply))/?$`, 'i') },
  { method: 'POST', path: routes(`undo/${ID}`) },
  // 고객 고치기, 예약 고치기(상태 변경 포함), 메뉴·담당자 고치기, 관리 불가 시간 고치기
  { method: 'PATCH', path: routes(`customers/${ID}`, `appointments/${ID}`, `menus/${ID}`, `staff/${ID}`, `calendar-blocks/${ID}`) },
  // 장부 가져오기·미리 보기(세션 주소만 있다)
  { method: 'POST', path: /^\/api\/customer-imports(?:\/preview)?\/?$/i },
  // 문자 양식 고치기(세션 주소만 있다)
  { method: 'PATCH', path: /^\/api\/sms-templates\/[^/]+\/?$/i },
  // 로그아웃·동의(웹은 공통 응답으로 부른다)
  { method: 'POST', path: routes('auth/(?:logout|consent)') },
  // 고객 비활성·수신 거부, 설정 3개(영업시간·매장 안내 정보·예약 규칙)
  { method: 'PUT', path: routes(`customers/${ID}/(?:active|sms-opt-out)`, 'settings/(?:business-hours|shop-info|appointment-rules)') },
  // 앱 수집 올리기(#297, 앱 Bearer만)
  { method: 'POST', path: /^\/api\/app\/(?:contacts|calls|calls\/recordings|heartbeat|diagnostics)\/?$/i },
];

// Accept와 상관없이 늘 공통 응답인 JSON 본문 쓰기 경로: 지갑 거래 고치기·지움, 횟수권 대표·지우기(wallet.openapi.yaml).
const ENVELOPE_JSON_INPUTS: typeof NEGOTIATED_JSON_INPUTS = [
  { method: 'PATCH', path: routes(`customers/${ID}/wallet/entries/${ID}`) },
  { method: 'PATCH', path: routes(`customers/${ID}/wallet/passes/${ID}`) },
  { method: 'POST', path: routes(`customers/${ID}/merges`) },
  // 앱 연결 코드 로그인(auth.openapi.yaml): 깨진 JSON·너무 큰 본문도 {success, data, error}.
  { method: 'POST', path: routes('auth/app-pairing-codes', 'auth/app-sessions') },
  // 장부 사진 읽기(ledger-import.openapi.yaml)
  { method: 'POST', path: routes('ledger-imports/extract') },
];

function matches(inputs: typeof NEGOTIATED_JSON_INPUTS, { method, path }: HttpRequest): boolean {
  return inputs.some((input) => input.method === method && input.path.test(path));
}

export interface ErrorContext {
  body: ErrorResponse<string>;
  status: number;
  host: ArgumentsHost;
}

const CODE_BY_STATUS: Record<number, CommonErrorCode> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHENTICATED',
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
    const { status, body: original } = this.toErrorResponse(exception);
    const request = host.switchToHttp().getRequest<HttpRequest>();
    const message = request.route ? null : unroutedMessage(status);
    const body = message === null ? original : { ...original, message, details: {} };
    // 본문 파서가 라우팅 전에 거절한 요청(깨진 JSON·너무 큼)은 컨트롤러의 필터를 거치지 않는다.
    // 공통 응답으로 옮긴 쓰기 경로라면 여기서 같은 표현을 고른다.
    if (PARSER_REJECTIONS.includes(status) && !request.route) {
      const always = matches(ENVELOPE_JSON_INPUTS, request);
      const negotiated = !always && matches(NEGOTIATED_JSON_INPUTS, request);
      if (negotiated) response.vary('Accept');
      if (always || (negotiated && wantsEnvelope(request))) {
        if (negotiated) response.setHeader('Content-Type', ENVELOPE_MEDIA_TYPE);
        response.status(status).json(failure(body, status));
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
    const parser = parserRejection(exception);
    if (parser !== null) {
      return {
        status: parser,
        body: {
          code: parser === 413 ? 'PAYLOAD_TOO_LARGE' : CODE_BY_STATUS[parser] ?? 'BAD_REQUEST',
          message: unroutedMessage(parser) ?? '요청을 읽을 수 없어요. 입력값이나 형식을 확인해 주세요.',
          details: {},
        },
      };
    }
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const code = CODE_BY_STATUS[status] ?? (status < 500 ? 'BAD_REQUEST' : 'INTERNAL_ERROR');
      return { status, body: { code, message: messageOf(exception), details: {} } };
    }
    // 예상 못 한 오류: 내부 메시지에 개인정보가 섞일 수 있어 응답에는 넣지 않고, 로그에는 이름·코드·코드 위치만 남긴다.
    this.logger.error(`Unhandled ${errorCause(exception)}`);
    return {
      status: 500,
      body: { code: 'INTERNAL_ERROR', message: SERVER_ERROR_MESSAGE, details: {} },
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

// 예약 목록은 Accept와 상관없이 늘 공통 응답이다(#161). 동작은 main 그대로 두고 새 format 모양에만 맞춘다.
@Catch()
export class AppointmentListExceptionFilter extends ApiExceptionFilter {
  protected override format({ body: error }: ErrorContext): unknown {
    return { success: false, data: null, error };
  }
}

export function failure(error: ErrorResponse<string>, status: number): JsonFailure<string> {
  return {
    success: false,
    data: null,
    error: status < 500 ? error : { code: error.code, message: SERVER_ERROR_MESSAGE, details: {} },
  };
}

// 본문 파서(body-parser)가 라우팅 전에 던진 4xx 오류(크기 초과 413 등)는 HttpException이 아니다.
// http-errors 모양({ status, type })을 보고 그 상태 코드를 그대로 쓴다. 아니면 500으로 잘못 나간다(#169 리뷰).
function parserRejection(exception: unknown): number | null {
  if (exception instanceof HttpException || typeof exception !== 'object' || exception === null) return null;
  const { status, type } = exception as { status?: unknown; type?: unknown };
  return typeof type === 'string' && typeof status === 'number' && status >= 400 && status < 500 ? status : null;
}

function messageOf(exception: HttpException): string {
  const response = exception.getResponse();
  if (typeof response === 'string') return response;
  const message = (response as { message?: unknown }).message;
  if (typeof message === 'string') return message;
  return exception.message;
}
