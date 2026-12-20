// 종이 장부 가져오기(사진) — v2.6.2 웹 W10(AC-WEB-64~67). 방문 팀이 원장과 함께 쓴다.
// 흐름: ① 서약 → ② 사진 여러 장 + 횟수 읽는 법 → 판독 → ③ 표에서 고치기(원본 사진 나란히) → ④ [고객 장부에 반영] = 고객 장부 CSV 가져오기와 같은 길 한 번.
// 판독만으로는 고객이 생기지 않는다. 사진은 서버에 남지 않고, 이 화면도 반영이 끝나면 놓는다.
import type { ImportJob, LedgerExtractResponse, TallyRule } from '@bv/contracts';
import { ActionButton } from '@seed-design/react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import { useCustomerImportApi } from '@/features/customerImports/api';
import { issueText, STATUS_TEXT } from '@/features/customerImports/model';
import { useLedgerImportApi } from '@/features/ledgerImport/api';
import { COLUMNS, type EditableRow, failedText, importRows, photoProblem, TALLY_OPTIONS, toEditable, toImportCsv } from '@/features/ledgerImport/model';
import { HttpError } from '@/lib/http';
import { type RetryKey, useRetryKey } from '@/lib/retryKey';
import { LedgerMoveSwitch } from './LedgerMoveSwitch';

const STEPS = ['확인', '사진 올리기', '읽은 내용 고치기', '반영'];

export function LedgerImportPage() {
  const ledger = useLedgerImportApi();
  const imports = useCustomerImportApi();
  const [pledge, setPledge] = useState(false);
  const [photos, setPhotos] = useState<File[]>([]);
  const [rule, setRule] = useState<TallyRule>();
  const [read, setRead] = useState<{ result: LedgerExtractResponse; rows: EditableRow[] }>();
  const [job, setJob] = useState<ImportJob>();
  const [selected, setSelected] = useState(0);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const input = useRef<HTMLInputElement>(null);
  const extractKey = useRetryKey();
  const importKey = useRetryKey();
  const urls = useMemo(() => photos.map((p) => URL.createObjectURL(p)), [photos]);
  useEffect(() => () => urls.forEach((u) => URL.revokeObjectURL(u)), [urls]);

  const step = job ? 3 : read ? 2 : pledge ? 1 : 0;

  function choose(files: File[]) {
    const wrong = photoProblem(files);
    setProblem(wrong ?? undefined);
    if (wrong) return;
    setPhotos(files); setRead(undefined); setJob(undefined);
  }

  async function run<T>(key: RetryKey, request: string, send: (key: string) => Promise<T>): Promise<T | undefined> {
    setBusy(true); setProblem(undefined);
    try {
      const result = await send(key.keyFor(request));
      key.settle();
      return result;
    } catch (error) {
      // 서버가 거절했으면 다음은 새 키, 결과를 모르면(연결 끊김·5xx) 같은 키로 다시 보낸다(설계 05 D5).
      if (error instanceof HttpError && error.status < 500) key.settle();
      setProblem(errorText(error));
      return undefined;
    } finally {
      setBusy(false);
    }
  }

  async function extract() {
    if (!rule) return;
    const request = JSON.stringify([rule, photos.map((p) => [p.name, p.size, p.lastModified])]);
    const result = await run(extractKey, request, (key) => ledger.extract({ photos, tallyRule: rule }, key));
    if (result) { setRead({ result, rows: result.rows.map(toEditable) }); setSelected(0); }
  }

  async function apply() {
    if (!read) return;
    const content = toImportCsv(read.rows);
    const done = await run(importKey, content, (key) => imports.run({ fileName: '종이장부_사진판독.csv', content }, key));
    if (!done) return;
    setJob(done);
    // 반영이 끝나면 사진을 놓는다(서약). 오류 줄이 남았으면 고쳐서 다시 넣을 때 원본을 봐야 하니 그때까지 둔다.
    if (!done.rows.some((r) => r.status === 'error')) setPhotos([]);
  }

  /** 반영 결과의 오류 줄만 표로 되돌린다. 들어간 줄은 다시 보내지 않는다(CSV 줄 번호 = 머리글 1 + importRows 순서). */
  function fixErrors() {
    if (!read || !job) return;
    const wrong = new Set(job.rows.filter((r) => r.status === 'error').map((r) => r.line - 2));
    setRead({ ...read, rows: importRows(read.rows).filter((_, i) => wrong.has(i)) });
    setSelected(0); setJob(undefined);
  }

  const edit = (i: number, patch: Partial<EditableRow>) =>
    setRead((r) => r && { ...r, rows: r.rows.map((row, j) => (j === i ? { ...row, ...patch } : row)) });
  const included = read?.rows.filter((r) => r.include).length ?? 0;
  const current = read?.rows[selected];

  return (
    <div className="flex flex-col gap-4 px-4 pt-6 pb-8 md:px-0 md:pt-0">
      <Link to="/settings" className="text-sm text-ink-soft md:hidden">‹ 설정</Link>
      <h1 className="text-xl font-semibold text-ink">종이 장부 가져오기 (사진)</h1>
      <LedgerMoveSwitch />
      <ol aria-label="단계" className="flex flex-wrap gap-3 text-sm">
        {STEPS.map((s, i) => <li key={s} aria-current={i === step ? 'step' : undefined} className={i === step ? 'font-bold text-ink' : 'text-ink-soft'}>{i + 1}. {s}</li>)}
      </ol>

      <section className="flex flex-col gap-3 rounded-xl border border-line bg-surface p-4">
        <label className="flex items-start gap-2 text-sm text-ink">
          <input type="checkbox" checked={pledge} onChange={(e) => setPledge(e.target.checked)} className="mt-1" />
          장부 이관 말고는 쓰지 않고, 반영이 끝나면 사진을 지울게요.
        </label>
        <fieldset className="flex flex-col gap-1 text-sm text-ink" disabled={!pledge || busy}>
          <legend className="mb-1 font-medium">횟수 표기 읽는 법(앞 몇 장을 보고 골라 주세요)</legend>
          {TALLY_OPTIONS.map((o) => (
            <label key={o.value} className="flex gap-2">
              <input type="radio" name="tallyRule" value={o.value} checked={rule === o.value} onChange={() => setRule(o.value)} />
              {o.label} <span className="text-ink-soft">· {o.example}</span>
            </label>
          ))}
        </fieldset>
        <div className="flex flex-wrap items-center gap-2">
          {/* 판독 중에는 사진·읽는 법을 바꾸지 못한다(늦게 온 이전 결과가 새 사진과 섞이지 않게) */}
          <ActionButton variant="neutralWeak" size="medium" disabled={!pledge || busy} onClick={() => input.current?.click()}>사진 고르기</ActionButton>
          <input ref={input} type="file" multiple accept="image/jpeg,image/png" aria-label="장부 사진" className="sr-only" disabled={!pledge || busy}
            onChange={(e) => { choose([...(e.target.files ?? [])]); e.target.value = ''; }} />
          {photos.length > 0 && <span className="text-sm text-ink-soft">사진 {photos.length}장</span>}
          <ActionButton variant="brandSolid" size="medium" disabled={!pledge || !rule || photos.length === 0} loading={busy && !read} onClick={() => void extract()}>
            사진 읽기
          </ActionButton>
        </div>
        <p className="text-sm text-ink-soft">jpg·png로 한 번에 20장, 한 장 10MB·합쳐 60MB까지. 읽기만으로는 고객이 생기지 않아요.</p>
        {problem && <p role="alert" className="text-sm text-critical-text">{problem}</p>}
      </section>

      {read && !job && (
        <section aria-label="읽은 내용" className="flex flex-col gap-3 rounded-xl border border-line bg-surface p-4">
          <p className="text-sm text-ink">
            사진 {photos.length}장 중 {photos.length - read.result.failedPhotos.length}장에서 {read.rows.length}줄을 읽었어요. 노란 칸은 다시 확인해 주세요.
          </p>
          {read.result.failedPhotos.length > 0 && <p role="alert" className="text-sm font-semibold text-critical-text">{failedText(read.result.failedPhotos.length)}</p>}
          <div className="grid gap-4 lg:grid-cols-[1fr_320px]">
            <div className="overflow-x-auto">
              <table aria-label="읽은 줄" className="w-full text-left text-sm">
                <thead className="whitespace-nowrap text-ink-soft">
                  <tr className="border-b border-line">
                    <th scope="col" className="py-2 pr-2 font-medium">넣기</th>
                    {COLUMNS.map(([, label]) => <th key={label} scope="col" className="py-2 pr-2 font-medium">{label}</th>)}
                    <th scope="col" className="py-2 font-medium">원본</th>
                  </tr>
                </thead>
                <tbody>
                  {read.rows.map((row, i) => (
                    <tr key={i} className={`border-b border-line align-top ${i === selected ? 'bg-neutral-weak' : ''}`}>
                      <td className="py-1 pr-2"><input type="checkbox" aria-label={`${i + 1}번째 줄 넣기`} checked={row.include} onChange={(e) => edit(i, { include: e.target.checked })} /></td>
                      {COLUMNS.map(([key, label]) => (
                        <td key={key} className="py-1 pr-2">
                          <input aria-label={`${i + 1}번째 줄 ${label}`} value={row[key]} onChange={(e) => edit(i, { [key]: e.target.value })} data-unsure={row.unsure.includes(key) || undefined}
                            className={`w-full min-w-20 rounded border border-line px-1 py-0.5 ${row.unsure.includes(key) ? 'bg-[var(--seed-color-bg-warning-weak)]' : 'bg-surface'}`} />
                        </td>
                      ))}
                      <td className="py-1"><button type="button" className="whitespace-nowrap text-brand-text underline" onClick={() => setSelected(i)}>{row.photoIndex + 1}번 사진</button></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {current && urls[current.photoIndex] && <PhotoZoom src={urls[current.photoIndex]!} box={current.box} label={`${current.photoIndex + 1}번 사진 원본`} />}
          </div>
          <div className="flex flex-wrap gap-2">
            <ActionButton variant="brandSolid" size="large" disabled={!pledge || included === 0} loading={busy} onClick={() => void apply()}>고객 장부에 반영</ActionButton>
            <span className="self-center text-sm text-ink-soft">넣기로 둔 {included}줄을 고객 장부 가져오기로 한 번에 넣어요.</span>
          </div>
        </section>
      )}

      {job && (
        <section aria-label="반영 결과" className="flex flex-col gap-3 rounded-xl border border-line bg-surface p-4">
          <h2 className="text-base font-bold text-ink">{job.alreadyImported ? '이미 반영한 내용이에요' : `고객 ${job.totals.customersCreated}명을 반영했어요`}</h2>
          <table aria-label="줄별 결과" className="w-full text-left text-sm">
            <tbody>
              {job.rows.map((r) => (
                <tr key={r.line} className="border-b border-line align-top">
                  <td className="py-2 pr-3">{r.name ?? `${r.line - 1}번째 줄`}</td>
                  <td className={`py-2 pr-3 ${r.status === 'error' ? 'font-semibold text-critical-text' : ''}`}>{STATUS_TEXT[r.status]}</td>
                  <td className="py-2">{r.issues.map((issue) => <p key={issue.code}>{issueText(issue)}</p>)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {job.rows.some((r) => r.status === 'error') && (
            <div><ActionButton variant="neutralWeak" size="medium" onClick={fixErrors}>오류 줄 고치기</ActionButton></div>
          )}
          <p className="text-sm text-ink-soft">서약대로 휴대폰·컴퓨터에 남은 장부 사진도 지워 주세요.</p>
        </section>
      )}
    </div>
  );
}

/** 원본 사진에 읽은 칸 위치를 표시하고, [크게 보기]로 그 자리를 확대한다. */
function PhotoZoom({ src, box, label }: { src: string; box: EditableRow['box']; label: string }) {
  const [zoom, setZoom] = useState(false);
  const mark = useRef<HTMLDivElement>(null);
  useEffect(() => { if (zoom) mark.current?.scrollIntoView?.({ block: 'center', inline: 'center' }); }, [zoom, src, box]);
  return (
    <figure aria-label={label} className="flex flex-col gap-2">
      <div className="max-h-[480px] overflow-auto rounded border border-line">
        <div className="relative" style={{ width: zoom ? '250%' : '100%' }}>
          <img src={src} alt={label} className="block w-full" />
          {box && <div ref={mark} className="absolute border-2 border-brand" style={{ left: `${box.x * 100}%`, top: `${box.y * 100}%`, width: `${box.w * 100}%`, height: `${box.h * 100}%` }} />}
        </div>
      </div>
      <ActionButton variant="neutralWeak" size="small" onClick={() => setZoom((z) => !z)}>{zoom ? '작게 보기' : '크게 보기'}</ActionButton>
    </figure>
  );
}

function errorText(error: unknown): string {
  if (error instanceof HttpError) {
    if (error.code === 'PLEDGE_REQUIRED') return '사진을 올리기 전에 서약에 표시해 주세요.';
    if (error.code === 'PHOTO_INVALID') return 'jpg·png 사진을 한 번에 20장, 한 장 10MB·합쳐 60MB까지 올릴 수 있어요.';
    if (error.code === 'EXTRACT_UNAVAILABLE') return '지금은 사진을 읽을 수 없어요. 잠시 뒤 다시 눌러 주세요.';
    if (error.code === 'CSV_INVALID') return '표 내용을 고객 장부로 바꾸지 못했어요. 칸을 다시 확인해 주세요.';
    if (error.status < 500) return '요청을 처리하지 못했어요. 다시 시도해 주세요.';
  }
  return '연결이 불안정해요. 잠시 뒤 다시 시도해 주세요.';
}
