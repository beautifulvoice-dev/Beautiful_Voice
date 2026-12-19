-- 통화 받아쓰기 신뢰도(#327 리뷰, ADR-0002 2026-11-26 개정). 음성 인식 신뢰도가 기준 미만이거나 없으면 Tier 1도 확인 카드로 보낸다.
-- 받아쓰기 작업자가 전사본과 함께 채운다(0~1). 공급자가 신뢰도를 주지 않으면 NULL로 남고, 그 통화는 바로 반영하지 않는다.
-- 개인정보가 아니라 말소(erase_inbound_contact)는 이 칸을 지우지 않는다.
ALTER TABLE crm.inbound_contact ADD COLUMN transcript_confidence real
  CHECK (transcript_confidence IS NULL OR (transcript_confidence >= 0 AND transcript_confidence <= 1));
GRANT UPDATE (transcript_confidence) ON crm.inbound_contact TO bv_app;
