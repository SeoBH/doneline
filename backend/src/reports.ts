/**
 * 월간 리포트. 고객사별 요청 처리 실적(등록·처리·SLA 준수율·평균 처리 시간)을 계산하고 엑셀로 내보낸다.
 * 유지보수 업체가 계약 갱신·정산 때 고객사에 제출하는 근거 자료를 만드는 것이 목적이다.
 * 공공 SLA 지표: 행정안전부 「서비스수준협약 가이드(2026.6.30.)」 종합서비스수준 정의서(붙임2)의 산식으로
 * 장애등급별 가용률·서비스 중단 장애 건수·평균 장애시간·최대 허용시간 초과·인적·반복장애·요청 적기 처리율을 계산하고,
 * 월간 운영보고서 표준안(붙임6)의 '장애 조치 내역' 표를 만든다. 입력은 담당자의 장애·중단 기록(027 마이그레이션)이다.
 * 월 경계는 한국 시간(Asia/Seoul) 기준이다. 워크스페이스 분리는 RLS가 맡고 SYSTEM 계정만 사용한다.
 * 관련: requests.ts(요청 데이터), sla.ts(기한), 015 마이그레이션(SR_REPORT 화면).
 */
import {
  BadRequestException,
  Controller,
  ForbiddenException,
  Get,
  Injectable,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { Response } from 'express';
import ExcelJS from 'exceljs';
import { PoolClient } from 'pg';
import { Db } from './db';
import { Audit } from './audit';
import { AppRequest, Permission } from './security';

const MONTH = /^20\d{2}-(0[1-9]|1[0-2])$/;
const STATUS: Record<string, string> = {
  OPEN: '접수',
  IN_PROGRESS: '처리 중',
  RESOLVED: '확인 대기',
  CLOSED: '완료',
  CANCELLED: '취소',
};
const PRIORITY: Record<string, string> = {
  LOW: '낮음',
  NORMAL: '보통',
  HIGH: '높음',
  URGENT: '긴급',
};
const CATEGORY: Record<string, string> = {
  INCIDENT: '장애',
  REQUEST: '작업 요청',
  QUESTION: '문의',
};

// 월 범위: $1='YYYY-MM'을 한국 시간 그 달 1일 0시~다음 달 1일 0시로 바꿔 timestamptz와 비교한다.
const RANGE = `WITH m AS (SELECT (($1||'-01')::timestamp AT TIME ZONE 'Asia/Seoul') AS s,
  ((($1||'-01')::timestamp + interval '1 month') AT TIME ZONE 'Asia/Seoul') AS e)`;

/**
 * 고객사별 지표.
 * - created: 그 달 등록 / resolved: 그 달 처리 완료(담당자 완료 기준) / closed: 그중 고객이 직접 확인해 끝난 건
 * - auto_closed: 그중 고객 확인 없이 확인 기간이 지나 자동 완료된 건(closed와 겹치지 않음)
 * - resolve_met: 처리 완료 건 중 처리 기한 안에 끝낸 건
 * - response_total/response_met: 그 달 등록 건 중 응답 여부를 판단할 수 있는 건(응답했거나 응답 기한이 지난 건)과 기한 내 응답 건
 * - avg_resolve_hours: 그 달 처리 완료 건의 등록→처리 평균 시간(소수 둘째 자리)
 * - avg_resolve_minutes: 같은 평균을 분 단위 정수로. 1시간 미만이 '0시간'으로 보이지 않게 엑셀에 함께 쓴다(QA DLV2-011)
 * - open_now: 조회 시점에 아직 진행 중인(접수·처리 중·확인 대기) 건
 */
const SUMMARY_SQL = `${RANGE}
SELECT c.id AS customer_id,c.name AS customer_name,
  count(*) FILTER (WHERE r.created_at>=m.s AND r.created_at<m.e)::int AS created,
  count(*) FILTER (WHERE r.resolved_at>=m.s AND r.resolved_at<m.e)::int AS resolved,
  count(*) FILTER (WHERE r.resolved_at>=m.s AND r.resolved_at<m.e AND r.status='CLOSED' AND NOT r.auto_closed)::int AS closed,
  count(*) FILTER (WHERE r.resolved_at>=m.s AND r.resolved_at<m.e AND r.status='CLOSED' AND r.auto_closed)::int AS auto_closed,
  count(*) FILTER (WHERE r.resolved_at>=m.s AND r.resolved_at<m.e AND r.resolved_at<=r.due_at)::int AS resolve_met,
  count(*) FILTER (WHERE r.created_at>=m.s AND r.created_at<m.e AND (r.first_response_at IS NOT NULL OR r.response_due_at<now()))::int AS response_total,
  count(*) FILTER (WHERE r.created_at>=m.s AND r.created_at<m.e AND r.first_response_at<=r.response_due_at)::int AS response_met,
  round((avg(extract(epoch FROM r.resolved_at-r.created_at)/3600) FILTER (WHERE r.resolved_at>=m.s AND r.resolved_at<m.e))::numeric,2)::float AS avg_resolve_hours,
  round((avg(extract(epoch FROM r.resolved_at-r.created_at)/60) FILTER (WHERE r.resolved_at>=m.s AND r.resolved_at<m.e))::numeric)::int AS avg_resolve_minutes,
  count(*) FILTER (WHERE r.status IN ('OPEN','IN_PROGRESS','RESOLVED'))::int AS open_now
FROM app.customers c CROSS JOIN m LEFT JOIN app.service_requests r ON r.customer_id=c.id
WHERE ($2='' OR c.id=$2::bigint)
GROUP BY c.id,c.name,c.code ORDER BY c.code`;

// 엑셀 상세: 그 달 등록되었거나 처리 완료된 요청.
const DETAIL_SQL = `${RANGE}
SELECT r.request_no,c.name AS customer_name,co.name AS corporation_name,d.name AS department_name,r.title,r.category,r.priority,r.status,
  rq.display_name AS requester_name,a.display_name AS assignee_name,r.created_at,r.first_response_at,r.response_due_at,r.resolved_at,r.due_at,r.closed_at,r.auto_closed
FROM app.service_requests r CROSS JOIN m JOIN app.customers c ON c.id=r.customer_id
JOIN app.corporations co ON co.id=r.corporation_id JOIN app.departments d ON d.id=r.department_id
JOIN app.users rq ON rq.id=r.requester_id LEFT JOIN app.users a ON a.id=r.assignee_id
WHERE (r.created_at>=m.s AND r.created_at<m.e OR r.resolved_at>=m.s AND r.resolved_at<m.e) AND ($2='' OR r.customer_id=$2::bigint)
ORDER BY c.code,r.request_no`;

/**
 * 공공 SLA 지표(고객사별). 가이드 정의서의 규칙:
 * - 장애는 복구 시각(impact_ended_at)이 속한 달에 집계한다("장애복구 완료시간이 해당되는 월의 SLA 평가에 반영").
 * - 서비스 중단이 없는 장애는 가용률·장애 건수·평균 장애시간·인적·반복장애에서 뺀다. 최대 허용시간 초과 건수는 모든 장애가 대상이다.
 * - 장애조치시간(분) = 복구 − 발생을 분으로 반올림. 등급별 최대 허용시간: 1등급 120, 2등급 180, 3등급 300, 4등급 480분.
 * - 인적·반복장애는 서비스 중단 장애 중 담당자가 표시한 건.
 * - 서비스 중단 작업시간: 서비스 중단이 있는 작업 요청의 중단 시간 합(종료 시각이 속한 달). 가용률 분모에서 뺀다.
 * - incomplete: 그 달에 처리 완료(resolved_at)됐거나 복구 시각이 그 달인 장애 중 등급·발생·복구 시각이 빠져 지표에 넣지 못한 건
 *   (기록 보완 안내용). 아래 RECORDS_SQL이 '기록 미완료'로 보여 주는 장애와 같은 조건이다.
 * - 요청 적기 처리율: 처리 기한(due_at)이 그 달인 작업 요청·문의 중 처리 완료했거나 기한이 지난 건 대비 기한 안에 처리한 건
 *   ("서비스 요청 처리기한이 해당되는 월의 SLA 평가"). 장애는 장애 지표로 따로 보므로 뺀다. 취소된 요청은 모두 뺀다.
 */
const SLA_SQL = `${RANGE},
r AS (SELECT q.*,round(extract(epoch FROM q.impact_ended_at-q.impact_started_at)/60)::int AS mins,
  (q.category='INCIDENT' AND q.incident_grade IS NOT NULL AND q.impact_started_at IS NOT NULL AND q.impact_ended_at IS NOT NULL) AS done
  FROM app.service_requests q WHERE q.status<>'CANCELLED')
SELECT c.id AS customer_id,c.name AS customer_name,
  count(*) FILTER (WHERE r.done AND r.outage AND r.impact_ended_at>=m.s AND r.impact_ended_at<m.e)::int AS outage_count,
  coalesce(sum(r.mins) FILTER (WHERE r.done AND r.outage AND r.impact_ended_at>=m.s AND r.impact_ended_at<m.e),0)::int AS outage_minutes,
  count(*) FILTER (WHERE r.done AND r.impact_ended_at>=m.s AND r.impact_ended_at<m.e
    AND r.mins>CASE r.incident_grade WHEN 1 THEN 120 WHEN 2 THEN 180 WHEN 3 THEN 300 ELSE 480 END)::int AS over_limit,
  count(*) FILTER (WHERE r.done AND r.outage AND r.human_error AND r.impact_ended_at>=m.s AND r.impact_ended_at<m.e)::int AS human_error,
  count(*) FILTER (WHERE r.done AND r.outage AND r.repeat_failure AND r.impact_ended_at>=m.s AND r.impact_ended_at<m.e)::int AS repeat_failure,
  coalesce(sum(r.mins) FILTER (WHERE r.done AND r.outage AND r.incident_grade=1 AND r.impact_ended_at>=m.s AND r.impact_ended_at<m.e),0)::int AS g1,
  coalesce(sum(r.mins) FILTER (WHERE r.done AND r.outage AND r.incident_grade=2 AND r.impact_ended_at>=m.s AND r.impact_ended_at<m.e),0)::int AS g2,
  coalesce(sum(r.mins) FILTER (WHERE r.done AND r.outage AND r.incident_grade=3 AND r.impact_ended_at>=m.s AND r.impact_ended_at<m.e),0)::int AS g3,
  coalesce(sum(r.mins) FILTER (WHERE r.done AND r.outage AND r.incident_grade=4 AND r.impact_ended_at>=m.s AND r.impact_ended_at<m.e),0)::int AS g4,
  coalesce(sum(r.mins) FILTER (WHERE r.category='REQUEST' AND r.outage AND r.impact_ended_at>=m.s AND r.impact_ended_at<m.e),0)::int AS planned_minutes,
  count(*) FILTER (WHERE r.category='INCIDENT' AND NOT r.done
    AND (r.resolved_at>=m.s AND r.resolved_at<m.e OR r.impact_ended_at>=m.s AND r.impact_ended_at<m.e))::int AS incomplete,
  count(*) FILTER (WHERE r.category<>'INCIDENT' AND r.due_at>=m.s AND r.due_at<m.e AND (r.resolved_at IS NOT NULL OR r.due_at<now()))::int AS ontime_total,
  count(*) FILTER (WHERE r.category<>'INCIDENT' AND r.due_at>=m.s AND r.due_at<m.e AND r.resolved_at<=r.due_at)::int AS ontime_met
FROM app.customers c CROSS JOIN m LEFT JOIN r ON r.customer_id=c.id
WHERE ($2='' OR c.id=$2::bigint)
GROUP BY c.id,c.name,c.code ORDER BY c.code`;

// 장애 조치 내역(월간 운영보고서 표준안 4.1)과 서비스 중단 작업 목록. 위 SLA_SQL과 같은 달 기준이며,
// 기록이 덜 된 장애(그 달 처리 완료, 등급·시각 누락)도 '기록 미완료'로 함께 보여 보완할 수 있게 한다.
const RECORDS_SQL = `${RANGE}
SELECT r.request_no,c.name AS customer_name,r.title,r.category,r.status,r.incident_grade,r.outage,r.impact_started_at,r.impact_ended_at,
  round(extract(epoch FROM r.impact_ended_at-r.impact_started_at)/60)::int AS mins,
  r.human_error,r.repeat_failure,r.incident_cause,r.incident_action,a.display_name AS assignee_name,
  (r.incident_grade IS NOT NULL AND r.impact_started_at IS NOT NULL AND r.impact_ended_at IS NOT NULL) AS done
FROM app.service_requests r CROSS JOIN m JOIN app.customers c ON c.id=r.customer_id LEFT JOIN app.users a ON a.id=r.assignee_id
WHERE r.status<>'CANCELLED' AND ($2='' OR r.customer_id=$2::bigint) AND (
  (r.category='INCIDENT' AND (r.impact_ended_at>=m.s AND r.impact_ended_at<m.e
    OR (r.resolved_at>=m.s AND r.resolved_at<m.e AND (r.incident_grade IS NULL OR r.impact_started_at IS NULL OR r.impact_ended_at IS NULL))))
  OR (r.category='REQUEST' AND r.outage AND r.impact_ended_at>=m.s AND r.impact_ended_at<m.e))
ORDER BY c.code,r.impact_started_at NULLS LAST,r.request_no`;

/** 등급별 장애조치 최대 허용시간(분). 가이드 제14조 표준값. */
export const GRADE_LIMIT: Record<number, number> = { 1: 120, 2: 180, 3: 300, 4: 480 };

const rate = (met: number, total: number) => (total ? Math.round((met / total) * 1000) / 10 : null);
// 엑셀 날짜 칸은 '진짜 날짜'로 쓴다. 글자로 쓰면 엑셀에서 날짜 정렬·필터·피벗이 안 된다(QA DLV2-011).
// 엑셀 날짜에는 시간대가 없으므로 한국 시간(UTC+9)만큼 옮긴 값을 넣어, 받는 사람의 PC 시간대와 무관하게 한국 시각이 보이게 한다.
const kst = (v: Date | null) => (v ? new Date(new Date(v).getTime() + 9 * 3600 * 1000) : null);
const DATE_FORMAT = 'yyyy-mm-dd hh:mm';

/**
 * SUMMARY_SQL 결과(고객사별 건수)에 준수율을 붙이고 합계 행을 만든다. DB 없이 계산만 하므로 견본 생성(report-sample.cjs)에서도 쓴다.
 * any[]: DB 조회 결과 행을 열 이름 그대로 받는다(pg 결과와 같은 모양).
 */
export function summarize(raw: any[]) {
  const rows = raw.map((r) => ({
    ...r,
    resolveRate: rate(r.resolve_met, r.resolved),
    responseRate: rate(r.response_met, r.response_total),
  }));
  // 전체 합계 행. 비율은 고객사별 비율의 평균이 아니라 건수 합으로 다시 계산한다.
  const sum = (k: string) => rows.reduce((t, r) => t + (r[k] || 0), 0);
  const resolved = sum('resolved');
  const total = {
    created: sum('created'),
    resolved,
    closed: sum('closed'),
    auto_closed: sum('auto_closed'),
    open_now: sum('open_now'),
    resolveRate: rate(sum('resolve_met'), resolved),
    responseRate: rate(sum('response_met'), sum('response_total')),
    // 전체 평균은 고객사별 평균을 처리 건수로 가중해 다시 구한다.
    avg_resolve_hours: resolved
      ? Math.round(
          (rows.reduce((t, r) => t + (r.avg_resolve_hours || 0) * r.resolved, 0) / resolved) * 100,
        ) / 100
      : null,
    avg_resolve_minutes: resolved
      ? Math.round(
          rows.reduce((t, r) => t + (r.avg_resolve_minutes || 0) * r.resolved, 0) / resolved,
        )
      : null,
  };
  return { rows, total };
}

/**
 * 엑셀 파일 생성. 요약 시트(고객사별 지표)와 요청 목록 시트로 구성한다.
 * 입력: 업체 이름, 조회 월, summarize() 결과, DETAIL_SQL 결과 행. sample=true면 제목에 '견본(가상 데이터)'와 안내 한 줄을 더한다.
 * DB·감사 기록과 무관한 순수 변환이라 실제 내려받기(Reports.workbook)와 견본 생성이 같은 모양을 공유한다.
 */
export async function buildWorkbook({
  workspace,
  month,
  summary,
  details,
  sla,
  records = [],
  sample = false,
}: {
  workspace: string;
  month: string;
  summary: ReturnType<typeof summarize>;
  details: any[];
  // 공공 SLA 지표·장애 조치 내역. 없으면(견본 등) 해당 시트를 만들지 않는다.
  sla?: ReturnType<typeof summarizeSla>;
  records?: any[];
  sample?: boolean;
}) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Doneline';
  const head = (ws: ExcelJS.Worksheet) => {
    // 머리글 행 강조와 틀 고정(스크롤해도 머리글이 보이게).
    ws.getRow(ws.rowCount).font = { bold: true, color: { argb: 'FFFFFFFF' } };
    ws.getRow(ws.rowCount).eachCell((cell) => {
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF17627E' } };
    });
    ws.views = [{ state: 'frozen', ySplit: ws.rowCount }];
  };
  const s = wb.addWorksheet('요약');
  s.addRow([
    `${workspace} 월간 요청 처리 리포트 (${month})${sample ? ' — 견본(가상 데이터)' : ''}`,
  ]).font = {
    bold: true,
    size: 14,
  };
  s.addRow([
    '기준: 한국 시간, 처리 완료=담당자 완료 처리, SLA 준수율=기한 내 건수/대상 건수, 평균 처리 시간은 같은 값을 시간·분 두 단위로 표시',
  ]);
  if (sample)
    s.addRow([
      '이 파일은 가상 데이터로 만든 견본입니다. 업체·고객사·사람 이름은 모두 지어낸 것입니다.',
    ]);
  s.addRow([]);
  s.addRow([
    '고객사',
    '등록',
    '처리 완료',
    '고객 확인 완료',
    '자동 완료',
    '처리 SLA 준수율(%)',
    '첫 응답 SLA 준수율(%)',
    '평균 처리 시간(시간)',
    '평균 처리 시간(분)',
    '현재 진행 중',
  ]);
  head(s);
  for (const r of summary.rows)
    s.addRow([
      r.customer_name,
      r.created,
      r.resolved,
      r.closed,
      r.auto_closed,
      r.resolveRate,
      r.responseRate,
      r.avg_resolve_hours,
      r.avg_resolve_minutes,
      r.open_now,
    ]);
  const t = summary.total;
  s.addRow([
    '합계',
    t.created,
    t.resolved,
    t.closed,
    t.auto_closed,
    t.resolveRate,
    t.responseRate,
    t.avg_resolve_hours,
    t.avg_resolve_minutes,
    t.open_now,
  ]).font = { bold: true };
  s.columns.forEach((col, i) => (col.width = i === 0 ? 28 : 18));
  const d = wb.addWorksheet('요청 목록');
  d.addRow([
    '번호',
    '고객사',
    '법인',
    '부서',
    '제목',
    '구분',
    '우선순위',
    '상태',
    '요청자',
    '담당자',
    '등록',
    '첫 응답',
    '응답 기한',
    '처리 완료',
    '처리 기한',
    '종료(확인·자동 완료·취소)',
    '처리 SLA(준수/초과)',
  ]);
  head(d);
  for (const r of details)
    d.addRow([
      r.request_no,
      r.customer_name,
      r.corporation_name,
      r.department_name,
      r.title,
      CATEGORY[r.category],
      PRIORITY[r.priority],
      // 자동 완료는 고객이 직접 확인한 완료와 구분해 표시한다.
      r.auto_closed ? '완료(자동)' : STATUS[r.status],
      r.requester_name,
      r.assignee_name || '',
      kst(r.created_at),
      kst(r.first_response_at),
      kst(r.response_due_at),
      kst(r.resolved_at),
      kst(r.due_at),
      kst(r.closed_at),
      r.resolved_at ? (new Date(r.resolved_at) <= new Date(r.due_at) ? '준수' : '초과') : '',
    ]);
  d.columns.forEach((col, i) => (col.width = [8, 18, 14, 14, 36][i] ?? 16));
  // 11~16번째 칸(등록~종료)은 날짜 칸이다. 엑셀이 '2026-11-15 02:11'처럼 보이도록 표시 형식을 준다.
  for (let i = 11; i <= 16; i++) d.getColumn(i).numFmt = DATE_FORMAT;
  if (sla) addSlaSheets(wb, head, month, sla, records);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

/**
 * 공공 SLA 시트 3개를 더한다: 'SLA 지표'(고객사별), '장애 조치 내역'(월간 운영보고서 표준안 4.1), '서비스 중단 작업'.
 * head: 머리글 행 강조 함수(buildWorkbook과 같은 모양을 쓰려고 받는다).
 */
function addSlaSheets(
  wb: ExcelJS.Workbook,
  head: (ws: ExcelJS.Worksheet) => void,
  month: string,
  sla: ReturnType<typeof summarizeSla>,
  records: any[],
) {
  const s = wb.addWorksheet('SLA 지표');
  s.addRow([`공공 정보시스템 SLA 지표 (${month})`]).font = { bold: true, size: 14 };
  s.addRow([
    '산식: 행정안전부 「행정·공공기관 정보시스템 서비스수준협약 가이드(2026.6.30.)」 종합서비스수준 정의서. 장애는 복구 시각이 속한 달에 집계하고, 서비스 중단이 없는 장애는 가용률·장애 건수·평균 장애시간에서 뺍니다.',
  ]);
  s.addRow([
    `가용률은 고객사 1곳을 정보시스템 1개로 보고 계산합니다(월 가동시간 ${sla.monthMinutes.toLocaleString('ko-KR')}분 − 서비스 중단 작업시간). 정보시스템이 여러 개이거나 협약서의 기준이 다르면 협약서 방식으로 다시 계산해 주세요. 최대 허용시간: 1등급 120분, 2등급 180분, 3등급 300분, 4등급 480분.`,
  ]);
  s.addRow([]);
  s.addRow([
    '고객사',
    '서비스 중단 장애 건수',
    '평균 장애시간(분)',
    '최대 허용시간 초과 건수',
    '인적장애 건수',
    '반복장애 건수',
    '1등급 장애조치시간(분)',
    '2등급 장애조치시간(분)',
    '3등급 장애조치시간(분)',
    '4등급 장애조치시간(분)',
    '서비스 중단 작업시간(분)',
    '1등급 가용률(%)',
    '2등급 가용률(%)',
    '3등급 가용률(%)',
    '4등급 가용률(%)',
    '요청 적기 처리율(%)',
    '기록 미완료 장애',
  ]);
  head(s);
  for (const r of sla.rows)
    s.addRow([
      r.customer_name,
      r.outage_count,
      r.avgOutage,
      r.over_limit,
      r.human_error,
      r.repeat_failure,
      r.g1,
      r.g2,
      r.g3,
      r.g4,
      r.planned_minutes,
      ...r.availability,
      r.ontimeRate,
      r.incomplete,
    ]);
  const t = sla.total;
  s.addRow([
    '합계',
    t.outage_count,
    t.avgOutage,
    t.over_limit,
    t.human_error,
    t.repeat_failure,
    t.g1,
    t.g2,
    t.g3,
    t.g4,
    t.planned_minutes,
    null,
    null,
    null,
    null,
    t.ontimeRate,
    t.incomplete,
  ]).font = { bold: true };
  s.addRow([]);
  s.addRow([
    '평균 장애시간 = 서비스 중단 장애조치시간 합 ÷ 서비스 중단 장애 건수(장애가 없으면 빈칸, 가이드는 이 경우 A로 평가). 요청 적기 처리율 = 처리 기한이 이 달인 작업 요청·문의 중 기한 안에 처리한 비율(요청이 없으면 빈칸, 가이드는 A로 평가). 기록 미완료 장애 = 이 달 처리 완료됐거나 복구된 장애 중 장애등급·발생·복구 시각이 빠진 건으로, 위 지표에 들어가지 않았습니다. 진행 중인 달은 남은 날도 가동시간에 넣어 계산하므로 가용률이 높게 나오며, 달이 끝난 뒤 확정됩니다.',
  ]);
  s.columns.forEach((col, i) => (col.width = i === 0 ? 28 : 16));
  // 가용률은 소수 넷째 자리까지 보여 준다(가이드 평가 구간 경계 99.7222% 등과 그대로 비교).
  for (let i = 12; i <= 15; i++) s.getColumn(i).numFmt = '0.0000';

  const yn = (v: boolean) => (v ? '예' : '아니요');
  const inc = wb.addWorksheet('장애 조치 내역');
  inc.addRow([
    '발생일시',
    '복구일시',
    '고객사',
    '번호',
    '제목',
    '장애등급',
    '서비스 중단',
    '장애조치시간(분)',
    '최대 허용시간 초과',
    '장애원인',
    '조치내용',
    '인적장애',
    '반복장애',
    '작업자',
    '기록 상태',
  ]);
  head(inc);
  for (const r of records.filter((x) => x.category === 'INCIDENT'))
    inc.addRow([
      kst(r.impact_started_at),
      kst(r.impact_ended_at),
      r.customer_name,
      r.request_no,
      r.title,
      r.incident_grade ? r.incident_grade + '등급' : '',
      yn(r.outage),
      r.mins ?? '',
      r.done ? yn(r.mins > GRADE_LIMIT[r.incident_grade]) : '',
      r.incident_cause || '',
      r.incident_action || '',
      yn(r.human_error),
      yn(r.repeat_failure),
      r.assignee_name || '',
      r.done ? '완료' : '기록 미완료(장애등급·발생·복구 시각 확인)',
    ]);
  inc.columns.forEach(
    (col, i) => (col.width = [16, 16, 18, 8, 32, 10, 10, 14, 14, 30, 30][i] ?? 12),
  );
  inc.getColumn(1).numFmt = DATE_FORMAT;
  inc.getColumn(2).numFmt = DATE_FORMAT;

  const work = wb.addWorksheet('서비스 중단 작업');
  work.addRow(['중단 시작', '중단 종료', '고객사', '번호', '제목', '중단시간(분)', '작업자']);
  head(work);
  for (const r of records.filter((x) => x.category === 'REQUEST'))
    work.addRow([
      kst(r.impact_started_at),
      kst(r.impact_ended_at),
      r.customer_name,
      r.request_no,
      r.title,
      r.mins,
      r.assignee_name || '',
    ]);
  work.columns.forEach((col, i) => (col.width = [16, 16, 18, 8, 36, 14][i] ?? 12));
  work.getColumn(1).numFmt = DATE_FORMAT;
  work.getColumn(2).numFmt = DATE_FORMAT;
}

/** 'YYYY-MM' 달의 날짜 수(28~31). 가용률의 월 가동시간 = 날짜 수 × 1,440분. */
export function daysInMonth(month: string) {
  const [y, m] = month.split('-').map(Number);
  // Date.UTC(y, m, 0): m월(1~12)의 다음 달 0일 = 그 달 마지막 날.
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/**
 * SLA_SQL 결과(고객사별 분·건수)에 가용률·평균 장애시간·적기 처리율을 붙이고 합계 행을 만든다.
 * 가용률(%) = (월 가동시간 − 서비스 중단 작업시간 − 그 등급 서비스 중단 장애조치시간) ÷ (월 가동시간 − 서비스 중단 작업시간) × 100.
 * 정보시스템 단위 기록이 아직 없으므로 고객사 1곳을 정보시스템 1개로 보고 월 가동시간을 잡는다(엑셀에도 명시).
 * 가용률은 소수 넷째 자리까지 남기고 내림한다. 가이드 평가 구간 경계가 99.7222%처럼 넷째 자리이고(1등급 120분 = 99.7222%),
 * 반올림하면 99.99996%가 100.0000%로 보여 목표를 달성한 것처럼 읽힐 수 있기 때문이다.
 * 합계 행은 고객사별 분·건수를 더한 값이다. 가용률은 정보시스템마다 따로 평가하므로 합계 행에는 계산하지 않는다.
 */
export function summarizeSla(raw: any[], month: string) {
  const monthMinutes = daysInMonth(month) * 1440;
  const avail = (planned: number, mins: number) => {
    const base = monthMinutes - planned;
    return base > 0 ? Math.floor(((base - mins) / base) * 1000000) / 10000 : null;
  };
  const avg = (mins: number, n: number) => (n ? Math.round((mins / n) * 10) / 10 : null);
  const rows = raw.map((r) => ({
    ...r,
    avgOutage: avg(r.outage_minutes, r.outage_count),
    availability: [r.g1, r.g2, r.g3, r.g4].map((m: number) => avail(r.planned_minutes, m)),
    ontimeRate: rate(r.ontime_met, r.ontime_total),
  }));
  const sum = (k: string) => rows.reduce((t, r) => t + (r[k] || 0), 0);
  const total = {
    outage_count: sum('outage_count'),
    outage_minutes: sum('outage_minutes'),
    over_limit: sum('over_limit'),
    human_error: sum('human_error'),
    repeat_failure: sum('repeat_failure'),
    g1: sum('g1'),
    g2: sum('g2'),
    g3: sum('g3'),
    g4: sum('g4'),
    planned_minutes: sum('planned_minutes'),
    incomplete: sum('incomplete'),
    avgOutage: avg(sum('outage_minutes'), sum('outage_count')),
    ontimeRate: rate(sum('ontime_met'), sum('ontime_total')),
  };
  return { monthMinutes, rows, total };
}

@Injectable()
export class Reports {
  constructor(
    private readonly db: Db,
    private readonly audit: Audit,
  ) {}
  private check(req: AppRequest, month: string, customerId: string) {
    if (req.actor!.authority_type !== 'SYSTEM')
      throw new ForbiddenException('업체 계정만 사용할 수 있습니다.');
    if (!MONTH.test(month)) throw new BadRequestException('조회 월(YYYY-MM)을 확인해 주세요.');
    if (customerId && !/^\d{1,18}$/.test(customerId))
      throw new BadRequestException('고객사를 확인해 주세요.');
  }
  private async summary(c: PoolClient, month: string, customerId: string) {
    return summarize((await c.query(SUMMARY_SQL, [month, customerId])).rows);
  }
  async monthly(req: AppRequest, month: string, customerId: string) {
    this.check(req, month, customerId);
    return this.db.tx(async (c) => {
      const customers = (await c.query('SELECT id,name FROM app.customers ORDER BY code')).rows;
      const sla = summarizeSla((await c.query(SLA_SQL, [month, customerId])).rows, month);
      return { month, customers, ...(await this.summary(c, month, customerId)), sla };
    });
  }
  /** 엑셀 내려받기: 데이터 조회와 감사 기록(REPORT_EXPORT)을 한 트랜잭션에서 하고, 파일 모양은 buildWorkbook에 맡긴다. */
  async workbook(req: AppRequest, month: string, customerId: string) {
    this.check(req, month, customerId);
    const { summary, details, workspace, sla, records } = await this.db.tx(async (c) => ({
      summary: await this.summary(c, month, customerId),
      details: (await c.query(DETAIL_SQL, [month, customerId])).rows,
      sla: summarizeSla((await c.query(SLA_SQL, [month, customerId])).rows, month),
      records: (await c.query(RECORDS_SQL, [month, customerId])).rows,
      workspace: (await c.query('SELECT name FROM app.workspaces')).rows[0]?.name || '',
      audit: await this.audit.write(
        {
          requestId: req.requestId,
          userId: req.actor!.id,
          menuId: req.get('x-menu-id'),
          action: 'REPORT_EXPORT',
          outcome: 'SUCCESS',
        },
        c,
      ),
    }));
    return buildWorkbook({ workspace, month, summary, details, sla, records });
  }
}

@Controller('api/reports')
export class ReportsController {
  constructor(private readonly reports: Reports) {}
  @Get('monthly') @Permission('SR_REPORT', 'QUERY') monthly(
    @Req() req: AppRequest,
    @Query('month') month = '',
    @Query('customerId') customerId = '',
  ) {
    return this.reports.monthly(req, String(month), String(customerId));
  }
  // 파일 응답이므로 Express 응답 객체에 직접 쓴다. 검증 오류는 쓰기 전에 발생해 공통 오류 응답으로 처리된다.
  @Get('monthly.xlsx') @Permission('SR_REPORT', 'ETC1') async excel(
    @Req() req: AppRequest,
    @Res() res: Response,
    @Query('month') month = '',
    @Query('customerId') customerId = '',
  ) {
    const file = await this.reports.workbook(req, String(month), String(customerId));
    const name = encodeURIComponent(`Doneline_월간리포트_${month}.xlsx`);
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    // filename*=UTF-8'': 한글 파일명을 브라우저가 올바르게 표시하도록 인코딩한다.
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${name}`);
    res.send(file);
  }
}
