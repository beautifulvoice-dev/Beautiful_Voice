-- 네이버 후속 조치 카드 "네이버에서 시각을 맞춰 주세요"(D-186). 새 종류 없이 058의 follow_up을 쓴다.
-- 058의 대기 한 장 색인은 (이유, 작업)마다였다. 시각을 고친 수락에는 네이버 작업이 없어, 두 요청을 고쳐 수락하면
-- 두 번째 카드가 막힌다. 작업이 없으면 시각을 고친 요청 카드(payload.sourceCardId)마다 한 장으로 넓힌다.
DROP INDEX crm.action_cards_one_pending_follow_up;
CREATE UNIQUE INDEX action_cards_one_pending_follow_up ON crm.action_cards
  (shop_id, (payload->>'reason'), (coalesce(payload->>'jobId', payload->>'sourceCardId', '')))
  WHERE kind = 'follow_up' AND status = 'pending';
