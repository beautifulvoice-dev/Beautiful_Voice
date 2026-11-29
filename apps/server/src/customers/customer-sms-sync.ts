import { Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';

/** 고객 쪽에서 문자를 정리해야 하는 이유. 문자 엔진·카드가 취소 사유로 남긴다. */
export type CustomerSmsReason = 'sms_opt_out' | 'phone_changed';

/**
 * 고객 수신 거부·번호 변경이 대기 문자·문자 카드와 어긋나지 않게 하는 연결 자리(rev.3.1 §4.1, 설계 D5·D9·§6).
 * 고객 서비스가 **같은 트랜잭션의 client**로 부른다 — 하나라도 실패하면 고객 저장까지 전부 되돌아간다.
 * 매장 쓰기 잠금을 잡은 뒤에 불린다(shop-lock 규칙).
 *
 * 지금은 아무것도 하지 않는다: 문자·카드 표(018, #98)가 아직 main에 없다. 내용은 담당자가 채운다(함수 모양은 금 11/27 계약).
 * 그 전에도 수신 거부 고객에게 문자가 나가지 않는 이유: 문자 엔진이 보내기 직전에 최신 수신 거부를 다시 확인한다(주드 S5).
 */
@Injectable()
export class CustomerSmsSync {
  /** 주드(문자 엔진): 그 고객의 예약됨·대기·재시도 대기 문자를 취소한다. */
  async cancelPendingSms(client: PoolClient, shopId: string, customerId: string, reason: CustomerSmsReason): Promise<void> {
    void [client, shopId, customerId, reason];
  }

  /** 옵마(완료 카드): 그 고객의 미승인 문자 카드·[다시 보내기] 카드를 무효로 한다. */
  async invalidateSmsCards(client: PoolClient, shopId: string, customerId: string, reason: CustomerSmsReason): Promise<void> {
    void [client, shopId, customerId, reason];
  }

  /** 주드(문자 엔진): 앞으로 예약의 사전 안내를 지금 번호·수신 거부 기준으로 다시 만든다. */
  async resyncPreVisit(client: PoolClient, shopId: string, customerId: string): Promise<void> {
    void [client, shopId, customerId];
  }
}
