// F5 문자 양식 화면(BEA-169, 설계 2026-11-29 D-T7~D-T10, 2026-11-30 F5 서버). 규칙은 @bv/sms, 실제 API는 httpApi. 합성 데이터만.
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { describe, expect, it } from 'vitest';
import { SessionLoaderProvider } from '@/features/auth/session';
import {
  createMemorySmsTemplateApi,
  SmsTemplateApiProvider,
  SmsTemplateConflictError,
  SmsTemplateInvalidError,
  type SmsTemplateApi,
} from '@/features/smsTemplates/api';
import { routes } from '@/routes';
import { setTestWidth } from './setup';

function renderAt(path: string, api: SmsTemplateApi | null) {
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  render(
    <SessionLoaderProvider value={async () => ({ shopId: 'shop-1' })}>
      <SmsTemplateApiProvider value={api}>
        <RouterProvider router={router} />
      </SmsTemplateApiProvider>
    </SessionLoaderProvider>,
  );
  return router;
}

const editor = () => screen.findByLabelText('본문');

describe('문자 양식 — 목록과 편집', () => {
  it('기본 4개를 종류별 이름으로 보이고, 고르면 그 본문을 편집기에 연다', async () => {
    setTestWidth(1280);
    renderAt('/settings/templates', createMemorySmsTemplateApi());
    const list = await screen.findByRole('list', { name: '템플릿 목록' });
    expect(within(list).getAllByRole('button').map((b) => b.querySelector('strong')?.textContent)).toEqual([
      '사전 예약 안내', '사후 완료 (횟수권 차감)', '사후 완료 (금액권 차감)', '사후 완료 (일반 방문)',
    ]);
    expect(((await editor()) as HTMLTextAreaElement).value).toContain('약속이세요. 감사합니다.');
    await userEvent.click(within(list).getByRole('button', { name: /사후 완료 \(금액권 차감\)/ }));
    expect(screen.getByRole('heading', { level: 2, name: '사후 완료 (금액권 차감)' })).toBeInTheDocument();
    expect(((await editor()) as HTMLTextAreaElement).value).toBe('[{매장 이름}] {고객 이름}님, 방문 감사합니다.');
  });

  it('변수 칩을 누르면 커서 자리에 넣고, 미리보기는 샘플 값으로 바뀐다({{ }}는 글자 그대로)', async () => {
    renderAt('/settings/templates', createMemorySmsTemplateApi());
    const body = await editor();
    // 원장이 알아듣는 말(12/21 사용자 QA UX-04) — "허용 변수" 대신.
    expect(screen.getByText('문자에 자동으로 들어갈 내용 (누르면 커서 자리에 들어가요)')).toBeInTheDocument();
    await userEvent.clear(body);
    await userEvent.type(body, '안녕하세요 님 {{{{쿠폰}}');
    // "안녕하세요 " 뒤(6번째 글자)에 커서를 두고 칩을 누른다.
    (body as HTMLTextAreaElement).setSelectionRange(6, 6);
    await userEvent.click(screen.getByRole('button', { name: '{고객 이름}' }));
    expect(body).toHaveValue('안녕하세요 {고객 이름}님 {{쿠폰}}');
    const preview = screen.getByRole('region', { name: '실시간 미리보기' });
    expect(preview).toHaveTextContent('안녕하세요 이서연님 {쿠폰}');
  });

  it('저장하면 읽은 version으로 보내고 "저장했어요", 바꾼 게 없으면 저장 버튼이 꺼져 있다', async () => {
    const base = createMemorySmsTemplateApi();
    const sent: { id: string; body: string; version?: number }[] = [];
    const api: SmsTemplateApi = { ...base, update: (id, body, o) => (sent.push({ id, body, version: o?.version }), base.update(id, body, o)) };
    renderAt('/settings/templates', api);
    const body = await editor();
    expect(screen.getByRole('button', { name: '저장' })).toBeDisabled();
    await userEvent.type(body, ' 감사합니다.');
    await userEvent.click(screen.getByRole('button', { name: '저장' }));
    expect(await screen.findByRole('status')).toHaveTextContent('저장했어요');
    expect(sent[0]).toMatchObject({ version: 1, body: expect.stringMatching(/감사합니다\.$/) });
    expect(screen.getByRole('button', { name: '저장' })).toBeDisabled();
  });

  it('다른 곳에서 먼저 고쳤으면(409) 입력은 두고 [최신 내용 불러오기] → 다른 곳 내용을 보여 주고 최신 version으로 다시 저장(#109 리뷰)', async () => {
    const api = createMemorySmsTemplateApi();
    renderAt('/settings/templates', api);
    const body = await editor();
    // 화면이 열린 뒤 다른 기기에서 먼저 저장(version 1 → 2)
    await api.update('t-pre', '다른 기기 문구', { version: 1 });
    await userEvent.type(body, ' 추가');
    await userEvent.click(screen.getByRole('button', { name: '저장' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('다른 곳에서 먼저 고쳤어요');
    expect(((await editor()) as HTMLTextAreaElement).value).toMatch(/ 추가$/);
    await userEvent.click(screen.getByRole('button', { name: '최신 내용 불러오기' }));
    expect(await screen.findByText('다른 곳에서 저장한 내용: 다른 기기 문구')).toBeInTheDocument();
    expect(((await editor()) as HTMLTextAreaElement).value).toMatch(/ 추가$/);
    await userEvent.click(screen.getByRole('button', { name: '저장' }));
    expect(await screen.findByRole('status')).toHaveTextContent('저장했어요');
    expect((await api.list()).find((t) => t.id === 't-pre')?.version).toBe(3);
  });

  it('비어 있으면 저장을 막는다', async () => {
    renderAt('/settings/templates', createMemorySmsTemplateApi());
    await userEvent.clear(await editor());
    expect(screen.getByRole('button', { name: '저장' })).toBeDisabled();
    expect(screen.getByText('본문을 적어 주세요.')).toBeInTheDocument();
  });
});

describe('문자 양식 — @bv/sms 규칙(서버 #118과 같은 함수)', () => {
  it('미리보기 끝에 "문의 번호" 꼬리말이 붙고, 꼬리말 포함 91바이트부터 장문(M7-R7, 원장이 읽는 말로)', async () => {
    renderAt('/settings/templates', createMemorySmsTemplateApi());
    const body = await editor();
    const preview = screen.getByRole('region', { name: '실시간 미리보기' });
    // 기본 사전 안내 문구는 꼬리말이 붙어 장문이 된다.
    expect(preview).toHaveTextContent(/예시 기준 \d+B · 장문/);
    await userEvent.clear(body);
    // 꼬리말 "\n문의 010-0000-0000" = 19B(M7-R1, 지울 수 없다)
    await userEvent.type(body, 'A'.repeat(71));
    expect(preview).toHaveTextContent('문의 010-0000-0000');
    expect(preview).toHaveTextContent('예시 기준 90B · 단문');
    await userEvent.type(body, 'A');
    expect(preview).toHaveTextContent('예시 기준 91B · 장문');
  });

  it('그 양식에 못 쓰는 변수 칩은 꺼진다(사후 일반은 차감·보유 변수 없음)', async () => {
    renderAt('/settings/templates', createMemorySmsTemplateApi());
    await editor();
    expect(screen.getByRole('button', { name: '{오늘 차감 금액}' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '{남은 횟수}' })).toBeEnabled();
    await userEvent.click(within(await screen.findByRole('list', { name: '템플릿 목록' })).getByRole('button', { name: /사후 완료 \(일반 방문\)/ }));
    for (const name of ['{남은 횟수}', '{지갑 잔액}', '{횟수권 이름}', '{오늘 차감 횟수}']) {
      expect(screen.getByRole('button', { name })).toBeDisabled();
    }
    expect(screen.getByRole('button', { name: '{고객 이름}' })).toBeEnabled();
  });

  it('보낼 수 없는 본문은 이유·위치를 보이고 저장을 막는다, [위치 보기]는 그 글자를 고른다', async () => {
    renderAt('/settings/templates', createMemorySmsTemplateApi());
    const body = (await editor()) as HTMLTextAreaElement;
    await userEvent.clear(body);
    await userEvent.type(body, '안녕 {{고객이름}');
    expect(screen.getByText(/\{고객이름\}는 없는 변수예요 \(4번째 글자\)/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '저장' })).toBeDisabled();
    expect(screen.getByRole('region', { name: '실시간 미리보기' })).toHaveTextContent('저장할 수 없는 본문');
    await userEvent.click(screen.getByRole('button', { name: '위치 보기' }));
    expect([body.selectionStart, body.selectionEnd]).toEqual([3, 4]);
    await userEvent.clear(body);
    await userEvent.type(body, '감사해요😀');
    expect(screen.getByText(/문자로 보낼 수 없는 글자가 있어요 \(5번째 글자\)/)).toBeInTheDocument();
  });

  it('서버가 거부하면(422) 같은 문장으로 알려 준다 — 화면 검사를 지나친 경우의 마지막 방어', async () => {
    const base = createMemorySmsTemplateApi();
    const api: SmsTemplateApi = { ...base, update: async () => { throw new SmsTemplateInvalidError('DISALLOWED_VARIABLE', { index: 0, variable: '남은 횟수' }); } };
    renderAt('/settings/templates', api);
    await userEvent.type(await editor(), ' 안녕');
    await userEvent.click(screen.getByRole('button', { name: '저장' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('{남은 횟수}는 이 양식에 쓸 수 없어요 (1번째 글자).');
  });

  it('409가 최신 양식을 같이 주면 [최신 내용 불러오기]는 다시 묻지 않고 그것을 보여 준다', async () => {
    const base = createMemorySmsTemplateApi();
    let listed = 0;
    const current = { id: 't-pre', key: 'pre_visit' as const, body: '서버의 최신 문구', version: 7 };
    const api: SmsTemplateApi = {
      list: () => { listed += 1; return base.list(); },
      update: async () => { throw new SmsTemplateConflictError(current); },
    };
    renderAt('/settings/templates', api);
    await userEvent.type(await editor(), ' 추가');
    await userEvent.click(screen.getByRole('button', { name: '저장' }));
    await userEvent.click(await screen.findByRole('button', { name: '최신 내용 불러오기' }));
    expect(await screen.findByText('다른 곳에서 저장한 내용: 서버의 최신 문구')).toBeInTheDocument();
    expect(listed).toBe(1);
  });

  it('API를 주입하지 않은 테스트(null)는 준비 중 안내', async () => {
    renderAt('/settings/templates', null);
    expect(await screen.findByText('문자 양식은 준비 중이에요')).toBeInTheDocument();
  });

  it('설정 목록의 "문자 양식"이 이 화면으로 간다', async () => {
    setTestWidth(390);
    const router = renderAt('/settings', createMemorySmsTemplateApi());
    const list = await screen.findByRole('list', { name: '설정 항목' });
    await userEvent.click(within(list).getByRole('link', { name: /문자 양식/ }));
    expect(router.state.location.pathname).toBe('/settings/templates');
  });
});
