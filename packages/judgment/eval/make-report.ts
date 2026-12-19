// 평가 결과 파일 → HTML 리포트. 모델을 부르지 않는다.
// 실행: pnpm --filter @bv/judgment eval:report [결과.json …] [--html <저장 경로>]
// 결과 파일을 안 주면 eval/out/의 결과(*.json)를 모두 읽는다. 저장 경로 기본은 eval/out/report.html.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { buildReport } from './report.ts';
import { DEFAULT_OUT_DIR, type EvalRecord } from './results.ts';

const args = process.argv.slice(2);
const htmlAt = args.indexOf('--html');
const htmlPath = htmlAt >= 0 ? args[htmlAt + 1] : join(DEFAULT_OUT_DIR, 'report.html');
if (!htmlPath || htmlPath.startsWith('--')) {
  console.error('--html 뒤에 저장할 경로를 주세요.');
  process.exit(2);
}
const given = args.filter((a, i) => !a.startsWith('--') && !(htmlAt >= 0 && i === htmlAt + 1));
let files: string[];
try {
  files = given.length > 0 ? given.map((f) => resolve(f))
    : readdirSync(DEFAULT_OUT_DIR).filter((f) => f.endsWith('.json')).sort().map((f) => join(DEFAULT_OUT_DIR, f));
} catch {
  files = [];
}
if (files.length === 0) {
  console.error('결과 파일이 없어요. 먼저 eval:texts나 eval:calls를 돌리세요(결과는 eval/out/에 남아요).');
  process.exit(2);
}
const records = files.map((f) => JSON.parse(readFileSync(f, 'utf8')) as EvalRecord);
writeFileSync(htmlPath, buildReport(records));
console.log(`리포트 ${resolve(htmlPath)} (결과 ${records.length}개)`);
