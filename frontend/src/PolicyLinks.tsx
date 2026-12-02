/**
 * 이용약관·개인정보처리방침으로 가는 링크 모음(QA DL-005, 2026-11-27 공개).
 * - PolicyConsent: 업체 가입·고객사 회원가입 폼의 필수 동의 체크. 체크하지 않으면 formCheck가 제출을 막는다.
 * - PolicyFooter: 로그인 화면 아래의 작은 줄(서비스 이름 · 약관 · 개인정보처리방침 · 문의 메일).
 * 본문은 PolicyScreen.tsx(/terms, /privacy).
 * 링크는 새 탭으로 연다: 가입 중에 열어도 입력한 내용이 사라지지 않게 하려는 것.
 */

/**
 * 문의 메일 = 앱이 보내는 메일의 보내는 주소(2026-11-27 CEO 결정).
 * import.meta.env.VITE_*: Vite가 빌드할 때 환경변수 값을 화면 파일에 글자로 박아 넣는다.
 * scripts/deploy-pages.ps1이 .env의 MAIL_FROM(없으면 SMTP_USER)에서 주소만 꺼내 넘긴다.
 * 서버에 묻지 않는 이유: 약관·방침은 서버(대표님 PC)가 꺼져 있어도 열려야 한다. 값이 없으면(개발 빌드) 문의 줄을 숨긴다.
 */
export const CONTACT_EMAIL: string = import.meta.env.VITE_CONTACT_EMAIL || '';

/**
 * 개인정보처리방침 개정(2026-12-02 CEO 승인). 방침 10장 약속대로 시행 7일 전부터 로그인 화면에 알린다.
 * 앱에 공지 기능이 없어 코드 상수로 둔다. PolicyScreen은 시행일 전에는 현행 본문 + 예고, 시행일부터 개정 본문을 보여 준다.
 * 날짜는 'YYYY-MM-DD' 글자로 비교한다(같은 형식이라 사전순 = 날짜순).
 */
export const PRIVACY_REVISION = {
  date: '2026-12-09',
  label: '2026년 12월 9일',
  announced: '2026년 12월 2일',
  summary:
    '운영자가 데이터베이스에 기술적으로 접근하는 경우를 밝히고, 업체 단위 이용 현황 통계를 처리 목적에 더합니다.',
};
/** 로그인 화면 공지를 내리는 날. 시행 뒤에도 2주 더 보여 준다. */
const NOTICE_UNTIL = '2026-12-23';

/** 오늘 날짜(한국 시간). 브라우저 시간대와 관계없이 UTC에 9시간을 더해 'YYYY-MM-DD'만 자른다. */
export function todayKst() {
  return new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 10);
}

export function PolicyConsent({ disabled }: { disabled?: boolean }) {
  return (
    <label className="policy-consent account-wide">
      {/* required: formCheck.ts가 체크 여부를 검사해 "동의가 필요합니다" 문장을 보여 준다. */}
      <input type="checkbox" name="agree" required disabled={disabled} />
      <span>
        [필수]{' '}
        <a href="/terms" target="_blank" rel="noopener">
          이용약관
        </a>
        과{' '}
        <a href="/privacy" target="_blank" rel="noopener">
          개인정보처리방침
        </a>
        을 읽고 동의합니다.
      </span>
    </label>
  );
}

export function PolicyFooter() {
  const email = CONTACT_EMAIL;
  const today = todayKst();
  return (
    <>
      {/* 방침 개정 공지 한 줄. 공지 기간(시행 7일 전 ~ NOTICE_UNTIL)에만 보인다. */}
      {today <= NOTICE_UNTIL && (
        <p className="policy-notice">
          개인정보처리방침 변경 안내({PRIVACY_REVISION.label}{' '}
          {today < PRIVACY_REVISION.date ? '시행 예정' : '시행'}): {PRIVACY_REVISION.summary}{' '}
          <a href="/privacy" target="_blank" rel="noopener">
            자세히 보기
          </a>
        </p>
      )}
      <nav className="policy-footer" aria-label="서비스 정보">
        <span>Doneline</span>
        <a href="/terms" target="_blank" rel="noopener">
          이용약관
        </a>
        <a href="/privacy" target="_blank" rel="noopener">
          <strong>개인정보처리방침</strong>
        </a>
        {email && <a href={'mailto:' + email}>문의 {email}</a>}
      </nav>
    </>
  );
}
