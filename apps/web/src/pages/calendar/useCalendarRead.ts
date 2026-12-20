import { useCallback } from 'react';
import type { CalendarApi } from '@/features/calendar/api';
import { visibleStaff } from '@/features/calendar/model';
import { useLoad } from '@/lib/useLoad';

// 주를 오가면 이미 본 기간은 기억한 값(readCache)부터 보인다. 새로 읽는 동안은 'loading'이라 "… 불러오는 중"이 함께 보이고
// 빈 칸 누르기(availabilityReady)는 막힌다 — 낡았을 수 있는 값으로 빈 시간을 판정하지 않는다.
function useResource<T>(name: string, read: ((from: string, to: string) => Promise<T>) | undefined, from: string, to: string, keepOnError = false) {
  const load = useCallback(async () => read ? { from, to, value: await read(from, to) } : null, [read, from, to]);
  const { state, reload } = useLoad(load, keepOnError, read ? `calendar:${name}:${from}:${to}` : undefined);
  if (state.status === 'ok' && state.data?.from === from && state.data.to === to) {
    const status = state.refreshFailed ? 'error' as const : state.refreshing ? 'loading' as const : 'ok' as const;
    return { status, value: state.data.value, retry: reload };
  }
  return { status: state.status === 'error' ? 'error' as const : 'loading' as const, value: undefined, retry: reload };
}

export function useCalendarRead(api: CalendarApi, from: string, to: string) {
  const reads = api.reads;
  const load = useCallback(async () => reads ? null : api.range(from, to), [api, reads, from, to]);
  const legacy = useLoad(load);
  const appointments = useResource('appointments', reads?.appointments, from, to, true);
  const staff = useResource('staff', reads?.staff, from, to);
  const blocks = useResource('blocks', reads?.blocks, from, to);
  const hours = useResource('hours', reads?.businessHours, from, to);
  const closures = useResource('closures', reads?.closures, from, to);
  // 예약 재조회만 실패하면 이전 예약을 그대로 보여 주되, 그 서버 겹침 판정은 새로 받은 차단과 맞지 않을 수 있어 비우고 미확인으로 알린다.
  const stale = appointments.status === 'error' && appointments.value !== undefined;
  const resources: { label: string; status: 'ok' | 'loading' | 'error'; retry: () => void; note?: string }[] = [
    { label: '예약', ...appointments, note: stale ? '겹침 표시는 다시 불러온 뒤 보여요. ' : undefined }, { label: '담당자', ...staff },
    { label: '관리 불가 시간', ...blocks, retry: () => {
      blocks.retry();
      // 예약의 서버 판정은 조회 기간 밖의 차단도 포함한다.
      if (appointments.value) appointments.retry();
    } },
    { label: '영업시간', ...hours }, { label: '휴무', ...closures },
  ];
  if (!reads) {
    return {
      data: legacy.state.status === 'ok' ? legacy.state.data : null, loading: legacy.state.status === 'loading',
      failed: legacy.state.status === 'error', reload: legacy.reload, resources: [],
      appointmentsReady: legacy.state.status === 'ok', appointmentsLoading: false, availabilityReady: legacy.state.status === 'ok',
    };
  }
  return {
    data: {
      appointments: stale ? appointments.value!.map((a) => ({ ...a, blockedBy: [], overlappingAppointmentIds: [] })) : appointments.value ?? [],
      staff: visibleStaff(staff.value ?? [], appointments.value ?? []),
      blocks: blocks.value ?? [], businessHours: hours.value ?? null, closures: closures.value ?? [],
    },
    loading: false, failed: false, resources, appointmentsReady: appointments.value !== undefined,
    // 처음 읽는 기간: 시간표 대신 뼈대를 보인다 — 아직 모르는 예약 구간을 빈 시간처럼 그리지 않게.
    appointmentsLoading: appointments.status === 'loading' && appointments.value === undefined,
    availabilityReady: resources.every(({ status }) => status === 'ok'),
    reload: () => [appointments, staff, blocks, hours, closures].forEach(({ retry }) => retry()),
  };
}
