// F5 문자 양식 화면(BEA-169). 메모리 API와 서버 공용 문자 검사기를 사용한다.
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { describe, expect, it } from 'vitest';
import { SessionLoaderProvider } from '@/features/auth/session';
import {
  createMemorySmsTemplateApi,
  SmsTemplateApiProvider,
  SmsTemplateConflictError,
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
    expect(((await editor()) as HTMLTextAreaElement).value).toContain('예약 안내드립니다');
    await userEvent.click(within(list).getByRole('button', { name: /사후 완료 \(금액권 차감\)/ }));
    expect(screen.getByRole('heading', { level: 2, name: '사후 완료 (금액권 차감)' })).toBeInTheDocument();
    expect(((await editor()) as HTMLTextAreaElement).value).toContain('{오늘 차감 금액}');
  });

  it('변수 칩을 누르면 커서 자리에 넣고, 미리보기는 샘플 값으로 바뀐다({{ }}는 글자 그대로)', async () => {
    renderAt('/settings/templates', createMemorySmsTemplateApi());
    const body = await editor();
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

  it('다른 곳에서 먼저 고쳤으면(409) 입력은 두고 다시 불러오기를 안내한다', async () => {
    const base = createMemorySmsTemplateApi();
    const api: SmsTemplateApi = { ...base, update: async () => { throw new SmsTemplateConflictError(); } };
    renderAt('/settings/templates', api);
    await userEvent.type(await editor(), ' 추가');
    await userEvent.click(screen.getByRole('button', { name: '저장' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('다른 곳에서 먼저 고쳤어요');
    expect(((await editor()) as HTMLTextAreaElement).value).toMatch(/ 추가$/);
  });

  it('비어 있으면 저장을 막는다', async () => {
    renderAt('/settings/templates', createMemorySmsTemplateApi());
    await userEvent.clear(await editor());
    expect(screen.getByRole('button', { name: '저장' })).toBeDisabled();
    expect(screen.getByText('본문을 적어 주세요.')).toBeInTheDocument();
  });
});

describe('문자 양식 — 공용 검사 연결', () => {
  it('EUC-KR 바이트와 SMS/LMS를 표시하고 2,000B 초과 본문은 저장을 막는다', async () => {
    renderAt('/settings/templates', createMemorySmsTemplateApi());
    const body = await editor();
    const preview = screen.getByRole('region', { name: '실시간 미리보기' });
    fireEvent.change(body, { target: { value: '가'.repeat(45) } });
    expect(preview).toHaveTextContent('90B · SMS');
    fireEvent.change(body, { target: { value: '가'.repeat(45) + 'A' } });
    expect(preview).toHaveTextContent('91B · LMS');
    fireEvent.change(body, { target: { value: '가'.repeat(1001) } });
    expect(screen.getByText(/2,002B.*1001번째 위치/)).toBeInTheDocument();
    expect(body).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('button', { name: '저장' })).toBeDisabled();
  });

  it('타입에 허용되지 않는 변수 칩과 직접 입력한 토큰을 차단한다', async () => {
    renderAt('/settings/templates', createMemorySmsTemplateApi());
    const body = await editor();
    expect(screen.getByRole('button', { name: '{오늘 차감 금액}' })).toBeDisabled();
    fireEvent.change(body, { target: { value: '안내 {오늘 차감 금액}' } });
    expect(screen.getByText(/4번째 위치.*쓸 수 없는 변수/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '저장' })).toBeDisabled();
  });

  it('실제 서버 API가 없으면(가짜 모드가 아님) 화면 대신 준비 중 안내', async () => {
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
