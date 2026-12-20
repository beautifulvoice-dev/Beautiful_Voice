// 문자 양식(W-4, BEA-169, 설계 2026-11-29 D-T7~D-T10): 왼쪽 기본 4종 목록 → 오른쪽 종류·이름(고정)·변수 칩·본문·실시간 미리보기·저장.
// 변수 칩은 누르면 본문 커서 자리에 넣는다. 그 종류에 못 쓰는 변수 칩은 꺼진다(@bv/sms 허용표, §7.1).
// 바이트·SMS/LMS·저장 거부 이유와 위치는 서버와 같은 함수(@bv/sms)로 바로 계산한다(T2·T3). 서버가 저장 때 최종 검사한다.
import { ActionButton } from '@seed-design/react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { EmptyState, ErrorState } from '@/components/states/DataState';
import { randomKey } from '@/features/settings/useSaveAction';
import { SmsTemplateConflictError, SmsTemplateInvalidError, useSmsTemplateApi, type SmsTemplateApi } from '@/features/smsTemplates/api';
import { TEMPLATE_ORDER, TEMPLATE_TEXT, TEMPLATE_VARIABLES, type SmsTemplate } from '@/features/smsTemplates/model';
import { smsRules, templateErrorMessage, type TemplateRules } from '@/features/smsTemplates/rules';
import { NetworkError } from '@/lib/http';
import { useLoad } from '@/lib/useLoad';

export function TemplatesPage() {
  const api = useSmsTemplateApi();
  return (
    <div className="flex flex-col gap-4 px-4 pt-6 pb-8 md:px-0 md:pt-0">
      <Link to="/settings" className="text-sm text-ink-soft md:hidden">
        ‹ 설정
      </Link>
      <h1 className="text-xl font-semibold text-ink">문자 양식</h1>
      {api ? <TemplatesView api={api} rules={smsRules} /> : <EmptyState title="문자 양식은 준비 중이에요" />}
    </div>
  );
}

function TemplatesView({ api, rules }: { api: SmsTemplateApi; rules: TemplateRules }) {
  const load = useCallback(() => api.list(), [api]);
  const { state, reload } = useLoad(load);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // 저장한 행으로 목록을 갱신한다(다시 불러오지 않아도 미리보기·version이 맞게).
  const [saved, setSaved] = useState<Record<string, SmsTemplate>>({});

  if (state.status === 'loading') return <p className="py-8 text-center text-sm text-ink-soft">불러오는 중…</p>;
  if (state.status === 'error') return <ErrorState onRetry={reload} />;
  const templates = TEMPLATE_ORDER.map((k) => state.data.find((t) => t.key === k))
    .filter((t): t is SmsTemplate => t !== undefined)
    .map((t) => saved[t.id] ?? t);
  if (templates.length === 0) return <EmptyState title="문자 양식이 아직 없어요" />;
  const selected = templates.find((t) => t.id === selectedId) ?? templates[0]!;

  return (
    <div className="flex flex-col gap-4 md:flex-row md:items-start">
      <ul aria-label="템플릿 목록" className="flex flex-col divide-y divide-line rounded-xl border border-line bg-surface md:w-56 md:shrink-0">
        {templates.map((t) => (
          <li key={t.id}>
            <button
              type="button"
              aria-current={t.id === selected.id ? 'true' : undefined}
              onClick={() => setSelectedId(t.id)}
              className={`flex w-full flex-col gap-0.5 p-3 text-left ${t.id === selected.id ? 'bg-brand-weak' : ''}`}
            >
              <strong className="text-sm font-semibold text-ink">{TEMPLATE_TEXT[t.key].name}</strong>
              <span className="text-sm text-brand-text">{TEMPLATE_TEXT[t.key].kind}</span>
              <span className="truncate text-sm text-ink-soft">{t.body.split('\n')[0]}</span>
            </button>
          </li>
        ))}
      </ul>
      {/* 종류를 바꾸면 편집기를 새로 연다 — 저장하지 않은 입력이 다른 종류로 넘어가지 않게. */}
      <TemplateEditor key={selected.id} template={selected} api={api} rules={rules} onSaved={(t) => setSaved((s) => ({ ...s, [t.id]: t }))} />
    </div>
  );
}

function TemplateEditor({
  template,
  api,
  rules,
  onSaved,
}: {
  template: SmsTemplate;
  api: SmsTemplateApi;
  rules: TemplateRules;
  onSaved: (t: SmsTemplate) => void;
}) {
  const [body, setBody] = useState(template.body);
  const [base, setBase] = useState(template);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  // 409 뒤 [최신 내용 불러오기]: 입력은 두고, 다른 곳에서 저장한 내용을 보여 주며 다음 저장은 최신 version으로(#109 리뷰, 메뉴 화면과 같은 흐름).
  const [conflict, setConflict] = useState(false);
  const [latestBody, setLatestBody] = useState<string | null>(null);
  // 409가 함께 준 최신 양식 — [최신 내용 불러오기]가 다시 묻지 않고 바로 보여 준다(서버 #118 details.current).
  const latest = useRef<SmsTemplate | null>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const pendingCaret = useRef<number | null>(null);
  // 응답을 못 받은 같은 내용 재시도는 같은 키 — 서버가 첫 결과를 돌려준다(절대 규칙 6).
  const retry = useRef<{ body: string; key: string } | null>(null);
  const allowed = rules.allowed(template.key);
  const preview = rules.preview(template.key, body);
  const empty = body.trim() === '';
  const changed = body !== base.body;
  // 빈 본문은 따로 안내하므로 규칙 오류에서 뺀다.
  const ruleError = empty ? undefined : preview.error;

  useEffect(() => {
    if (pendingCaret.current === null || !textarea.current) return;
    textarea.current.focus();
    textarea.current.setSelectionRange(pendingCaret.current, pendingCaret.current);
    pendingCaret.current = null;
  }, [body]);

  /** 문제 글자를 본문에서 골라 보여 준다(서버·@bv/sms 위치는 textarea와 같은 UTF-16 기준). */
  const showAt = (index: number) => {
    const el = textarea.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(index, Math.min(index + 1, body.length));
  };

  const insert = (variable: string) => {
    const el = textarea.current;
    const token = `{${variable}}`;
    const start = el?.selectionStart ?? body.length;
    const end = el?.selectionEnd ?? body.length;
    pendingCaret.current = start + token.length;
    setBody(body.slice(0, start) + token + body.slice(end));
    setMessage(null);
  };

  const save = async () => {
    setSaving(true);
    setMessage(null);
    const key = retry.current?.body === body ? retry.current.key : randomKey();
    retry.current = { body, key };
    try {
      const next = await api.update(base.id, body, { version: base.version, idempotencyKey: key });
      retry.current = null;
      setBase(next);
      onSaved(next);
      setLatestBody(null);
      setMessage({ kind: 'ok', text: '저장했어요.' });
    } catch (err) {
      if (!(err instanceof NetworkError)) retry.current = null;
      setConflict(err instanceof SmsTemplateConflictError);
      latest.current = err instanceof SmsTemplateConflictError ? err.current : null;
      setMessage({
        kind: 'error',
        text: err instanceof SmsTemplateConflictError
          ? '다른 곳에서 먼저 고쳤어요. 입력은 그대로 두었어요.'
          : err instanceof SmsTemplateInvalidError
            ? templateErrorMessage({ code: err.reason, ...err.detail })
            : err instanceof NetworkError
              ? '저장 결과를 확인하지 못했어요. 같은 내용으로 다시 시도해 주세요.'
              : '저장하지 못했어요. 다시 시도해 주세요.',
      });
    } finally {
      setSaving(false);
    }
  };

  async function loadLatest() {
    try {
      const fresh = latest.current ?? (await api.list()).find((t) => t.id === base.id);
      latest.current = null;
      if (!fresh) return setMessage({ kind: 'error', text: '양식을 찾지 못했어요. 화면을 새로 열어 주세요.' });
      setBase(fresh);
      onSaved(fresh);
      setLatestBody(fresh.body);
      setConflict(false);
      setMessage(null);
    } catch {
      setMessage({ kind: 'error', text: '최신 내용을 불러오지 못했어요. 다시 시도해 주세요.' });
    }
  }

  return (
    <section className="flex min-w-0 flex-1 flex-col gap-4 rounded-xl border border-line bg-surface p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="flex flex-col gap-0.5">
          <span className="text-sm text-brand-text">{TEMPLATE_TEXT[template.key].kind}</span>
          <h2 className="text-lg font-semibold text-ink">{TEMPLATE_TEXT[template.key].name}</h2>
        </div>
        <ActionButton variant="brandSolid" size="medium" loading={saving} disabled={!changed || empty || ruleError !== undefined} onClick={save}>
          저장
        </ActionButton>
      </div>

      <div className="flex flex-col gap-2">
        <p className="text-sm text-ink-soft">문자에 자동으로 들어갈 내용 (누르면 커서 자리에 들어가요)</p>
        <div className="flex flex-wrap gap-2">
          {TEMPLATE_VARIABLES.map((v) => (
            <button
              key={v}
              type="button"
              disabled={allowed !== null && !allowed.includes(v)}
              onClick={() => insert(v)}
              className="rounded-md border border-control-line px-2 py-1 text-sm text-ink disabled:opacity-40"
            >
              {`{${v}}`}
            </button>
          ))}
        </div>
      </div>

      <div className="flex flex-col gap-1">
        <textarea
          ref={textarea}
          aria-label="본문"
          value={body}
          onChange={(e) => {
            setBody(e.target.value);
            setMessage(null);
          }}
          rows={5}
          className="w-full rounded-lg border border-control-line bg-surface px-3 py-2 text-base text-ink"
        />
        {empty && <p className="text-sm text-critical-text">본문을 적어 주세요.</p>}
        {ruleError && (
          <p className="text-sm text-critical-text">
            {ruleError.message}
            {ruleError.index !== undefined && (
              <button type="button" className="ml-2 underline" onClick={() => showAt(ruleError.index!)}>
                위치 보기
              </button>
            )}
          </p>
        )}
        {message && (
          <p role={message.kind === 'ok' ? 'status' : 'alert'} className={`text-sm ${message.kind === 'ok' ? 'text-ink-soft' : 'text-critical-text'}`}>
            {message.text}
            {conflict && (
              <button type="button" className="ml-2 underline" onClick={loadLatest}>
                최신 내용 불러오기
              </button>
            )}
          </p>
        )}
        {latestBody !== null && (
          <p className="rounded-md border border-line bg-neutral-weak px-3 py-2 text-sm whitespace-pre-line text-ink-soft">
            {`다른 곳에서 저장한 내용: ${latestBody}`}
          </p>
        )}
      </div>

      <section aria-label="실시간 미리보기" className="flex flex-col gap-2 border-t border-line pt-4">
        <div className="flex items-baseline justify-between gap-2">
          <h3 className="text-sm font-semibold text-ink">실시간 미리보기</h3>
          <span className="text-sm text-brand-text tabular-nums">
            {preview.byteLength === undefined ? '저장할 수 없는 본문' : `예시 기준 ${preview.byteLength}B · ${preview.messageType === 'LMS' ? '장문' : '단문'}`}
          </span>
        </div>
        {/* 문자 미리보기 인용 박스: 왼쪽 컬러 줄(네일팁) 없이 연한 표면 + 전체 테두리(디자인 D-2). */}
        <p className="rounded-md border border-line bg-neutral-weak px-3 py-2 text-sm whitespace-pre-line text-ink">{preview.text}</p>
      </section>
    </section>
  );
}
