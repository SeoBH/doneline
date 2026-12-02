/**
 * 로컬 전용 업체별 이용 현황 집계(판매 계획 S1 관문 확인용). 사용: npm run build --prefix backend 후
 *   node backend/ops-stats.cjs [--exclude=sample-test,다른코드] [--only=sample-test]
 * 개인정보처리방침 개정 시행일(2026-12-09) 전에는 --only로 시험·샘플 업체를 지정해야만 실행된다(src/ops-stats.ts opsStatsGate).
 * 모든 업체를 세야 하므로 mail-preview.cjs와 같이 행 수준 보안을 적용받지 않는 DB 관리 계정(.env.db-admin)으로 접속한다.
 * 읽기 전용 트랜잭션(db.snapshot)이라 DB를 바꾸지 않으며, 건수·날짜만 출력하고 사람별 값·내부 ID는 출력하지 않는다.
 * 계산 규칙은 src/ops-stats.ts에 있다. 결과를 외부(소개 페이지 등)에 '몇 개 업체 사용 중'처럼 쓰는 것은 CEO 확인 뒤에만.
 */
require('dotenv').config({
  path: require('node:path').resolve(__dirname, '../.env.db-admin'),
  quiet: true,
});
const { Db } = require('./dist/db');
const { collectOpsStats, opsStatsGate, IN_USE_REQUESTS } = require('./dist/ops-stats');

(async () => {
  // --이름=a,b 형태의 인자를 코드 목록으로 바꾼다. 없으면 빈 목록.
  const list = (name) => {
    const arg = process.argv.find((a) => a.startsWith(name + '='));
    return arg
      ? arg
          .slice(name.length + 1)
          .split(',')
          .filter(Boolean)
      : [];
  };
  const exclude = list('--exclude');
  const only = list('--only');
  // 한국 날짜: UTC에 9시간을 더해 날짜만 자른다(PC 시간대와 관계없음). 시행일 전이고 --only가 없으면 DB에 접속하지 않고 멈춘다.
  const blocked = opsStatsGate(
    new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 10),
    only,
  );
  if (blocked) {
    console.error(blocked);
    process.exitCode = 1;
    return;
  }
  const db = new Db();
  try {
    const rows = await db.snapshot((c) => collectOpsStats(c, exclude, only));
    console.table(
      rows.map((r) => ({
        업체: r.code,
        가입일: r.signed_up,
        고객사: r.customers,
        요청: r.requests,
        '첫 요청까지(일)': r.days_to_first_request ?? '-',
        '30일 요청': r.requests_30d,
        '30일 완료': r.closed_30d,
        '마지막 활동': r.last_activity ?? '-',
        '7/14/30일 활동': [7, 14, 30].map((d) => (r.active[d] ? 'O' : '-')).join('/'),
        실사용: r.in_use ? 'O' : '-',
        '엑셀 내보낸 달': r.export_months.join(' ') || '-',
        '연속 3달': r.export_3_months ? 'O' : '-',
      })),
    );
    // S1 관문 목표(2026-11-27 판매 계획): 업체 10 · 실사용 5 · 엑셀 연속 3달 3.
    const count = (f) => rows.filter(f).length;
    console.log(
      `가입 업체 ${rows.length}/10 · 실사용 ${count((r) => r.in_use)}/5 · 엑셀 연속 3달 ${count((r) => r.export_3_months)}/3` +
        ` · 가입 후 요청 없음 ${count((r) => r.requests === 0)}` +
        (exclude.length ? ` (제외: ${exclude.join(', ')})` : '') +
        (only.length ? ` (지정: ${only.join(', ')})` : ''),
    );
    console.log(
      `실사용 = 고객사 1곳 이상 + 최근 30일 요청 ${IN_USE_REQUESTS}건 이상 또는 고객 확인 완료 1건 이상. 감사 기록은 1년 보관이라 내보낸 달도 최근 1년만.`,
    );
  } finally {
    await db.onModuleDestroy();
  }
})().catch((e) => {
  // 접속 정보는 출력하지 않는다.
  console.error('집계 실패:', e.message);
  process.exitCode = 1;
});
