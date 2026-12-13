-- 고객 검색의 초성(정본 M6-R11, ST-M6-20): 이름을 한글 초성 줄로 바꾸는 함수 하나만 더한다.
-- 칸·인덱스는 두지 않는다 — 지금 검색처럼 매장 고객을 훑는다(1인 매장 수백~수천 명). 커지면 생성 칸 + 인덱스로 옮긴다.
-- 완성형 음절(가~힣)은 초성 자모(ㄱ~ㅎ, 호환 자모)로, 띄어쓰기는 지우고, 나머지 글자는 소문자 그대로 둔다.
-- 예: '감 경민' → 'ㄱㄱㅁ', 'Lee 2' → 'lee2'. ascii()가 코드 포인트를 돌려주는 UTF8 DB 전제(운영 RDS·CI·docker 모두 UTF8).
-- 데이터를 읽지 않는 순수 함수라 PUBLIC 실행을 그대로 둔다(054 is_sms_template_map과 같다).
CREATE FUNCTION crm.hangul_initials(input text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT coalesce(string_agg(
    CASE WHEN ascii(c.ch) BETWEEN 44032 AND 55203
      THEN substr('ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ', (ascii(c.ch) - 44032) / 588 + 1, 1)
      ELSE c.ch END, '' ORDER BY c.i), '')
  FROM unnest(regexp_split_to_array(regexp_replace(lower(input), '\s', '', 'g'), '')) WITH ORDINALITY AS c(ch, i)
$$;
