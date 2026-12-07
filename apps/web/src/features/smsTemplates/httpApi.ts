// 문자 양식 창구의 실제 API(계약 sms.openapi.yaml #116, 서버 #118). 화면은 SmsTemplateApi만 안다.
// 매장은 로그인 세션이 정한다(ADR-0009) — 주소에 shopId가 없다.
import type { SmsTemplate as ContractTemplate, SmsTemplateInvalidReason, SmsTemplateListResponse } from '@bv/contracts';
import { randomKey } from '@/features/settings/useSaveAction';
import { HttpError, isRecord, resourceOf, sessionPath, type Http } from '@/lib/http';
import { SmsTemplateConflictError, SmsTemplateInvalidError, type SmsTemplateApi } from './api';
import type { SmsTemplate } from './model';

/** 화면 모델은 본문·version만 쓴다. 바이트·SMS/LMS는 화면이 같은 규칙 함수(@bv/sms)로 바로 계산한다(T3). */
const toTemplate = ({ id, key, body, version }: ContractTemplate): SmsTemplate => ({ id, key, body, version });

function toTemplateError(err: unknown): unknown {
  if (!(err instanceof HttpError)) return err;
  if (err.code === 'VERSION_CONFLICT') {
    const current = err.details.current as ContractTemplate | undefined;
    return new SmsTemplateConflictError(current && typeof current.body === 'string' ? toTemplate(current) : null);
  }
  if (err.code === 'TEMPLATE_INVALID' && typeof err.details.reason === 'string') {
    const { index, variable, byteLength } = err.details as { index?: number; variable?: string; byteLength?: number };
    return new SmsTemplateInvalidError(err.details.reason as SmsTemplateInvalidReason, { index, variable, byteLength });
  }
  return err;
}

// 공통 응답 data를 풀어 지금 모양으로 돌려준다. 서버가 옛 JSON으로 답해도 같은 값이다(lib/http).
// 모양이 다르면 던져서 연결 실패(NetworkError)로 보인다(고객·설정과 같은 방식).
const templatesData = (data: unknown) => {
  const items = isRecord(data) ? data.smsTemplates : undefined;
  if (!Array.isArray(items) || !items.every(isRecord)) throw new Error('공통 응답 data에 smsTemplates 목록이 없다');
  return { items };
};
const templateData = resourceOf('smsTemplate');

export function createHttpSmsTemplateApi(http: Http): SmsTemplateApi {
  return {
    async list() {
      const { items } = await http.get<SmsTemplateListResponse>(sessionPath('sms-templates'), { envelope: templatesData });
      return items.map(toTemplate);
    },
    async update(id, body, options) {
      try {
        const saved = await http.send<ContractTemplate>('PATCH', sessionPath('sms-templates', id), {
          envelope: templateData,
          body: { body, version: options?.version },
          idempotencyKey: options?.idempotencyKey ?? randomKey(),
        });
        return toTemplate(saved);
      } catch (err) {
        throw toTemplateError(err);
      }
    },
  };
}
