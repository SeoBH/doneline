/**
 * 공통 JSON API 호출. 응답의 CSRF 토큰을 메모리에 보관해 다음 요청에 사용한다.
 * ApiError는 HTTP 상태·행별 오류·요청 ID를 전달하며 메뉴 권한 헤더는 호출 화면에서 지정한다.
 */
let csrf = '';
export class ApiError extends Error {
  // 생성자 인수 앞의 public은 받은 값을 같은 이름의 속성으로 보관한다.
  // 호출 화면에서 error.status와 error.rowErrors로 실패 종류와 행별 사유를 읽는다.
  constructor(
    message: string,
    public status: number,
    public rowErrors: any[] = [],
  ) {
    super(message);
  }
}
// 서버에 아예 닿지 못했을 때(서버 꺼짐·인터넷 끊김) 보여 줄 안내. 브라우저 기본 문구 'Failed to fetch'(영어)를 대신한다.
export const OFFLINE_MESSAGE =
  '서버에 연결할 수 없습니다. 인터넷 연결을 확인하거나 잠시 뒤 다시 시도해 주세요.';
/**
 * fetch로 /api/ 요청을 보낸다. 응답을 하나도 받지 못하면 fetch가 TypeError('Failed to fetch')를 던지므로
 * 한국어 안내를 담은 ApiError(status 0)로 바꿔 던진다. 화면들은 오류의 message를 그대로 알림에 쓰기 때문이다.
 */
async function send(path: string, init: RequestInit) {
  try {
    return await fetch('/api/' + path, init);
  } catch {
    throw new ApiError(OFFLINE_MESSAGE, 0);
  }
}
/**
 * 응답 본문을 JSON으로 읽는다. 중계 서버·프록시의 오류 페이지(HTML)처럼 JSON이 아니면 브라우저의 영어 해석 오류 대신
 * 상태 번호가 담긴 한국어 문구를 message로 돌려준다. 서버가 message를 주지 않은 오류 응답도 같은 문구를 쓴다.
 */
async function readBody(res: Response) {
  const data = await res.json().catch(() => null);
  const fallback = res.ok
    ? '서버 응답을 읽지 못했습니다. 화면을 새로 고친 뒤 다시 시도해 주세요.'
    : `서버 오류(${res.status})로 처리하지 못했습니다. 잠시 뒤 다시 시도해 주세요.`;
  if (!data) return { message: fallback, unreadable: true };
  return data.message || res.ok ? data : { ...data, message: fallback };
}
/** 서버에서 새 CSRF 토큰을 받아 메모리에 넣는다. 실패해도 원래 오류를 보여 주도록 조용히 넘긴다. */
async function refreshCsrf() {
  const res = await fetch('/api/auth/csrf').catch(() => null);
  const data = res?.ok ? await res.json().catch(() => null) : null;
  if (data?.csrfToken) csrf = data.csrfToken;
}
export async function api(path: string, options: RequestInit = {}, retried = false): Promise<any> {
  // async 함수는 Promise(나중에 완료될 결과)를 반환하고 await는 응답을 기다린다.
  // ...는 객체 속성을 펼친다. 뒤에 쓴 값이 우선하므로 화면별 헤더로 기본 헤더를 덮어쓸 수 있다.
  const res = await send(path, {
    ...options,
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf, ...options.headers },
  });
  const data = await readBody(res);
  // CSRF 토큰이 낡은 경우(다른 탭에서 로그인·로그아웃 등): 서버는 이 검사를 업무 처리 전에 하므로
  // 아무것도 바뀌지 않았다. 새 토큰을 받아 딱 한 번만 다시 보낸다(QA DLV2-018).
  if (res.status === 403 && data.code === 'CSRF' && !retried) {
    await refreshCsrf();
    return api(path, options, true);
  }
  // fetch는 HTTP 400/500 응답만으로 예외를 던지지 않아 상태를 직접 검사한다.
  if (!res.ok || data.unreadable) {
    // 요청 번호는 화면에 보이지 않게 하고(사용자에게 의미 없는 긴 문자열), 문의 대응을 위해 콘솔에만 남긴다.
    if (data.requestId) console.warn('Doneline 요청 번호', data.requestId);
    throw new ApiError(data.message, res.status, data.rowErrors || []);
  }
  if (data.csrfToken) csrf = data.csrfToken;
  return data;
}
/**
 * 파일 업로드(multipart/form-data). Content-Type은 브라우저가 경계값(boundary)을 넣어 직접 정하므로 지정하지 않는다.
 * 응답은 api()와 같은 JSON이며 실패 시 ApiError를 던진다.
 */
export async function upload(
  path: string,
  form: FormData,
  headers: Record<string, string> = {},
  retried = false,
): Promise<any> {
  const res = await send(path, {
    method: 'POST',
    body: form,
    headers: { 'X-CSRF-Token': csrf, ...headers },
  });
  const data = await readBody(res);
  if (res.status === 403 && data.code === 'CSRF' && !retried) {
    await refreshCsrf();
    return upload(path, form, headers, true);
  }
  if (!res.ok || data.unreadable) {
    if (data.requestId) console.warn('Doneline 요청 번호', data.requestId);
    throw new ApiError(data.message, res.status);
  }
  return data;
}
/**
 * 파일 내려받기. 화면 권한 확인용 X-Menu-ID 머리글을 붙여야 해서 링크 대신 fetch로 받은 뒤,
 * 임시 주소(blob URL)를 만들어 브라우저의 '다운로드'로 저장한다.
 */
export async function download(
  path: string,
  fileName: string,
  headers: Record<string, string> = {},
) {
  const res = await send(path, { headers });
  if (!res.ok) throw new ApiError((await readBody(res)).message, res.status);
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.click();
  // 브라우저가 저장을 시작할 시간을 준 뒤 임시 주소를 해제해 메모리를 돌려준다.
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
