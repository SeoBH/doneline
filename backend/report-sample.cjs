/**
 * 월간 리포트 엑셀 '견본' 생성(소개 페이지에서 내려받게 할 가상 데이터 파일). 사용: npm run report:sample
 * DB에 접속하지 않는다. 아래에서 만든 가상 요청 목록으로 실제 내려받기와 같은 함수(src/reports.ts의
 * summarize·buildWorkbook)를 불러, 실제 파일과 같은 모양에 제목만 '[견본·가상 데이터]'가 붙은 파일을 만든다.
 * 결과: landing/sample/Doneline_monthly_report_sample.xlsx (파일 이름은 주소에서 깨지지 않게 영문).
 * 고객사 이름과 건수는 소개 페이지 월간 리포트 예시 그림(landing/index.html)과 같게 맞춘다. 숫자를 바꾸면 그림도 함께 고친다.
 * 사람 이름·업체 이름은 모두 지어낸 것이다.
 */
const fs = require('node:fs');
const path = require('node:path');
const { summarize, buildWorkbook } = require('./dist/reports');

const MONTH = '2026-11';
const H = 3600 * 1000;
// 첫 응답은 응답 기한과 처리 시간 중 짧은 쪽의 절반 시점(처리보다 늦게 응답하는 행이 없게), 시각은 분 단위로 맞춘다.
// SLA 기본값(src/sla.ts)과 같은 응답·처리 기한(시간).
const SLA = { URGENT: [1, 4], HIGH: [4, 24], NORMAL: [8, 72], LOW: [24, 168] };
const TITLES = [
  ['INCIDENT', '회의실 프로젝터 화면이 안 나옵니다'],
  ['INCIDENT', '사내 메일 첨부 파일이 열리지 않습니다'],
  ['REQUEST', '신규 입사자 계정 발급 요청'],
  ['REQUEST', '공유 폴더 권한 추가 요청'],
  ['QUESTION', 'VPN 접속 방법 문의'],
  ['INCIDENT', '프린터 용지 걸림 오류'],
  ['REQUEST', '그룹웨어 결재선 변경 요청'],
  ['QUESTION', '백업 보관 기간 문의'],
];
const PEOPLE = ['김하늘', '이도윤', '최서진', '정민호', '한유리', '오세훈'];
const ENGINEERS = ['박주임', '윤대리', '서과장'];

/**
 * 고객사 하나의 가상 요청을 만든다.
 * - plan.durations: 처리 완료 건의 처리 시간(시간). 합계로 평균 처리 시간이 정해진다.
 * - plan.late: 그중 처리 기한을 넘긴 건 수(긴급 4시간 기한을 넘긴 건으로 만든다).
 * - plan.auto / plan.waiting: 자동 완료·확인 대기 건 수, plan.open: 아직 처리 중인 건 수.
 */
function makeRequests(customer, corp, depts, plan, startNo) {
  const out = [];
  const total = plan.durations.length + plan.open;
  for (let i = 0; i < total; i++) {
    const [category, title] = TITLES[(i * 3 + startNo) % TITLES.length];
    const resolvedIdx = i < plan.durations.length ? i : -1;
    const late = resolvedIdx >= 0 && resolvedIdx < plan.late;
    const duration = resolvedIdx >= 0 ? plan.durations[resolvedIdx] : null;
    // 긴급(처리 기한 4시간)은 기한 초과로 정한 건과 4시간 안에 끝난 건에만 붙여, 정해 둔 준수율이 그대로 나오게 한다.
    const base = ['NORMAL', 'HIGH', 'NORMAL', 'LOW', 'URGENT'][i % 5];
    const priority = late ? 'URGENT' : base === 'URGENT' && !(duration <= 3.5) ? 'HIGH' : base;
    // 등록 시각: 11월 2일부터 하루 1~2건씩, 오전 9시~오후 4시(한국 시간). Date에는 UTC로 넣는다(한국 시간-9).
    const day = 2 + Math.floor((i * 25) / total);
    const created = new Date(Date.UTC(2026, 10, day, 9 + ((i * 5) % 8) - 9, (i * 17) % 60));
    const [respH, resolveH] = SLA[priority];
    const resolved =
      duration !== null ? new Date(created.getTime() + Math.round(duration * 60) * 60000) : null;
    // 상태: 앞쪽 처리 건은 자동 완료(7일 경과), 마지막 몇 건은 확인 대기, 나머지는 고객 확인 완료.
    const auto = resolvedIdx >= plan.late && resolvedIdx < plan.late + plan.auto;
    const waiting = resolvedIdx >= plan.durations.length - plan.waiting;
    const status = resolved ? (waiting ? 'RESOLVED' : 'CLOSED') : i % 2 ? 'IN_PROGRESS' : 'OPEN';
    const closed =
      status === 'CLOSED' ? new Date(resolved.getTime() + (auto ? 7 * 24 : 2 + (i % 5)) * H) : null;
    out.push({
      request_no: startNo + i,
      customer_name: customer,
      corporation_name: corp,
      department_name: depts[i % depts.length],
      title,
      category,
      priority,
      status,
      requester_name: PEOPLE[i % PEOPLE.length],
      assignee_name: status === 'OPEN' ? null : ENGINEERS[i % ENGINEERS.length],
      created_at: created,
      first_response_at:
        status === 'OPEN'
          ? null
          : new Date(
              created.getTime() + Math.round(Math.min(respH, duration ?? respH) * 30) * 60000,
            ),
      response_due_at: new Date(created.getTime() + respH * H),
      resolved_at: resolved,
      due_at: new Date(created.getTime() + resolveH * H),
      closed_at: closed,
      auto_closed: auto && status === 'CLOSED',
    });
  }
  return out;
}

/**
 * 처리 시간 목록: n건의 평균이 avg가 되도록 만든다. 앞의 late건은 긴급 기한(4시간)을 넘긴 7·8시간짜리이고,
 * 나머지는 1~9시간에 고르게 흩뿌린 뒤 같은 비율로 늘리거나 줄여 합계를 맞춘다(한 건에 몰면 그 건이 기한을 넘을 수 있음).
 */
function durations(n, avg, late) {
  const list = Array.from({ length: n }, (_, i) => (i < late ? 7 + i : 1 + ((i * 7) % 10) * 0.9));
  const lateSum = list.slice(0, late).reduce((t, v) => t + v, 0);
  const restSum = list.slice(late).reduce((t, v) => t + v, 0);
  const k = (avg * n - lateSum) / restSum;
  return list.map((v, i) => (i < late ? v : v * k));
}

/** SUMMARY_SQL과 같은 규칙으로 고객사별 건수를 센다(이 견본은 모두 11월 등록·11월 처리). */
function count(customer, rows) {
  const done = rows.filter((r) => r.resolved_at);
  const hours = done.reduce((t, r) => t + (r.resolved_at - r.created_at) / H, 0);
  return {
    customer_name: customer,
    created: rows.length,
    resolved: done.length,
    closed: done.filter((r) => r.status === 'CLOSED' && !r.auto_closed).length,
    auto_closed: done.filter((r) => r.auto_closed).length,
    resolve_met: done.filter((r) => r.resolved_at <= r.due_at).length,
    response_total: rows.filter((r) => r.first_response_at).length,
    response_met: rows.filter(
      (r) => r.first_response_at && r.first_response_at <= r.response_due_at,
    ).length,
    avg_resolve_hours: done.length ? Math.round((hours / done.length) * 100) / 100 : null,
    avg_resolve_minutes: done.length ? Math.round((hours * 60) / done.length) : null,
    open_now: rows.filter((r) => ['OPEN', 'IN_PROGRESS', 'RESOLVED'].includes(r.status)).length,
  };
}

(async () => {
  // 서울메디랩: 등록 42 · 처리 40(2건 기한 초과 → 95%) · 평균 6.2시간 / 한빛물산: 등록 27 · 처리 27(100%) · 평균 3.8시간
  const seoul = makeRequests(
    '서울메디랩',
    '서울메디랩(주)',
    ['진단검사팀', '경영지원팀'],
    { durations: durations(40, 6.2, 2), late: 2, auto: 3, waiting: 2, open: 2 },
    101,
  );
  const hanbit = makeRequests(
    '한빛물산',
    '한빛물산(주)',
    ['총무팀', '영업팀'],
    { durations: durations(27, 3.8, 0), late: 0, auto: 2, waiting: 0, open: 0 },
    201,
  );
  const summary = summarize([count('서울메디랩', seoul), count('한빛물산', hanbit)]);
  const file = await buildWorkbook({
    workspace: '예시 유지보수 업체',
    month: MONTH,
    summary,
    details: [...seoul, ...hanbit],
    sample: true,
  });
  const out = path.resolve(__dirname, '../landing/sample/Doneline_monthly_report_sample.xlsx');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, file);
  // 소개 페이지 예시 그림과 대조할 수 있게 요약 숫자를 출력한다.
  for (const r of [...summary.rows, { customer_name: '합계', ...summary.total }])
    console.log(
      `${r.customer_name}: 등록 ${r.created} · 처리 ${r.resolved} · 처리 SLA ${r.resolveRate}% · 평균 ${r.avg_resolve_hours}시간 · 진행 중 ${r.open_now}`,
    );
  console.log(`저장: ${out} (${file.length} bytes)`);
})().catch((e) => {
  console.error('견본 생성 실패:', e.message);
  process.exitCode = 1;
});
