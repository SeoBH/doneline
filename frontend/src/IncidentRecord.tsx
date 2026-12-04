/**
 * 요청 작업함(SrDeskScreen)의 '장애·서비스 중단 기록' 칸. 업체 내부 기록이며 고객 화면에는 보이지 않는다.
 * 월간 리포트(reports.ts)가 이 기록으로 공공 SLA 지표(장애등급별 가용률, 서비스 중단 장애 건수, 평균 장애시간,
 * 최대 허용시간 초과·인적·반복장애 건수)와 월간 운영보고서의 '장애 조치 내역'을 만든다.
 * - 장애 요청: 장애등급·서비스 중단 여부·발생/복구 시각·인적/반복장애·원인·조치.
 * - 작업 요청: 계획된 서비스 중단 작업이면 중단 시작/종료 시각(가용률 계산에서 빼는 시간).
 * 서버: POST requests/desk/:id/record. 저장 성공 후 부모가 상세를 다시 읽고, 실패하면 입력을 그대로 둔다.
 */
import { useEffect, useState } from 'react';

// 한 등급의 장애조치 최대 허용시간(분). 서버 reports.ts GRADE_LIMIT와 같은 가이드 표준값.
const LIMIT: Record<string, number> = { '1': 120, '2': 180, '3': 300, '4': 480 };

/**
 * DB 시각(ISO 문자열) ↔ <input type="datetime-local"> 값('2026-12-04T10:30', 시간대 없음) 변환.
 * datetime-local은 이 PC의 시간대로 읽히므로, 로컬 시각 부분만 꺼내 넣고 저장할 때 다시 ISO(UTC)로 바꾼다.
 */
function toLocalInput(v: string | null) {
  if (!v) return '';
  const d = new Date(v);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}T${two(d.getHours())}:${two(d.getMinutes())}`;
}
const toIso = (v: string) => (v ? new Date(v).toISOString() : null);

type Form = {
  grade: string;
  outage: boolean;
  started: string;
  ended: string;
  human: boolean;
  repeat: boolean;
  cause: string;
  action: string;
};
// 서버가 준 기록(record)을 화면 입력값으로 바꾼다. 기록이 없으면 빈 값.
function fromRecord(r: any): Form {
  return {
    grade: r?.incident_grade ? String(r.incident_grade) : '',
    outage: Boolean(r?.outage),
    started: toLocalInput(r?.impact_started_at),
    ended: toLocalInput(r?.impact_ended_at),
    human: Boolean(r?.human_error),
    repeat: Boolean(r?.repeat_failure),
    cause: r?.incident_cause || '',
    action: r?.incident_action || '',
  };
}

export function IncidentRecord({
  category,
  record,
  editable,
  busy,
  onSave,
  onDirty,
}: {
  category: string;
  record: any;
  // 저장 권한이 있고(담당자·관리자) 취소되지 않은 요청이면 true. false면 읽기 전용으로 보여 준다.
  editable: boolean;
  busy: boolean;
  // 서버에 보낼 본문을 받아 저장하고 성공 여부를 돌려준다(부모가 version과 재조회를 맡는다).
  onSave: (body: Record<string, unknown>) => Promise<boolean>;
  onDirty: (dirty: boolean) => void;
}) {
  const incident = category === 'INCIDENT';
  const [form, setForm] = useState<Form>(() => fromRecord(record));
  // 다른 요청을 열거나 저장 후 다시 읽으면 서버 값으로 다시 채운다.
  useEffect(() => setForm(fromRecord(record)), [record]);
  const dirty = JSON.stringify(form) !== JSON.stringify(fromRecord(record));
  useEffect(() => onDirty(dirty), [dirty, onDirty]);
  // 칸이 사라지면(문의를 열거나 화면 초기화) 부모의 '저장 안 한 입력' 표시도 지운다.
  useEffect(() => () => onDirty(false), [onDirty]);
  const set = (patch: Partial<Form>) => setForm((f) => ({ ...f, ...patch }));
  // 장애조치시간(분) 미리보기. 서버와 같이 분 단위로 반올림한다.
  const minutes =
    form.started && form.ended
      ? Math.round((new Date(form.ended).getTime() - new Date(form.started).getTime()) / 60000)
      : null;
  const over = incident && minutes !== null && form.grade && minutes > LIMIT[form.grade];
  async function save() {
    const ok = await onSave({
      incidentGrade: incident && form.grade ? Number(form.grade) : null,
      outage: form.outage,
      startedAt: toIso(form.started),
      endedAt: toIso(form.ended),
      humanError: incident && form.human,
      repeatFailure: incident && form.repeat,
      cause: incident ? form.cause.trim() || null : null,
      action: incident ? form.action.trim() || null : null,
    });
    // 실패하면 입력을 그대로 두어 고쳐서 다시 저장할 수 있게 한다(성공하면 부모가 다시 읽어 채운다).
    return ok;
  }
  // 작업 요청은 '서비스 중단 작업'일 때만 시각 칸을 보여 준다.
  const showTimes = incident || form.outage;
  return (
    <section className="incident-record" aria-label="장애·서비스 중단 기록">
      <h3>{incident ? '장애 기록' : '서비스 중단 작업 기록'}</h3>
      <p className="hint">
        {incident
          ? '월간 리포트의 SLA 지표(가용률·장애 건수·평균 장애시간 등)와 장애 조치 내역에 쓰입니다. 고객에게는 보이지 않습니다. 복구가 끝난 달에 집계됩니다.'
          : '계획된 서비스 중단 작업이면 중단 시간을 적어 주세요. 월간 리포트의 가용률 계산에서 이 시간을 뺍니다. 고객에게는 보이지 않습니다.'}
      </p>
      <fieldset className="account-fields field-grid" disabled={busy || !editable}>
        {incident && (
          <label>
            장애등급
            <select value={form.grade} onChange={(e) => set({ grade: e.target.value })}>
              <option value="">선택 안 함</option>
              {['1', '2', '3', '4'].map((g) => (
                <option key={g} value={g}>
                  {g}등급 (최대 허용 {LIMIT[g]}분)
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="sr-check">
          <input
            type="checkbox"
            checked={form.outage}
            onChange={(e) =>
              // 작업 요청에서 중단을 끄면 시각도 지운다(서버는 중단 없는 작업 요청의 시각을 받지 않는다).
              set(
                incident
                  ? { outage: e.target.checked }
                  : { outage: e.target.checked, started: '', ended: '' },
              )
            }
          />
          {incident ? '서비스 중단이 있었음' : '서비스 중단 작업'}
        </label>
        {showTimes && (
          <>
            <label>
              {incident ? '장애 발생 시각' : '중단 시작 시각'}
              <input
                type="datetime-local"
                value={form.started}
                onChange={(e) => set({ started: e.target.value })}
              />
            </label>
            <label>
              {incident ? '복구 시각' : '중단 종료 시각'}
              <input
                type="datetime-local"
                value={form.ended}
                onChange={(e) => set({ ended: e.target.value })}
              />
            </label>
            <p className="account-wide hint">
              {minutes === null
                ? '시작과 종료 시각을 모두 넣으면 시간이 계산됩니다.'
                : minutes <= 0
                  ? '종료 시각이 시작 시각보다 뒤여야 합니다.'
                  : `${incident ? '장애조치시간' : '중단시간'} ${minutes.toLocaleString('ko-KR')}분` +
                    (over ? ` · ${form.grade}등급 최대 허용시간(${LIMIT[form.grade]}분) 초과` : '')}
            </p>
          </>
        )}
        {incident && (
          <>
            <label className="sr-check">
              <input
                type="checkbox"
                checked={form.human}
                onChange={(e) => set({ human: e.target.checked })}
              />
              인적장애(조작 미숙·절차 미준수·점검 미흡·실수 등, 긴급 장애 예방·조치 중 발생한 건은
              제외)
            </label>
            <label className="sr-check">
              <input
                type="checkbox"
                checked={form.repeat}
                onChange={(e) => set({ repeat: e.target.checked })}
              />
              반복장애(직전 장애 복구 후 30일 안에 같은 원인으로 재발)
            </label>
            <label className="account-wide">
              장애 원인
              <textarea
                rows={2}
                maxLength={1000}
                value={form.cause}
                onChange={(e) => set({ cause: e.target.value })}
              />
            </label>
            <label className="account-wide">
              조치 내용
              <textarea
                rows={2}
                maxLength={1000}
                value={form.action}
                onChange={(e) => set({ action: e.target.value })}
              />
            </label>
          </>
        )}
      </fieldset>
      {editable && (
        <div className="form-actions">
          <button disabled={busy || !dirty} onClick={() => void save()}>
            {incident ? '장애 기록 저장' : '중단 작업 기록 저장'}
          </button>
        </div>
      )}
    </section>
  );
}
