/**
 * 업체(워크스페이스)별 이용 현황 건수 집계. 판매 계획 S1 관문(가입 업체 10, 실사용 5, 엑셀 연속 3달 3곳)을 재기 위한 내부 통계다.
 * 화면·API에서는 쓰지 않고 로컬 도구(backend/ops-stats.cjs)만 호출한다. 사람별 값이나 내부 ID는 돌려주지 않고 건수·날짜만 돌려준다.
 * 같은 SQL이 두 가지 계정에서 동작한다.
 *  - DB 관리 계정(행 수준 보안 미적용): 운영 워크스페이스를 뺀 모든 업체를 센다(ops-stats.cjs).
 *  - 앱 계정 + 워크스페이스 지정: 행 수준 보안 때문에 그 업체 한 곳만 보인다(테스트에서 계산 검증용).
 * 관련 모듈: reports.ts(엑셀 내보내기 감사 기록 REPORT_EXPORT), 026_audit_retention.sql(감사 기록 1년 보관).
 */
import { PoolClient } from 'pg';

/** '최근 활동' 판단 기간(일). 마케팅 검토(2026-11-30): 고객사 3~10곳 규모는 요청이 몰렸다 끊기므로 실사용은 30일로 본다. */
export const ACTIVE_DAYS = [7, 14, 30] as const;
/** 실사용 기준: 최근 30일 요청 5건 이상 또는 최근 30일 고객 확인 완료 1건 이상(고객사 1곳 이상 등록이 전제). 로그인만으로는 세지 않는다. */
export const IN_USE_REQUESTS = 5;

// 날짜·달은 한국 시간으로 자른다(AT TIME ZONE 'Asia/Seoul'). 감사 기록은 1년 뒤 지워지므로 내보낸 달도 최근 1년까지만 보인다.
// 각 부분 집계(WITH 절)는 업체별 한 줄로 만든 뒤 LEFT JOIN으로 붙여, 요청이 없는 업체도 0으로 나오게 한다.
const SQL = `
WITH w AS (
  SELECT id, code, name, plan, created_at FROM app.workspaces WHERE NOT is_platform
), c AS (
  SELECT workspace_id, count(*)::int AS customers FROM app.customers GROUP BY 1
), r AS (
  SELECT workspace_id, count(*)::int AS requests, min(created_at) AS first_request,
    count(*) FILTER (WHERE created_at > now() - interval '30 days')::int AS requests_30d,
    count(*) FILTER (WHERE status = 'CLOSED' AND closed_at > now() - interval '30 days')::int AS closed_30d
  FROM app.service_requests GROUP BY 1
), a AS (
  SELECT workspace_id, max(t) AS last_activity FROM (
    SELECT workspace_id, created_at AS t FROM app.request_events
    UNION ALL
    SELECT workspace_id, last_activity_at FROM app.auth_sessions WHERE workspace_id IS NOT NULL
  ) x GROUP BY 1
), e AS (
  SELECT workspace_id, array_agg(m ORDER BY m) AS export_months FROM (
    SELECT DISTINCT workspace_id, to_char(occurred_at AT TIME ZONE 'Asia/Seoul', 'YYYY-MM') AS m
    FROM audit.audit_events WHERE action = 'REPORT_EXPORT' AND outcome = 'SUCCESS'
  ) x GROUP BY 1
)
SELECT w.code, w.name, w.plan,
  to_char(w.created_at AT TIME ZONE 'Asia/Seoul', 'YYYY-MM-DD') AS signed_up,
  coalesce(c.customers, 0) AS customers, coalesce(r.requests, 0) AS requests,
  floor(extract(epoch FROM r.first_request - w.created_at) / 86400)::int AS days_to_first_request,
  coalesce(r.requests_30d, 0) AS requests_30d, coalesce(r.closed_30d, 0) AS closed_30d,
  to_char(a.last_activity AT TIME ZONE 'Asia/Seoul', 'YYYY-MM-DD') AS last_activity,
  floor(extract(epoch FROM now() - a.last_activity) / 86400)::int AS idle_days,
  coalesce(e.export_months, '{}') AS export_months
FROM w
LEFT JOIN c ON c.workspace_id = w.id
LEFT JOIN r ON r.workspace_id = w.id
LEFT JOIN a ON a.workspace_id = w.id
LEFT JOIN e ON e.workspace_id = w.id
ORDER BY w.created_at`;

export type OpsStatsRow = {
  code: string;
  name: string;
  plan: string;
  signed_up: string;
  customers: number;
  requests: number;
  /** 가입부터 첫 요청까지 걸린 일수. 요청이 없으면 null. 셀프 가입 안내가 통하는지 보는 값. */
  days_to_first_request: number | null;
  requests_30d: number;
  closed_30d: number;
  last_activity: string | null;
  /** 마지막 활동(요청 이력·로그인 세션) 뒤 지난 일수. 활동이 없으면 null. */
  idle_days: number | null;
  /** 엑셀 내보내기에 성공한 달 목록(YYYY-MM, 오름차순). */
  export_months: string[];
  /** 최근 7/14/30일 안에 활동이 있었는지. */
  active: Record<(typeof ACTIVE_DAYS)[number], boolean>;
  in_use: boolean;
  /** 엑셀 내보낸 달이 달력상 3달 연속인 구간이 있는지. */
  export_3_months: boolean;
};

/** 'YYYY-MM' 목록에 달력상 연속 3달이 있는지. 예: 2026-11, 2026-12, 2027-01 → true. */
export function hasThreeConsecutive(months: string[]): boolean {
  // 달을 '연*12+월' 정수로 바꾸면 해를 넘기는 연속도 1씩 증가하는 수로 비교할 수 있다.
  const n = months.map((m) => Number(m.slice(0, 4)) * 12 + Number(m.slice(5, 7)));
  return n.some((v, i) => n[i + 1] === v + 1 && n[i + 2] === v + 2);
}

/**
 * 이 집계의 근거인 개인정보처리방침 개정(1장 '업체 단위 이용 현황 통계' 목적) 시행일(한국 날짜).
 * frontend PolicyLinks.tsx의 PRIVACY_REVISION.date와 같은 날이어야 한다.
 */
export const STATS_PURPOSE_FROM = '2026-12-09';

/**
 * 시행일 전 실행을 막는 관문. 시행일 전에는 방침에 통계 목적이 없으므로 --only로 이름을 댄 시험·샘플 업체만 셀 수 있다.
 * '빼기(--exclude)'가 아니라 '이것만(--only)'을 요구하는 이유: 빼기 방식은 새로 가입한 실제 업체가 모르는 사이 섞여 들어간다.
 * today: 한국 날짜 'YYYY-MM-DD'. 돌려주는 값: 막아야 하면 안내 문장, 괜찮으면 null.
 */
export function opsStatsGate(today: string, only: string[]): string | null {
  if (today >= STATS_PURPOSE_FROM || only.length > 0) return null;
  return `개인정보처리방침 개정 시행일(${STATS_PURPOSE_FROM}) 전에는 시험·샘플 업체만 셀 수 있습니다. --only=sample-test처럼 업체 코드를 지정하세요.`;
}

/**
 * 받은 연결(트랜잭션)에서 업체별 건수를 읽어 판단 값(활동·실사용·연속 3달)을 붙여 돌려준다. 읽기만 하고 아무것도 쓰지 않는다.
 * exclude: 시험·샘플 업체처럼 세지 않을 업체 코드 목록(예: sample-test).
 * only: 비어 있지 않으면 이 코드의 업체만 남긴다(시행일 전 관문용, opsStatsGate 참고).
 */
export async function collectOpsStats(
  c: PoolClient,
  exclude: string[] = [],
  only: string[] = [],
): Promise<OpsStatsRow[]> {
  const rows = (await c.query(SQL)).rows.filter(
    (r) => !exclude.includes(r.code) && (only.length === 0 || only.includes(r.code)),
  );
  return rows.map((r) => ({
    ...r,
    active: Object.fromEntries(
      ACTIVE_DAYS.map((d) => [d, r.idle_days !== null && r.idle_days < d]),
    ) as OpsStatsRow['active'],
    in_use: r.customers > 0 && (r.requests_30d >= IN_USE_REQUESTS || r.closed_30d > 0),
    export_3_months: hasThreeConsecutive(r.export_months),
  }));
}
