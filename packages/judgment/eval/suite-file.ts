// 평가 실행기가 읽을 사례 파일과 실패 표시 — 실제 자료로 잴 때 지킬 것(설계 8·9절, 12/19 PM: 가명 파일만).
// - 기본은 저장소 안의 합성 세트. --file <경로>로 가명 처리한 실제 파일을 읽는다.
// - 실제 파일은 저장소 밖에만 둔다(공개 저장소). 저장소 안 경로를 주면 읽지 않는다.
// - 화면에는 사례 id·태그·틀린 칸 이름만 찍는다. 오류 메시지는 모델 답이나 원문을 담을 수 있어 이름·HTTP 상태만 남긴다.
import { readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** 이 저장소의 맨 위 폴더(packages/judgment/eval 에서 세 칸 위). */
export const REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));

const inside = (root: string, path: string) => {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
};

/** --file <경로>가 있으면 그 파일(저장소 밖만), 없으면 기본 합성 세트. */
export function suitePath(args: readonly string[], fallback: URL, root: string = REPO_ROOT): { path: string; external: boolean } {
  const at = args.indexOf('--file');
  if (at < 0) return { path: fileURLToPath(fallback), external: false };
  const given = args[at + 1];
  if (!given || given.startsWith('--')) throw new Error('--file 뒤에 파일 경로를 주세요.');
  const path = realpathSync(resolve(given));
  if (inside(realpathSync(root), path)) throw new Error('실제 자료 파일은 저장소 밖에 두세요(공개 저장소). 저장소 안 파일은 읽지 않아요.');
  return { path, external: true };
}

export const readSuite = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T;

/** 실패 한 줄: HTTP 상태나 오류 이름만. 메시지 본문(모델 답·원문이 섞일 수 있음)은 찍지 않는다. */
export function failText(error: unknown): string {
  if (error instanceof Error) return /^HTTP \d{3}$/.test(error.message) ? error.message : error.name;
  return 'Error';
}

/**
 * 실제(가명) 파일을 모델에 보내기 전 확인 — D-175: 공급자 ZDR(무보존·학습 제외) 확인(BVphaseweb #177) 전에는 합성 자료만.
 * 확인이 끝났을 때만 BV_EVAL_REAL_DATA=zdr-confirmed 를 넣고 돌린다. 합성 세트(기본)는 막지 않는다.
 */
export function realDataBlocked(external: boolean, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!external || env.BV_EVAL_REAL_DATA === 'zdr-confirmed') return null;
  return '실제(가명) 자료는 공급자 ZDR 확인(D-175, BVphaseweb #177) 뒤에만 모델에 보내요. 확인됐으면 BV_EVAL_REAL_DATA=zdr-confirmed 를 넣어 주세요.';
}
