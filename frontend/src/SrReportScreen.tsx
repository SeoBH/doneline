/**
 * 월간 리포트 화면(SR_REPORT). 월·고객사를 골라 처리 실적을 보고 엑셀로 내려받는다.
 * 서버: backend/src/reports.ts. 툴바 조회=QUERY, 엑셀 다운로드=ETC1.
 * 지표 정의는 서버 주석과 같다: 처리 SLA 준수율=기한 내 처리 완료/처리 완료, 첫 응답 준수율=기한 내 첫 응답/판단 가능한 등록 건.
 * 아래 표는 공공 SLA 지표(행정안전부 서비스수준협약 가이드 산식)로, 작업함의 장애·중단 기록(IncidentRecord)으로 계산한다.
 */
import { forwardRef, useEffect, useImperativeHandle, useState } from 'react';
import { api } from './api';
import { Screen, ScreenHandle, ViewState } from './types';
import { Notify } from './Toasts';

// 기본 조회 월: 이번 달. 처음 가입한 업체도 바로 실적이 보이게 하고, 지난달 보고는 월을 바꿔 조회한다.
function thisMonth() {
  const d = new Date();
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
}
const pct = (v: number | null) => (v === null || v === undefined ? '—' : v + '%');
// 가용률은 서버가 소수 넷째 자리까지 남기고 내린 값. 가이드 평가 구간 경계(99.7222% 등)와 같은 자릿수로 보여 준다.
const avail = (v: number | null) => (v === null || v === undefined ? '—' : v.toFixed(4) + '%');
const num = (v: number | null) => (v === null || v === undefined ? '—' : v.toLocaleString('ko-KR'));

// 평균 처리 시간(서버가 시간 단위 소수 1자리로 반올림)을 읽기 쉬운 글로 바꾼다.
// 1시간 미만은 '0시간' 대신 분으로 보여 주고, 0.0(3분 미만으로 반올림된 값)은 '3분 미만'으로 표시한다.
const duration = (h: number | null) =>
  h === null ? '—' : h === 0 ? '3분 미만' : h < 1 ? Math.round(h * 60) + '분' : h + '시간';

export const SrReportScreen = forwardRef<
  ScreenHandle,
  { screen: Screen; notify: Notify; onState: (s: ViewState) => void }
>(function SrReportScreen({ screen, notify, onState }, ref) {
  const [month, setMonth] = useState(thisMonth),
    [customerId, setCustomerId] = useState(''),
    [data, setData] = useState<any>(null),
    [busy, setBusy] = useState(false);
  useEffect(() => onState({ busy, dirty: false }), [busy, onState]);
  const qs = () =>
    '?month=' + encodeURIComponent(month) + '&customerId=' + encodeURIComponent(customerId);
  // quiet: 화면을 열 때 자동으로 읽는 경우는 '조회했습니다' 알림을 띄우지 않는다(누르지 않은 동작, QA DLV2-017).
  async function query(quiet = false) {
    setBusy(true);
    try {
      setData(await api('reports/monthly' + qs(), { headers: { 'X-Menu-ID': screen.menu_id } }));
      if (!quiet) notify('조회했습니다.', 'success');
    } catch (e) {
      notify((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  }
  /** 엑셀은 JSON이 아니라 파일이므로 fetch로 직접 받아 브라우저 다운로드를 만든다. */
  async function download() {
    setBusy(true);
    try {
      const res = await fetch('/api/reports/monthly.xlsx' + qs(), {
        headers: { 'X-Menu-ID': screen.menu_id },
      });
      if (!res.ok) throw new Error((await res.json()).message || '다운로드에 실패했습니다.');
      // Blob(파일 내용)을 임시 주소로 만들어 숨은 링크를 눌러 저장하고, 주소는 바로 해제한다.
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement('a');
      a.href = url;
      // 내려받은 시각을 파일 이름에 붙인다. 같은 이름이면 브라우저가 '-2'를 붙여 어느 것이 최신인지 헷갈렸다(QA DLV2-011).
      const now = new Date();
      const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}-${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}`;
      a.download = `Doneline_월간리포트_${month}_${stamp}.xlsx`;
      a.click();
      // 브라우저가 저장을 시작할 시간을 준 뒤 임시 주소를 해제한다(바로 해제하면 일부 브라우저에서 저장이 실패한다).
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      notify('엑셀 파일을 내려받았습니다.', 'success');
    } catch (e) {
      notify((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  }
  useImperativeHandle(ref, () => ({
    buttonLabels: { ETC1: '엑셀 다운로드' },
    actions: { ETC1: download },
    query,
    reset: () => {
      setMonth(thisMonth());
      setCustomerId('');
      setData(null);
    },
  }));
  useEffect(() => {
    void query(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const rows = data ? [...data.rows, { customer_name: '합계', ...data.total, total: true }] : [];
  const slaRows = data?.sla
    ? [...data.sla.rows, { customer_name: '합계', ...data.sla.total, total: true }]
    : [];
  const incomplete = data?.sla?.total.incomplete || 0;
  return (
    <div className="report-screen">
      <div className="query-bar">
        <label>
          조회 월
          <input
            type="month"
            value={month}
            onChange={(e) => e.target.value && setMonth(e.target.value)}
          />
        </label>
        <label>
          고객사
          <select value={customerId} onChange={(e) => setCustomerId(e.target.value)}>
            <option value="">전체</option>
            {(data?.customers || []).map((c: any) => (
              <option key={c.id} value={String(c.id)}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
      </div>
      <p className="hint">
        월 기준은 한국 시간입니다. 조건을 바꾼 뒤 [조회]를 누르세요. [엑셀 다운로드]는 요약·요청
        목록과 SLA 지표·장애 조치 내역·서비스 중단 작업 시트를 함께 내려받습니다.
      </p>
      <p className="hint">
        처리 SLA 준수율 = 처리 완료 건 중 기한 안에 끝낸 비율 · 첫 응답 SLA 준수율 = 등록 건 중 첫
        응답 기한 안에 답한 비율 · 평균 처리 시간 = 등록부터 처리 완료까지 · 자동 완료 = 고객 확인
        없이 확인 기간(7일)이 지나 완료된 건
      </p>
      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              <th>고객사</th>
              <th>등록</th>
              <th>처리 완료</th>
              <th title="처리 완료 건 중 고객이 [완료 확인]을 누른 건">고객 확인 완료</th>
              <th title="처리 완료 후 확인 기간(7일)이 지나 자동으로 완료된 건">자동 완료</th>
              {/* title: 마우스를 올리면 지표 정의를 보여 준다. 아래 범례에도 같은 설명을 둔다. */}
              <th title="그 달 처리 완료 건 중 처리 기한 안에 끝낸 비율">처리 SLA 준수율</th>
              <th title="그 달 등록 건 중 첫 응답 기한 안에 답한 비율">첫 응답 SLA 준수율</th>
              <th title="등록부터 처리 완료까지 걸린 평균 시간">평균 처리 시간</th>
              <th title="지금 접수·처리 중·확인 대기인 건수">현재 진행 중</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r: any) => (
              <tr key={r.total ? 'total' : r.customer_id} className={r.total ? 'total-row' : ''}>
                <td>{r.customer_name}</td>
                <td>{r.created}</td>
                <td>{r.resolved}</td>
                <td>{r.closed}</td>
                <td>{r.auto_closed}</td>
                <td>{pct(r.resolveRate)}</td>
                <td>{pct(r.responseRate)}</td>
                <td>{duration(r.avg_resolve_hours)}</td>
                <td>{r.open_now}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <h3>공공 SLA 지표</h3>
      <p className="hint">
        행정안전부 서비스수준협약 가이드(2026.6.30.)의 산식입니다. 요청 작업함의 장애·중단 기록으로
        계산하며, 장애는 복구 시각이 속한 달에 집계합니다. 가용률은 고객사 1곳을 정보시스템 1개로
        보고 계산합니다(월 가동시간 {num(data?.sla?.monthMinutes ?? null)}분). 최대 허용시간: 1등급
        120분, 2등급 180분, 3등급 300분, 4등급 480분. 평균 장애시간·요청 적기 처리율의 —는 대상 건이
        없다는 뜻이며, 가이드는 이 경우 A로 평가합니다. 진행 중인 달은 남은 날도 가동시간에 넣어
        계산하므로 가용률이 높게 나오며, 달이 끝난 뒤 확정됩니다.
      </p>
      {incomplete > 0 && (
        <p className="sr-notice">
          이 달 처리 완료됐거나 복구된 장애 {incomplete}건에 장애등급이나 발생·복구 시각이 없어 아래
          지표에 들어가지 않았습니다. 요청 작업함에서 장애 기록을 채워 주세요.
        </p>
      )}
      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              <th>고객사</th>
              <th title="서비스 중단이 있었던 장애 건수">서비스 중단 장애</th>
              <th title="서비스 중단 장애조치시간 합 ÷ 건수">평균 장애시간</th>
              <th title="장애조치시간이 등급별 최대 허용시간을 넘은 장애(서비스 중단 여부 무관)">
                허용시간 초과
              </th>
              <th>인적장애</th>
              <th>반복장애</th>
              <th title="서비스 중단 작업(계획 정지) 시간 합. 가용률 계산에서 뺀다">중단 작업</th>
              <th>1등급 가용률</th>
              <th>2등급 가용률</th>
              <th>3등급 가용률</th>
              <th>4등급 가용률</th>
              <th title="처리 기한이 이 달인 작업 요청·문의 중 기한 안에 처리한 비율">
                요청 적기 처리율
              </th>
            </tr>
          </thead>
          <tbody>
            {slaRows.map((r: any) => (
              <tr key={r.total ? 'total' : r.customer_id} className={r.total ? 'total-row' : ''}>
                <td>{r.customer_name}</td>
                <td>{r.outage_count}건</td>
                <td>{r.avgOutage === null ? '—' : r.avgOutage + '분'}</td>
                <td>{r.over_limit}건</td>
                <td>{r.human_error}건</td>
                <td>{r.repeat_failure}건</td>
                <td>{num(r.planned_minutes)}분</td>
                {/* 가용률은 정보시스템마다 따로 평가하므로 합계 행에는 표시하지 않는다. */}
                {[0, 1, 2, 3].map((i) => (
                  <td key={i}>{r.total ? '' : avail(r.availability[i])}</td>
                ))}
                <td>{pct(r.ontimeRate)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
});
