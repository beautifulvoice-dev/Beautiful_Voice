import type {
  CustomerPass, CustomerPassPatched, CustomerWalletEntries, CustomerWalletRead, DeductCancelled, WalletEntryPatched, WalletEntryRecorded,
  WalletReadResponse,
} from '@bv/contracts';
import { Body, Catch, Controller, Get, Header, Param, Patch, Post, Query, Req, Res, UseFilters, UseGuards } from '@nestjs/common';
import { ApiExceptionFilter, type ErrorContext } from '../common/api-exception.filter';
import { idempotentWrite, type WriteRequest, type WriteResponse } from '../common/idempotent-write';
import { JsonRepresentation } from '../common/json-representation';
import { ManualSource, OwnerSessionGuard, type OwnerSessionRequest } from '../common/owner-shop.guard';
import type { SourceChannel } from '../common/source-channel';
import { DatabaseService } from '../database.service';
import { cancelPostVisitForCycle } from './deduct-cancel-sms';
import { walletEntries, walletSummary } from './wallet-queries';
import { WalletService, type CustomerPassRecord, type WalletEntryRecord } from './wallet.service';

@Catch()
class WalletReadExceptionFilter extends ApiExceptionFilter {
  protected override format({ body: error }: ErrorContext): unknown {
    return { success: false, data: null, error };
  }
}

// 지갑 API(설계 13 §3·§4, wallet.openapi.yaml). ADR-0009 A단계 새 리소스 — 매장은 OwnerSessionGuard가 확인한
// 세션에서만 정한다. 주소·본문에 매장 ID를 받지 않는다. 쓰기는 idempotentWrite → 공통 지갑 함수(매장 잠금 먼저).
@Controller('api')
@UseGuards(OwnerSessionGuard)
export class WalletController {
  constructor(private readonly database: DatabaseService, private readonly wallet: WalletService) {}

  @Get('customers/:customerId/wallet')
  @Header('Cache-Control', 'no-store')
  @UseFilters(WalletReadExceptionFilter)
  async customerSummary(
    @Req() session: OwnerSessionRequest, @Param('customerId') id: string,
  ): Promise<WalletReadResponse<CustomerWalletRead>> {
    const { shopId } = session.ownerSession;
    // 고객 확인·선불 합계·횟수권 목록을 한 시점에서 읽는다(REPEATABLE READ READ ONLY).
    const { prepaidBalance, passes } = await this.database.withShopSnapshot(shopId, (client) => walletSummary(client, shopId, id));
    // 1단계 호환: 배포 전에 열어 둔 웹은 data.prepaidBalance·passes를 바로 읽는다. 2단계에서 wallet만 남긴다.
    return { success: true, data: { wallet: { prepaidBalance, passes }, prepaidBalance, passes }, error: null };
  }

  @Get('customers/:customerId/wallet/entries')
  @Header('Cache-Control', 'no-store')
  @UseFilters(WalletReadExceptionFilter)
  async customerEntries(
    @Req() session: OwnerSessionRequest, @Param('customerId') id: string,
    @Query() query: Record<string, string | string[] | undefined>,
  ): Promise<WalletReadResponse<CustomerWalletEntries>> {
    const { shopId } = session.ownerSession;
    const { items, nextCursor } = await this.database.withShop(shopId, (client) => walletEntries(client, shopId, query, id));
    const history = items.map(({ customerId, ...entry }) => {
      void customerId;
      return entry;
    });
    return { success: true, data: { walletEntries: history, nextCursor }, error: null };
  }

  // 거래 고치기·지움 표시(D-138, M6-R16). 늘 공통 응답. 경로의 고객에게 없는 거래는 404.
  @Patch('customers/:customerId/wallet/entries/:entryId')
  @UseFilters(WalletReadExceptionFilter)
  async patchEntry(
    @Req() session: OwnerSessionRequest, @Param('customerId') customerId: string, @Param('entryId') entryId: string,
    @Body() body: unknown, @ManualSource() channel: SourceChannel,
    @Req() request: WriteRequest, @Res({ passthrough: true }) response: WriteResponse,
  ): Promise<WalletReadResponse<WalletEntryPatched>> {
    const { shopId, userId } = session.ownerSession;
    const data = await idempotentWrite(this.database, shopId, request, response, 200, async (client): Promise<WalletEntryPatched> => {
      // 고객은 경로에 있어 응답에서 뺀다(목록과 같은 모양).
      const { warnings, balanceAfter, customerId: _inPath, ...walletEntry } =
        await this.wallet.patchEntry(client, shopId, { userId, channel }, customerId, entryId, body);
      void _inPath;
      return { walletEntry, balanceAfter, warnings };
    });
    return { success: true, data, error: null };
  }

  // 대표 횟수권 바꾸기 {version, isPrimary: true} · 횟수권 지우기(숨김) {version, active: false}. 늘 공통 응답.
  // 경로의 고객에게 없는·이미 지운 횟수권은 404, 지움 표시하지 않은 거래가 남았으면 409 PASS_IN_USE.
  @Patch('customers/:customerId/wallet/passes/:passId')
  @UseFilters(WalletReadExceptionFilter)
  async patchPass(
    @Req() session: OwnerSessionRequest, @Param('customerId') customerId: string, @Param('passId') passId: string,
    @Body() body: unknown, @ManualSource() channel: SourceChannel,
    @Req() request: WriteRequest, @Res({ passthrough: true }) response: WriteResponse,
  ): Promise<WalletReadResponse<CustomerPassPatched>> {
    const { shopId } = session.ownerSession;
    const data = await idempotentWrite(this.database, shopId, request, response, 200, async (client): Promise<CustomerPassPatched> => {
      // 고객은 경로에 있어 응답에서 뺀다(지갑 요약의 횟수권과 같은 모양).
      const { customerId: _inPath, ...pass } = toPass(await this.wallet.patchPass(client, shopId, { channel }, customerId, passId, body));
      void _inPath;
      return { pass };
    });
    return { success: true, data, error: null };
  }

  // 쓰기 주소는 그대로 둔다: 멱등 지문이 메서드·경로·쿼리·본문이라, 주소를 바꾸면 결과를 모르는 재시도가 거절되거나 중복 거래가 된다.
  // Accept가 공통 미디어 타입일 때만 { success, data: { walletEntry | pass }, error }로 감싼다(저장·재생 본문은 그대로).
  @JsonRepresentation((walletEntry: WalletEntryRecorded) => ({ walletEntry }))
  @Post('wallet-entries')
  async record(
    @Req() session: OwnerSessionRequest, @Body() body: unknown,
    @Req() request: WriteRequest, @Res({ passthrough: true }) response: WriteResponse,
  ): Promise<WalletEntryRecorded> {
    const { shopId } = session.ownerSession;
    return idempotentWrite(this.database, shopId, request, response, 201,
      async (client) => toRecorded(await this.wallet.recordManual(client, shopId, body)));
  }

  @JsonRepresentation((pass: CustomerPass) => ({ pass }))
  @Post('passes')
  async issue(
    @Req() session: OwnerSessionRequest, @Body() body: unknown,
    @Req() request: WriteRequest, @Res({ passthrough: true }) response: WriteResponse,
  ): Promise<CustomerPass> {
    const { shopId } = session.ownerSession;
    return idempotentWrite(this.database, shopId, request, response, 201,
      async (client) => toPass(await this.wallet.issuePassFromWeb(client, shopId, body)));
  }

  // 차감취소(설계 18): 지갑 반대 거래와 사후 문자 정리는 함께 성공·실패해야 한다(돈과 손님 문자) — 한 트랜잭션, 안쪽은 함수 둘.
  @JsonRepresentation(({ warnings, ...walletEntry }: DeductCancelled) => ({ walletEntry, warnings }))
  @Post('wallet-entries/:entryId/cancellations')
  async cancelDeduct(
    @Req() session: OwnerSessionRequest, @Param('entryId') entryId: string, @Body() body: unknown,
    @Req() request: WriteRequest, @Res({ passthrough: true }) response: WriteResponse,
  ): Promise<DeductCancelled> {
    const { shopId } = session.ownerSession;
    return idempotentWrite(this.database, shopId, request, response, 201, async (client) => {
      const entry = await this.wallet.cancelDeduction(client, shopId, entryId, body);
      const warnings = await cancelPostVisitForCycle(client, shopId, entry.appointmentId!, entry.cycleSeq!);
      return { ...toRecorded(entry), warnings };
    });
  }
}

function toRecorded({ balanceAfter, ...entry }: WalletEntryRecord): WalletEntryRecorded {
  return {
    ...entry,
    prepaidBalance: entry.unitType === 'amount' ? balanceAfter : null,
    remainingSessions: entry.unitType === 'sessions' ? balanceAfter : null,
  };
}

function toPass(pass: CustomerPassRecord): CustomerPass {
  const { id, customerId, name, menuId, menuName, remainingSessions, isPrimary, version } = pass;
  return { id, customerId, name, menuId, menuName, remainingSessions, isPrimary, version };
}
