import type { JsonSuccess, Page } from '@bv/contracts';
import { applyDecorators, Injectable, SetMetadata, UseFilters, UseInterceptors, type CallHandler, type ExecutionContext, type NestInterceptor } from '@nestjs/common';
import { map } from 'rxjs';
import { ENVELOPE_MEDIA_TYPE, NegotiatedExceptionFilter, type HttpResponse, wantsEnvelope } from './api-exception.filter';

const RESPONSE_SHAPE = Symbol('responseShape');

@Injectable()
class JsonRepresentationInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler) {
    const http = context.switchToHttp();
    const response = http.getResponse<HttpResponse>();
    response.vary('Accept');
    if (!wantsEnvelope(http.getRequest())) return next.handle();

    const shape = Reflect.getMetadata(RESPONSE_SHAPE, context.getHandler()) ??
      Reflect.getMetadata(RESPONSE_SHAPE, context.getClass());
    // 쓰기와 멱등 재생이 끝난 본문을 표현한다. 저장 형식에는 영향을 주지 않는다.
    return next.handle().pipe(map((body: unknown): unknown => {
      if (response.statusCode === 204) return body;
      response.setHeader('Content-Type', ENVELOPE_MEDIA_TYPE);
      return { success: true, data: shape(body), error: null } satisfies JsonSuccess<unknown>;
    }));
  }
}

export function JsonRepresentation<T>(shape: (body: T) => unknown = (body) => body) {
  return applyDecorators(
    SetMetadata(RESPONSE_SHAPE, shape),
    UseInterceptors(JsonRepresentationInterceptor),
    UseFilters(NegotiatedExceptionFilter),
  );
}

export function pageData<T>(name: string) {
  return ({ items, nextCursor }: Page<T>) => ({ [name]: items, nextCursor });
}
