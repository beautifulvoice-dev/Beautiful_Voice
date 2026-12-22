import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as suiteFile from '../eval/suite-file.ts';
import { failText, readSuite, REPO_ROOT, suitePath } from '../eval/suite-file.ts';

// 실제(가명) 자료로 잴 때의 안전장치 — 저장소 밖 파일만 읽고, 실패 줄에 원문이 새지 않는다(설계 8·9절).
const DEFAULT = new URL('../eval/texts.json', import.meta.url);

describe('평가 사례 파일', () => {
  it('--file이 없으면 저장소 안 합성 세트', () => {
    assert.deepEqual(suitePath([], DEFAULT), { path: fileURLToPath(DEFAULT), external: false });
  });

  it('--file은 저장소 밖 파일만 읽는다', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bv-eval-'));
    try {
      const file = join(dir, 'pseudo.json');
      writeFileSync(file, JSON.stringify({ cases: [] }));
      const picked = suitePath(['--runs', '1', '--file', file], DEFAULT);
      assert.equal(picked.external, true);
      assert.deepEqual(readSuite(picked.path), { cases: [] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('저장소 안 경로·경로 없는 --file은 거절(공개 저장소)', () => {
    assert.throws(() => suitePath(['--file', fileURLToPath(DEFAULT)], DEFAULT), /저장소 밖/);
    assert.throws(() => suitePath(['--file', join(REPO_ROOT, 'package.json')], DEFAULT), /저장소 밖/);
    assert.throws(() => suitePath(['--file'], DEFAULT), /파일 경로/);
    assert.throws(() => suitePath(['--file', '--no-context'], DEFAULT), /파일 경로/);
  });

  it('실패 줄에는 HTTP 상태나 오류 이름만 — 메시지 본문(모델 답·원문)은 찍지 않는다', () => {
    assert.equal(failText(new Error('HTTP 429')), 'HTTP 429');
    assert.equal(failText(new SyntaxError('Unexpected token, "손님 고객K 010-0000-0000" is not valid JSON')), 'SyntaxError');
    assert.equal(failText(new TypeError('fetch failed')), 'TypeError');
    assert.equal(failText('문자열'), 'Error');
  });
  it('실제(가명) 파일은 ZDR 확인 표시 없이 바로 돈다(D-185, D-175·D-183 잠금 없앰)', () => {
    assert.equal('realDataBlocked' in suiteFile, false);
    for (const name of ['run-texts.ts', 'run-calls.ts']) {
      const source = readFileSync(new URL(`../eval/${name}`, import.meta.url), 'utf8');
      assert.doesNotMatch(source, /BV_EVAL_REAL_DATA|zdr-confirmed/, name);
    }
  });
});
