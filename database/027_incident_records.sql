-- 장애·서비스 중단 기록(2026-12-04). 공공 정보시스템 SLA 가이드(행정안전부 2026.6.30.)의 월간 운영보고서 표준안과
-- 종합서비스수준 지표(장애등급별 가용률, 서비스 중단 장애 건수, 평균 장애시간, 최대 허용시간 초과 건수,
-- 인적·반복장애 건수)를 월간 리포트에서 계산하려면 요청마다 장애등급과 발생·복구 시각이 있어야 한다.
-- 업체 담당자가 장애(INCIDENT) 요청에 기록하고, 작업 요청(REQUEST)에는 계획된 서비스 중단 작업 시간만 기록한다.
-- 고객 화면에는 보이지 않는 업체 내부 기록이다. 기존 요청은 모두 '기록 없음'(NULL·false)으로 시작한다.
BEGIN;

ALTER TABLE app.service_requests
  ADD COLUMN incident_grade smallint CHECK (incident_grade BETWEEN 1 AND 4),
  ADD COLUMN outage boolean NOT NULL DEFAULT false,
  ADD COLUMN impact_started_at timestamptz,
  ADD COLUMN impact_ended_at timestamptz,
  ADD COLUMN human_error boolean NOT NULL DEFAULT false,
  ADD COLUMN repeat_failure boolean NOT NULL DEFAULT false,
  ADD COLUMN incident_cause text CHECK (length(incident_cause) BETWEEN 1 AND 1000),
  ADD COLUMN incident_action text CHECK (length(incident_action) BETWEEN 1 AND 1000),
  -- 종료 시각은 시작 시각이 있을 때만, 그리고 시작보다 뒤여야 한다.
  ADD CONSTRAINT service_requests_impact_range_check
    CHECK (impact_ended_at IS NULL OR (impact_started_at IS NOT NULL AND impact_ended_at > impact_started_at)),
  -- 장애등급·인적·반복장애·원인·조치는 장애 요청에만, 서비스 중단 기록은 장애·작업 요청에만 둔다(문의는 기록 없음).
  ADD CONSTRAINT service_requests_incident_only_check
    CHECK (category = 'INCIDENT' OR (incident_grade IS NULL AND NOT human_error AND NOT repeat_failure
      AND incident_cause IS NULL AND incident_action IS NULL)),
  ADD CONSTRAINT service_requests_record_category_check
    CHECK (category <> 'QUESTION' OR (NOT outage AND impact_started_at IS NULL));

COMMENT ON COLUMN app.service_requests.incident_grade IS '장애등급 1~4(SLA 가이드 장애등급 산정 기준, 보정 후 등급). 장애(INCIDENT) 요청만. NULL=아직 기록 안 함(월간 리포트에서 기록 미완료로 셈).';
COMMENT ON COLUMN app.service_requests.outage IS 'true=서비스 중단이 있었음. 장애 요청은 서비스 중단 장애(가용률·장애 건수 지표 대상), 작업 요청은 계획된 서비스 중단 작업(가용률 분모에서 빼는 시간). 기본 false.';
COMMENT ON COLUMN app.service_requests.impact_started_at IS '장애 요청: 최초 장애 발생 시각. 작업 요청: 서비스 중단 작업 시작 시각. NULL=기록 안 함.';
COMMENT ON COLUMN app.service_requests.impact_ended_at IS '장애 요청: 장애 복구 시각(장애조치시간 = 복구 − 발생, 분). 작업 요청: 서비스 중단 작업 종료 시각. 월간 리포트는 이 시각이 속한 달(한국 시간)에 집계한다. NULL=아직 복구 전이거나 기록 안 함.';
COMMENT ON COLUMN app.service_requests.human_error IS 'true=인적장애(사업자의 조작 미숙·절차 미준수·점검 미흡·실수 등으로 발생). 장애 요청만. 기본 false.';
COMMENT ON COLUMN app.service_requests.repeat_failure IS 'true=반복장애(직전 장애 복구 후 30일 이내 동일 원인으로 재발, 담당자 판단). 장애 요청만. 기본 false.';
COMMENT ON COLUMN app.service_requests.incident_cause IS '장애 원인(1~1000자, 월간 운영보고서 장애 조치 내역용). 장애 요청만. NULL=기록 안 함.';
COMMENT ON COLUMN app.service_requests.incident_action IS '장애 조치 내용(1~1000자, 월간 운영보고서 장애 조치 내역용). 장애 요청만. NULL=기록 안 함.';

-- 기록 변경 이력(업체 내부). 바뀐 항목 요약을 body에 남긴다.
ALTER TABLE app.request_events DROP CONSTRAINT request_events_kind_check;
ALTER TABLE app.request_events ADD CONSTRAINT request_events_kind_check
  CHECK (kind IN ('CREATED', 'COMMENT', 'STATUS', 'ASSIGN', 'PRIORITY', 'ATTACH', 'RECORD'));
COMMENT ON COLUMN app.request_events.kind IS '이력 종류: CREATED 등록, COMMENT 답변·메모, STATUS 상태, ASSIGN 담당자, PRIORITY 우선순위, ATTACH 첨부, RECORD 장애·서비스 중단 기록(업체 내부).';

-- 월간 리포트가 복구(종료) 시각으로 달을 고르므로 색인을 둔다(기록이 있는 행만).
CREATE INDEX service_requests_impact_ended_idx ON app.service_requests (impact_ended_at) WHERE impact_ended_at IS NOT NULL;

INSERT INTO public.schema_migrations (version) VALUES ('027_incident_records');
COMMIT;
