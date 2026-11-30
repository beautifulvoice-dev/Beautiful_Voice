// rev.3.1 §4.1 누적 기록(BEA-227 ③) — 기록 내용 검증. 합성 데이터만 쓴다.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { validateNoteContent } from "../src/notes.ts";

describe("기록 내용", () => {
  it("앞뒤 공백만 정리하고 줄바꿈은 그대로", () => {
    assert.deepEqual(validateNoteContent("  민감성 피부\n재방문 희망 "), { ok: true, value: "민감성 피부\n재방문 희망" });
  });

  it("비었거나 공백뿐이면 CONTENT_REQUIRED", () => {
    for (const raw of ["", "   ", "\n\t"]) {
      assert.deepEqual(validateNoteContent(raw), { ok: false, errors: [{ field: "content", code: "CONTENT_REQUIRED" }] });
    }
  });
});
