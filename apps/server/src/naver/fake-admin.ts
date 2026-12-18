import { createServer, type Server } from 'node:http';

// 시험용 가상 네이버 관리 화면(정본 ST-M9-33: 실제 로그인이 안 되면 네이버 쓰기는 시험용 화면에서 보인다).
// 실행기 절차 판 fake-1과 같은 글자·모양이다. 상태는 메모리에만 있고, 손님 정보 없이 합성 예약 번호·시각만 다룬다.
// 실제 네이버와 무관하다. 실행기 프로세스 안에서 127.0.0.1에만 연다(BV_NAVER_FAKE_ADMIN=1).

interface Booking { ref: string; day: string; time: string; status: '확정대기' | '확정' | '취소' }

export interface FakeAdmin { url: string; server: Server; bookings: Booking[]; blocked: Set<string> }

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^\d{2}:\d{2}$/;

function bookingsPage(state: FakeAdmin, day: string): string {
  const rows = state.bookings.filter((b) => b.day === day).map((b) => `<tr data-row="booking"><td data-col="ref">${esc(b.ref)}</td>
    <td class="when">${b.day} ${b.time}</td><td data-col="status">${b.status}</td><td>${
  b.status === '확정대기' ? `<button data-act="confirm" data-ref="${esc(b.ref)}">확정하기</button>`
    : b.status === '확정' ? `<button data-act="change" data-ref="${esc(b.ref)}">예약 변경</button><button data-act="cancel" data-ref="${esc(b.ref)}">예약 취소</button>` : ''}</td></tr>`).join('');
  return `<!doctype html><meta charset="utf-8"><title>가상 예약 관리</title><body><h1>가상 예약 관리 ${day}</h1><table>${rows}</table>
  <div role="dialog" id="confirm" hidden><p>예약을 확정할까요?</p><button data-ok="confirm">확인</button></div>
  <div role="dialog" id="cancel" hidden><p>예약을 취소할까요?</p><button data-ok="cancel">확인</button></div>
  <div role="dialog" id="change" hidden><p>예약 시간 변경</p><input name="date"><input name="time"><button data-ok="change">변경하기</button></div>
  <script>
    let ref;
    document.querySelectorAll('[data-act]').forEach((b) => b.onclick = () => { ref = b.dataset.ref; document.getElementById(b.dataset.act).hidden = false; });
    document.querySelectorAll('[data-ok]').forEach((b) => b.onclick = async () => {
      const act = b.dataset.ok; const d = document.getElementById(act); d.hidden = true;
      const q = new URLSearchParams({ ref });
      if (act === 'change') { q.set('date', d.querySelector('[name=date]').value); q.set('time', d.querySelector('[name=time]').value); }
      await fetch('/api/' + act + '?' + q, { method: 'POST' }); location.reload();
    });
  </script></body>`;
}

function schedulePage(state: FakeAdmin, day: string): string {
  const rows: string[] = [];
  for (let m = 9 * 60; m < 22 * 60; m += 30) {
    const time = `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
    const blocked = state.blocked.has(`${day} ${time}`);
    rows.push(`<tr data-row="slot"><td>${time}</td><td>${blocked ? '예약 불가' : '예약 가능'}</td>
      <td><button data-t="${time}">${blocked ? '풀기' : '막기'}</button></td></tr>`);
  }
  return `<!doctype html><meta charset="utf-8"><title>가상 간단 예약 관리</title><body><h1>가상 간단 예약 관리 ${day}</h1><table>${rows.join('')}</table>
  <script>document.querySelectorAll('button').forEach((b) => b.onclick = () =>
    fetch('/api/press?' + new URLSearchParams({ date: '${day}', time: b.dataset.t }), { method: 'POST' }).then(() => location.reload()));</script></body>`;
}

export function startFakeAdmin(port = 0): Promise<FakeAdmin> {
  const state = { bookings: [], blocked: new Set<string>() } as unknown as FakeAdmin;
  state.server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://fake');
    const q = (k: string) => url.searchParams.get(k) ?? '';
    const send = (code: number, body: string, type = 'text/html; charset=utf-8') => { res.writeHead(code, { 'content-type': type }); res.end(body); };
    const find = () => state.bookings.find((b) => b.ref === q('ref'));
    const day = q('date');
    if (req.method === 'GET' && url.pathname === '/bookings' && DAY.test(day)) return send(200, bookingsPage(state, day));
    if (req.method === 'GET' && url.pathname === '/schedule' && DAY.test(day)) return send(200, schedulePage(state, day));
    if (req.method === 'GET' && url.pathname === '/state') {
      return send(200, JSON.stringify({ bookings: state.bookings, blocked: [...state.blocked].sort() }), 'application/json');
    }
    if (req.method !== 'POST') return send(404, 'not found');
    const b = find();
    switch (url.pathname) {
      case '/api/confirm': if (b?.status === '확정대기') b.status = '확정'; return send(204, '');
      case '/api/cancel': if (b?.status === '확정') b.status = '취소'; return send(204, '');
      case '/api/change':
        if (b?.status === '확정' && DAY.test(q('date')) && TIME.test(q('time'))) { b.day = q('date'); b.time = q('time'); }
        return send(204, '');
      case '/api/press': {
        const key = `${q('date')} ${q('time')}`;
        if (!DAY.test(q('date')) || !TIME.test(q('time'))) return send(400, '');
        if (state.blocked.has(key)) state.blocked.delete(key); else state.blocked.add(key);
        return send(204, '');
      }
      // 시연용: 네이버에 새 예약 요청이 들어온 것처럼 확정대기 줄을 더한다.
      case '/api/request':
        if (!DAY.test(q('date')) || !TIME.test(q('time')) || !/^[A-Za-z0-9-]{1,32}$/.test(q('ref'))) return send(400, '');
        if (!b) state.bookings.push({ ref: q('ref'), day: q('date'), time: q('time'), status: '확정대기' });
        return send(204, '');
      default: return send(404, '');
    }
  });
  return new Promise((resolve) => state.server.listen(port, '127.0.0.1', () => {
    const address = state.server.address();
    state.url = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : port}`;
    resolve(state);
  }));
}
