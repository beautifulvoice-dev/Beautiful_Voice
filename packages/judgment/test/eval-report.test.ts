import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { buildReport, caseResult, fieldOf, summarizeRecord, wrongFields } from '../eval/report.ts';
import { outDir, writeRecord, type EvalRecord } from '../eval/results.ts';

// 합성 결과만. 손님 글·모델 답은 결과 파일에 없다.
const record = (over: Partial<EvalRecord> = {}): EvalRecord => ({
  suite: 'texts', model: 'model-a', withContext: true, external: false, startedAt: '2026-12-20T01:00:00.000Z',
  cases: [{ id: 't01', tag: '이번 주 요일' }, { id: 't02', tag: '가격 문의' }, { id: 't03', tag: '원장 제안 뒤 손님 수락' }],
  runs: [
    [{ id: 't01', wrong: [], refersToWrong: null, ms: 900 }, { id: 't02', wrong: ['[0].kind'], refersToWrong: null, ms: 1200 },
      { id: 't03', wrong: [], refersToWrong: false, ms: 800 }],
    [{ id: 't01', wrong: [], refersToWrong: null, ms: 1000 }, { id: 't02', wrong: null, refersToWrong: null, ms: 11000 },
      { id: 't03', wrong: ['[0].refersTo'], refersToWrong: true, ms: 700 }],
  ],
  ...over,
});

describe('평가 리포트', () => {
  it('요약: 정확도·refersTo·형식 오류·흔들림·p95를 실행 전체로 센다', () => {
    const s = summarizeRecord(record());
    assert.equal(s.accuracy, 3 / 6);
    assert.equal(s.refersTo, 1 / 2);
    assert.equal(s.formatErrors, 1 / 6);
    assert.equal(s.flips, 2, 't02(종류 틀림 → 형식 오류)·t03(정답 → refersTo 틀림)');
    assert.equal(s.p95Ms, 11000);
    assert.equal(s.label, '글 · model-a · 맥락 있음 · 2번');
    assert.equal(summarizeRecord(record({ label: '합성 글' })).label, '합성 글 · model-a · 맥락 있음 · 2번');
  });

  it('사례별: 맞은 횟수와 틀린 칸, 흔들림', () => {
    assert.deepEqual(caseResult(record(), 't01'), { right: 2, total: 2, fields: [], flipped: false });
    assert.deepEqual(caseResult(record(), 't02'), { right: 0, total: 2, fields: ['kind', 'format'], flipped: true });
    assert.equal(caseResult(record(), 'nope'), null);
  });

  it('틀린 칸 종류별 횟수 — 항목 번호는 떼고, 개수 다름은 한 종류로', () => {
    assert.equal(fieldOf('[1].date'), 'date');
    assert.equal(fieldOf('actions:count(1≠2)'), 'actions:count');
    assert.deepEqual(wrongFields(record()), [['format', 1], ['kind', 1], ['refersTo', 1]]);
  });

  it('HTML: 통과선 표시, 모델 둘을 나란히, 태그는 이스케이프', () => {
    const html = buildReport([record(), record({ model: 'model-b<script>', cases: [{ id: 't09', tag: '<b>합성</b>' }],
      runs: [[{ id: 't09', wrong: [], refersToWrong: null, ms: 500 }]] })], new Date('2026-12-20T02:00:00Z'));
    assert.match(html, /^<!DOCTYPE html>/);
    assert.match(html, /badge fail">50\.0%/, '정확도 50%는 통과선(95%) 미달');
    assert.match(html, /실행 1<\/th><th[^>]*>실행 2/);
    assert.ok(!html.includes('<script>') && html.includes('model-b&lt;script&gt;'));
    assert.ok(!html.includes('<b>합성</b>') && html.includes('&lt;b&gt;합성&lt;/b&gt;'));
    assert.match(html, /흔들림/);
    assert.match(html, /<div id="left"><h4>목차<\/h4>/);
    assert.ok(!html.includes('id="cases-calls"'), '통화 결과가 없으면 통화 절도 없음');
    assert.match(html, /<code>t09<\/code>.*?<td class="cell na">–<\/td><td class="cell pass"/s, '한쪽에만 있는 사례는 다른 쪽 칸이 빈칸');
  });

  it('실제(가명) 결과는 태그 없이 id만, 안내 문구도 바뀐다', () => {
    const html = buildReport([record({ external: true, cases: [{ id: 'r01', tag: null }],
      runs: [[{ id: 'r01', wrong: [], refersToWrong: null, ms: 1 }]] })]);
    assert.match(html, /태그를 빼고 id만/);
    assert.match(html, /<code>r01<\/code><\/th>/);
  });

  it('결과 파일 저장: 폴더를 만들고 묶음·모델·맥락이 이름에 들어간다', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bv-eval-'));
    try {
      const path = writeRecord(join(dir, 'nested'), record({ model: 'vendor/model a' }));
      assert.match(path, /texts-vendor_model_a-ctx-2026-12-20T01-00-00-000Z\.json$/);
      assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).cases[0], { id: 't01', tag: '이번 주 요일' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    assert.equal(outDir(['--out', '/tmp/x']), '/tmp/x');
    assert.throws(() => outDir(['--out']), /폴더 경로/);
  });
});
