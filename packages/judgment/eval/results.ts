// 평가 실행 결과 파일 — 리포트(report.ts)가 읽는다. 손님 글·모델 답 글은 넣지 않는다(사례 id·태그·틀린 칸 이름·걸린 시간만).
// 실제(가명) 파일로 잰 결과(external)는 태그도 넣지 않는다 — 태그가 사례 내용을 드러낼 수 있어서.
// 기본 저장 폴더 eval/out/은 .gitignore에 있다(결과는 저장소에 올리지 않는다).
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface CaseRun {
  id: string;
  /** 틀린 칸 이름. 빈 배열이면 정답, null이면 형식 오류·호출 실패. */
  wrong: string[] | null;
  /** refersTo를 정답에 적은 사례만 true/false. 나머지는 null. */
  refersToWrong: boolean | null;
  ms: number;
}

export interface EvalRecord {
  suite: 'texts' | 'calls';
  /** 리포트에 보일 세트 이름(예: "합성 글", "실제 통화"). --label로 준다. 없으면 "글"·"통화". */
  label?: string;
  model: string;
  withContext: boolean;
  /** 실제(가명) 파일로 잰 결과인지. 그러면 cases의 tag는 null이다. */
  external: boolean;
  startedAt: string;
  cases: { id: string; tag: string | null }[];
  /** runs[n][i] = n번째 실행의 사례 하나. */
  runs: CaseRun[][];
}

export const DEFAULT_OUT_DIR = fileURLToPath(new URL('./out/', import.meta.url));

/** --out <폴더>가 있으면 그 폴더, 없으면 eval/out/. */
export function outDir(args: readonly string[]): string {
  const at = args.indexOf('--out');
  if (at < 0) return DEFAULT_OUT_DIR;
  const given = args[at + 1];
  if (!given || given.startsWith('--')) throw new Error('--out 뒤에 폴더 경로를 주세요.');
  return given;
}

/** --label <이름>. 없으면 undefined. */
export function labelArg(args: readonly string[]): string | undefined {
  const at = args.indexOf('--label');
  if (at < 0) return undefined;
  const given = args[at + 1];
  if (!given || given.startsWith('--')) throw new Error('--label 뒤에 이름을 주세요.');
  return given.slice(0, 40);
}

/** 결과를 JSON으로 저장하고 경로를 돌려준다. 파일 이름은 묶음·모델·시각. */
export function writeRecord(dir: string, record: EvalRecord): string {
  mkdirSync(dir, { recursive: true });
  const safeModel = record.model.replace(/[^\w.-]+/g, '_').slice(0, 60);
  const stamp = record.startedAt.replace(/[:.]/g, '-');
  const path = join(dir, `${record.suite}-${safeModel}-${record.withContext ? 'ctx' : 'noctx'}-${stamp}.json`);
  writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`);
  return path;
}
