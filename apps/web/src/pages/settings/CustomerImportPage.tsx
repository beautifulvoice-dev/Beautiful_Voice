// 고객 장부 가져오기 (CSV) — S7 화면(BEA-230 ④, rev.3.1 §9, 설계 2026-11-30 S7 §4·D7·D8·D9).
// 시안: 문자·설정의 "고객 장부 가져오기 (CSV) · 열기" 한 줄 → 열었을 때 화면은 시안에 없어 설정 하위 화면으로 둔다(해나 12/02).
// 흐름: ① 양식 내려받기 + 파일 고르기 → ② 서버 미리 보기(건수 + 문제 줄만) → ③ [N명 가져오기] 확인 → ④ 결과.
import type { ImportJob, ImportReport } from '@bv/contracts';
import { ActionButton, AlertDialog } from '@seed-design/react';
import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { Link } from 'react-router';
import { useCustomerImportApi, type CustomerImportApi, type ImportFile } from '@/features/customerImports/api';
import { csvInvalidText, issueText, problemRows, readCsvFile, STATUS_TEXT, TEMPLATE_CSV } from '@/features/customerImports/model';
import { HttpError } from '@/lib/http';
import { useRetryKey } from '@/lib/retryKey';
import { ConfirmTitle } from '@/components/ConfirmTitle';
import { LedgerMoveSwitch } from './LedgerMoveSwitch';

type Step =
  | { kind: 'idle' }
  | { kind: 'previewing'; file: ImportFile }
  | { kind: 'previewed'; file: ImportFile; report: ImportReport }
  | { kind: 'done'; job: ImportJob };

const dateTime = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' });

export function CustomerImportPage() {
  const api = useCustomerImportApi();
  return (
    <div className="flex flex-col gap-4 px-4 pt-6 pb-8 md:px-0 md:pt-0">
      <Link to="/settings" className="text-sm text-ink-soft md:hidden">‹ 설정</Link>
      <h1 className="text-xl font-semibold text-ink">고객 장부 가져오기 (CSV)</h1>
      <LedgerMoveSwitch />
      <ImportView api={api} />
    </div>
  );
}

function ImportView({ api }: { api: CustomerImportApi }) {
  const [step, setStep] = useState<Step>({ kind: 'idle' });
  const [problem, setProblem] = useState<string>();
  const [confirming, setConfirming] = useState(false);
  const [running, setRunning] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const doneTitle = useRef<HTMLHeadingElement>(null);
  const retryKey = useRetryKey();
  // 긴 미리 보기 아래에서 확정해도 결과를 놓치지 않게: 결과 제목으로 올리고 포커스를 옮긴다(12/21 사용자 QA UX-08).
  useEffect(() => {
    if (step.kind !== 'done') return;
    doneTitle.current?.scrollIntoView({ block: 'start' });
    doneTitle.current?.focus({ preventScroll: true });
  }, [step.kind]);

  async function choose(event: ChangeEvent<HTMLInputElement>) {
    const picked = event.target.files?.[0];
    event.target.value = ''; // 같은 파일을 다시 골라도 change가 오게
    if (!picked) return;
    setProblem(undefined);
    const read = await readCsvFile(picked);
    if (!read.ok) {
      setProblem(read.message);
      setStep({ kind: 'idle' });
      return;
    }
    const file = { fileName: picked.name, content: read.content };
    setStep({ kind: 'previewing', file });
    try {
      setStep({ kind: 'previewed', file, report: await api.preview(file) });
    } catch (error) {
      setProblem(errorText(error));
      setStep({ kind: 'idle' });
    }
  }

  async function run() {
    if (step.kind !== 'previewed' || running) return;
    setRunning(true);
    setProblem(undefined);
    try {
      const job = await api.run(step.file, retryKey.keyFor(JSON.stringify(step.file)));
      retryKey.settle();
      setConfirming(false);
      setStep({ kind: 'done', job });
    } catch (error) {
      // 서버가 거절했으면 다음은 새 키, 결과를 모르면(연결 끊김·5xx) 같은 키로 다시 보낸다(설계 05 D5).
      if (error instanceof HttpError && error.status < 500) retryKey.settle();
      setConfirming(false);
      setProblem(errorText(error));
    } finally {
      setRunning(false);
    }
  }

  const report = step.kind === 'previewed' ? step.report : step.kind === 'done' ? step.job : null;
  return (
    <div className="flex flex-col gap-4">
      <section className="flex flex-col gap-3 rounded-xl border border-line bg-surface p-4">
        <p className="text-sm text-ink">
          종이 장부를 옮긴 CSV 파일 하나로 고객·선불 잔액·횟수권·기록을 한 번에 등록해요. 저장하기 전에 무엇이 생기는지 먼저 보여 드리고,
          같은 파일은 두 번 들어가지 않아요.
        </p>
        <p className="text-sm text-ink-soft">엑셀 파일은 '다른 이름으로 저장 → CSV'로 저장해 올려 주세요. 한 번에 2,000줄·1MB까지예요.</p>
        <div className="flex flex-wrap gap-2">
          <ActionButton variant="brandSolid" size="medium" onClick={() => input.current?.click()} loading={step.kind === 'previewing'}>
            CSV 파일 고르기
          </ActionButton>
          {/* 옆 버튼과 같은 SEED 버튼 모양(손으로 꾸민 링크는 크기·테두리가 달랐음). */}
          <ActionButton asChild variant="neutralWeak" size="medium">
            <a href={`data:text/csv;charset=utf-8,${encodeURIComponent(TEMPLATE_CSV)}`} download="고객장부_양식.csv">양식 내려받기</a>
          </ActionButton>
          <input ref={input} type="file" accept=".csv,text/csv" aria-label="CSV 파일" className="sr-only" onChange={(e) => void choose(e)} />
        </div>
        {problem && <p role="alert" className="text-sm text-critical-text">{problem}</p>}
      </section>

      {step.kind === 'previewing' && <p role="status" className="text-sm text-ink-soft">파일을 확인하는 중이에요…</p>}

      {report && (
        <section aria-label={step.kind === 'done' ? '가져온 결과' : '미리 보기'} className="flex flex-col gap-3 rounded-xl border border-line bg-surface p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 ref={doneTitle} tabIndex={-1} className="scroll-mt-4 text-base font-bold text-ink outline-none">
              {step.kind === 'done'
                ? step.job.alreadyImported
                  ? `이미 가져온 파일이에요 (${dateTime.format(new Date(step.job.createdAt))})`
                  : '가져왔어요'
                : '가져오기 전에 확인해 주세요'}
            </h2>
            {step.kind === 'done' && (
              <ActionButton asChild variant="neutralWeak" size="small">
                <Link to="/customers">고객 목록 보기</Link>
              </ActionButton>
            )}
          </div>
          <p className="text-sm text-ink-soft">{step.kind === 'done' ? step.job.fileName : step.kind === 'previewed' ? step.file.fileName : ''}</p>
          <Totals report={report} />
          {report.ignoredColumns.length > 0 && (
            <p className="text-sm text-ink-soft">읽지 않은 칸: {report.ignoredColumns.join(', ')}</p>
          )}
          <ProblemTable report={report} />
          {step.kind === 'previewed' && (
            <div className="flex flex-wrap gap-2">
              <ActionButton variant="brandSolid" size="large" disabled={report.totals.customersCreated === 0} onClick={() => setConfirming(true)}>
                {report.totals.customersCreated}명 가져오기
              </ActionButton>
              <ActionButton variant="neutralWeak" size="large" onClick={() => { setStep({ kind: 'idle' }); setProblem(undefined); }}>
                취소
              </ActionButton>
            </div>
          )}
        </section>
      )}

      {step.kind === 'previewed' && (
        <AlertDialog.Root open={confirming} onOpenChange={(open) => !running && setConfirming(open)}>
          <AlertDialog.Backdrop />
          <AlertDialog.Positioner>
            <AlertDialog.Content>
              <AlertDialog.Header>
                <ConfirmTitle disabled={running}>고객 {step.report.totals.customersCreated}명을 가져올까요?</ConfirmTitle>
                <AlertDialog.Description>
                  {step.report.totals.rowsWithErrors > 0 ? `오류 ${step.report.totals.rowsWithErrors}줄은 빼고 가져와요. ` : ''}
                  가져온 선불 잔액·횟수권은 '장부에서 옮김'으로 남아요.
                </AlertDialog.Description>
              </AlertDialog.Header>
              <AlertDialog.Footer className="gap-[5px]">
                <AlertDialog.Action asChild>
                  <ActionButton variant="neutralWeak" size="large" flexGrow={1} disabled={running}>그만두기</ActionButton>
                </AlertDialog.Action>
                <ActionButton variant="brandSolid" size="large" flexGrow={1} loading={running} onClick={() => void run()}>
                  가져오기
                </ActionButton>
              </AlertDialog.Footer>
            </AlertDialog.Content>
          </AlertDialog.Positioner>
        </AlertDialog.Root>
      )}
    </div>
  );
}

function Totals({ report }: { report: ImportReport }) {
  const { totals } = report;
  const items: [string, number][] = [
    ['신규 고객', totals.customersCreated], ['같은 번호로 묶인 줄', totals.rowsMerged], ['이미 있는 번호', totals.rowsSkippedExisting],
    ['오류 줄', totals.rowsWithErrors], ['경고 줄', totals.rowsWithWarnings], ['횟수권', totals.passesCreated],
  ];
  return (
    <dl aria-label="건수" className="grid grid-cols-2 gap-2 sm:grid-cols-3">
      {items.map(([label, value]) => (
        <div key={label} className="rounded-lg bg-neutral-weak px-3 py-2">
          <dt className="text-sm text-ink-soft">{label}</dt>
          <dd className={`text-base font-bold tabular-nums ${label === '오류 줄' && value > 0 ? 'text-critical-text' : 'text-ink'}`}>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function ProblemTable({ report }: { report: ImportReport }) {
  const rows = problemRows(report.rows);
  if (rows.length === 0) return <p className="text-sm text-ink-soft">확인할 줄이 없어요.</p>;
  return (
    // 폰(375)에서도 옆으로 밀리지 않게 이유 칸은 줄바꿈한다.
    <div>
      <table aria-label="확인할 줄" className="w-full text-left text-sm">
        <thead className="text-ink-soft">
          <tr className="border-b border-line">
            <th scope="col" className="py-2 pr-3 font-medium">줄</th>
            <th scope="col" className="py-2 pr-3 font-medium">이름</th>
            <th scope="col" className="py-2 pr-3 font-medium">상태</th>
            <th scope="col" className="py-2 font-medium">이유</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.line} className="border-b border-line align-top">
              <td className="py-2 pr-3 tabular-nums">{row.line}</td>
              <td className="py-2 pr-3">{row.name ?? '—'}</td>
              <td className={`py-2 pr-3 ${row.status === 'error' ? 'font-semibold text-critical-text' : ''}`}>{STATUS_TEXT[row.status]}</td>
              <td className="py-2">{row.issues.map((issue) => <p key={issue.code}>{issueText(issue)}</p>)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function errorText(error: unknown): string {
  if (error instanceof HttpError) {
    if (error.code === 'CSV_INVALID') return csvInvalidText(error.details);
    if (error.status === 413) return '파일이 너무 커요. 1MB까지 올릴 수 있어요.';
    if (error.status < 500) return '파일을 확인하지 못했어요. 양식을 내려받아 머리글을 맞춰 주세요.';
  }
  return '연결이 불안정해요. 잠시 뒤 다시 시도해 주세요.';
}
