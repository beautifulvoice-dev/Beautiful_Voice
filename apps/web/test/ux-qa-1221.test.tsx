// 12/21 사용자 QA(폰에서 잠깐 보는 원장) 작은 수정 — 날짜 팝업 위치(UX-02), 번호 이름 손님 카드 표시(UX-05).
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DateField } from '@/components/DateTimeFields';
import { cardName } from '@/features/calendar/bookingText';

describe('날짜 팝업(UX-02)', () => {
  afterEach(() => vi.restoreAllMocks());

  // jsdom은 배치·스크롤을 하지 않는다 — 고른 날 칸이 팝업 아래로 100px 가려진 상황을 만들고 scrollTop 쓰기를 본다.
  const layout = (hiddenBelow: number) => {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      return { bottom: this.hasAttribute('data-selected') ? 300 + hiddenBelow : 300 } as DOMRect;
    });
    const scrolled = vi.fn();
    vi.spyOn(HTMLElement.prototype, 'scrollTop', 'set').mockImplementation(scrolled);
    return scrolled;
  };

  it('고른 날이 팝업 아래로 가려지면 팝업 안을 밀어 보이게 연다', async () => {
    const scrolled = layout(100);
    render(<DateField id="d" value="2026-12-21" onChange={() => {}} />);
    await userEvent.click(screen.getByRole('button', { name: /달력 열기/ }));
    await waitFor(() => expect(scrolled).toHaveBeenCalledWith(112));
  });

  it('고른 날이 이미 보이면(데스크톱) 움직이지 않는다', async () => {
    const scrolled = layout(-20);
    render(<DateField id="d" value="2026-12-21" onChange={() => {}} />);
    await userEvent.click(screen.getByRole('button', { name: /달력 열기/ }));
    await new Promise((r) => requestAnimationFrame(r));
    expect(scrolled).not.toHaveBeenCalled();
  });
});

describe('캘린더 칸 손님 표시(UX-05)', () => {
  it('이름 대신 번호인 손님은 뒷자리 4개로, 이름이 있으면 그대로', () => {
    expect(cardName('010-0000-1234')).toBe('손님 1234');
    expect(cardName('01000001234')).toBe('손님 1234');
    expect(cardName('김하늘')).toBe('김하늘');
    expect(cardName('고객2')).toBe('고객2');
  });
});
