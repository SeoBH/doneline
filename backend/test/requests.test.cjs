/**
 * 고객 요청(SR) 흐름 검증. 새 워크스페이스에 고객사·법인·부서 2개·업체 관리자·업체 담당자·고객사 사용자 2명을 만들고
 * 등록 → 배정·처리 → 고객 확인, 부서 범위 제한, 내부 메모 비공개, 동시 편집 충돌, 상태 규칙, 알림, 업체 간 격리를 확인한다.
 * _test DB에서만 실행한다.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const argon2 = require('argon2');
const crypto = require('node:crypto');
const { createApp } = require('../dist/app');
const { Db } = require('../dist/db');
const { settings } = require('../dist/config');
const prefix = 'sr_' + crypto.randomBytes(4).toString('hex');
const password = 'Request test password 123!';
let app, db, ws, admin, engineer, engineer2, u1, u2, platformAdmin, srId, version;

const post = (who, url, data, menu = who.menu) =>
  who.agent
    .post('/api/' + url)
    .set('Origin', settings.origin)
    .set('X-CSRF-Token', who.csrf)
    .set('X-Menu-ID', menu)
    .send(data);
const get = (who, url, menu = who.menu) => who.agent.get('/api/' + url).set('X-Menu-ID', menu);
// 로그인 후 해당 화면(SR_PORTAL 또는 SR_DESK)이 있는 메뉴 ID를 찾아 둔다.
async function login(loginId, screen) {
  const agent = request.agent(app.getHttpServer());
  const who = { agent, csrf: (await agent.get('/api/auth/csrf').expect(200)).body.csrfToken };
  who.csrf = (await post(who, 'auth/login', { loginId, password }, '0').expect(201)).body.csrfToken;
  const nav = (await agent.get('/api/navigation').expect(200)).body;
  who.menu = nav.screens.find((s) => s.code === screen)?.menu_id;
  assert.ok(who.menu, loginId + ' must see ' + screen);
  return who;
}
const user = async (name, w = ws) =>
  (await db.query('SELECT id FROM app.users WHERE login_id=$1', [prefix + '_' + name], w)).rows[0]
    .id;

before(async () => {
  if (!process.env.PGDATABASE?.endsWith('_test')) throw Error('Isolated DB required');
  app = await createApp();
  db = app.get(Db);
  const platform = await db.platformWorkspaceId();
  db.useScriptWorkspace(platform);
  await db.query('DELETE FROM app.login_limits');
  const hash = await argon2.hash(password);
  ws = String(
    (await db.query('SELECT app.create_workspace($1,$2) AS id', [prefix.replace('_', '-'), prefix]))
      .rows[0].id,
  );
  // 새 워크스페이스 안에 고객사·법인·부서와 계정을 만든다(세 번째 인자로 범위 지정).
  await db.tx(async (c) => {
    const resp = async (code) =>
      (await c.query('SELECT id FROM app.responsibilities WHERE code=$1', [code])).rows[0].id;
    const customer = (
      await c.query('INSERT INTO app.customers(code,name) VALUES($1,$1) RETURNING id', [prefix])
    ).rows[0].id;
    const corp = (
      await c.query(
        "INSERT INTO app.corporations(customer_id,code,name) VALUES($1,'C1','법인1') RETURNING id",
        [customer],
      )
    ).rows[0].id;
    const dept = async (code) =>
      (
        await c.query(
          'INSERT INTO app.departments(customer_id,corporation_id,code,name) VALUES($1,$2,$3,$3) RETURNING id',
          [customer, corp, code],
        )
      ).rows[0].id;
    const d1 = await dept('D1'),
      d2 = await dept('D2');
    const add = async (name, respCode, customerId) =>
      (
        await c.query(
          'INSERT INTO app.users(login_id,password_hash,display_name,resp_id,must_change_password,customer_id) VALUES($1,$2,$3,$4,false,$5) RETURNING id',
          [prefix + '_' + name, hash, name, await resp(respCode), customerId],
        )
      ).rows[0].id;
    await add('admin', 'WORKSPACE_ADMIN', null);
    await add('engineer', 'WORKSPACE_ENGINEER', null);
    await add('engineer2', 'WORKSPACE_ENGINEER', null);
    for (const [name, d] of [
      ['u1', d1],
      ['u2', d2],
    ]) {
      const id = await add(name, 'CUSTOMER_USER', customer);
      await c.query(
        'INSERT INTO app.user_corporations(customer_id,user_id,corporation_id) VALUES($1,$2,$3)',
        [customer, id, corp],
      );
      await c.query(
        'INSERT INTO app.user_scopes(customer_id,user_id,corporation_id,department_id) VALUES($1,$2,$3,$4)',
        [customer, id, corp, d],
      );
    }
  }, ws);
  await db.query(
    "INSERT INTO app.users(login_id,password_hash,display_name,resp_id,must_change_password) SELECT $1,$2,$1,id,false FROM app.responsibilities WHERE code='ADMIN'",
    [prefix + '_platform', hash],
  );
  admin = await login(prefix + '_admin', 'SR_DESK');
  engineer = await login(prefix + '_engineer', 'SR_DESK');
  engineer2 = await login(prefix + '_engineer2', 'SR_DESK');
  u1 = await login(prefix + '_u1', 'SR_PORTAL');
  u2 = await login(prefix + '_u2', 'SR_PORTAL');
  platformAdmin = await login(prefix + '_platform', 'SR_DESK');
});
after(async () => app?.close());

test('customer registers within own department scope only', async () => {
  const { scopes } = (await get(u1, 'requests/portal').expect(200)).body;
  assert.equal(scopes.length, 1);
  const own = scopes[0];
  const base = { title: 'VPN 접속 불가', body: '아침부터 접속이 안 됩니다.', category: 'INCIDENT' };
  const r = (
    await post(u1, 'requests/portal', {
      ...base,
      priority: 'HIGH',
      corporationId: String(own.corporation_id),
      departmentId: String(own.department_id),
    }).expect(201)
  ).body;
  assert.equal(r.requestNo, 1);
  srId = r.id;
  // 다른 사용자(u2)의 부서로는 등록할 수 없다.
  const other = (await get(u2, 'requests/portal').expect(200)).body.scopes[0];
  await post(u1, 'requests/portal', {
    ...base,
    priority: 'LOW',
    corporationId: String(other.corporation_id),
    departmentId: String(other.department_id),
  }).expect(400);
  // u2는 다른 부서의 요청을 목록·상세 어디서도 볼 수 없다.
  const list = (await get(u2, 'requests/portal').expect(200)).body.items;
  assert.ok(!list.some((i) => String(i.id) === srId));
  await get(u2, 'requests/portal/' + srId).expect(404);
  // 고객사 사용자는 담당자 작업함 API를 쓸 수 없다.
  await get(u1, 'requests/desk').expect(403);
});

test('staff are notified and see the request; other workspaces do not', async () => {
  const desk = (await get(admin, 'requests/desk').expect(200)).body;
  const item = desk.items.find((i) => String(i.id) === srId);
  assert.ok(item);
  assert.equal(item.status, 'OPEN');
  assert.ok(desk.assignees.some((a) => a.display_name === 'engineer'));
  for (const who of [admin, engineer]) {
    const n = (await who.agent.get('/api/notifications').expect(200)).body;
    assert.ok(n.unread >= 1 && n.items[0].message.includes('새 요청'));
  }
  const platform = (await get(platformAdmin, 'requests/desk').expect(200)).body;
  assert.ok(!platform.items.some((i) => String(i.id) === srId));
  await get(platformAdmin, 'requests/desk/' + srId).expect(404);
});

test('engineer assigns, answers, keeps internal memo private, and versions guard edits', async () => {
  const d = (await get(engineer, 'requests/desk/' + srId).expect(200)).body;
  version = d.item.version;
  // 접수 요청에서는 처리 완료로 바로 건너뛸 수 없다(단계별 진행).
  await post(engineer, 'requests/desk/' + srId, { version, action: 'RESOLVE' }).expect(400);
  // 내가 맡아 처리 시작: 담당자 지정과 처리 중 전환이 함께 일어난다.
  await post(engineer, 'requests/desk/' + srId, {
    version,
    action: 'START',
    comment: '확인 중입니다.',
  }).expect(201);
  const started = (await get(engineer, 'requests/desk/' + srId).expect(200)).body.item;
  assert.equal(started.status, 'IN_PROGRESS');
  assert.equal(String(started.assignee_id), String(await user('engineer')));
  // 같은 version으로 다시 저장하면 충돌로 거절된다.
  await post(engineer, 'requests/desk/' + srId, { version, comment: '중복' }).expect(409);
  version = (await get(engineer, 'requests/desk/' + srId).expect(200)).body.item.version;
  // 고객 확인 없이 담당자가 바로 종료(CLOSED)할 수는 없다.
  await post(engineer, 'requests/desk/' + srId, { version, status: 'CLOSED' }).expect(400);
  await post(engineer, 'requests/desk/' + srId, {
    version,
    comment: '고객사 방화벽 정책 확인 필요',
    internal: true,
  }).expect(201);
  const view = (await get(u1, 'requests/portal/' + srId).expect(200)).body;
  assert.equal(view.item.status, 'IN_PROGRESS');
  assert.ok(view.events.some((e) => e.body === '확인 중입니다.'));
  assert.ok(!view.events.some((e) => e.internal || e.body === '고객사 방화벽 정책 확인 필요'));
  const n = (await u1.agent.get('/api/notifications').expect(200)).body;
  assert.ok(n.items.some((i) => i.message.includes('답변')));
});

test('only the assignee or a manager changes an assigned request', async () => {
  // 위 테스트에서 engineer가 자기에게 배정했다. 다른 엔지니어는 상태·담당을 못 바꾸고 댓글만 남긴다.
  let v = (await get(engineer2, 'requests/desk/' + srId).expect(200)).body.item.version;
  await post(engineer2, 'requests/desk/' + srId, { version: v, priority: 'URGENT' }).expect(403);
  await post(engineer2, 'requests/desk/' + srId, {
    version: v,
    assigneeId: String(await user('engineer2')),
  }).expect(403);
  await post(engineer2, 'requests/desk/' + srId, {
    version: v,
    comment: '참고: 지난달 같은 증상',
    internal: true,
  }).expect(201);
  // 업체 관리자는 다른 사람에게 재배정할 수 있고, 다시 원래 담당자로 돌려놓는다.
  v = (await get(admin, 'requests/desk/' + srId).expect(200)).body.item.version;
  await post(admin, 'requests/desk/' + srId, {
    version: v,
    assigneeId: String(await user('engineer2')),
  }).expect(201);
  v = (await get(admin, 'requests/desk/' + srId).expect(200)).body.item.version;
  await post(admin, 'requests/desk/' + srId, {
    version: v,
    assigneeId: String(await user('engineer')),
  }).expect(201);
  const list = (await get(engineer2, 'requests/desk').expect(200)).body;
  assert.equal(list.me.manager, false);
  assert.equal((await get(admin, 'requests/desk').expect(200)).body.me.manager, true);
});

test('starting work on an unassigned request assigns the person who started it', async () => {
  const scope = (await get(u1, 'requests/portal').expect(200)).body.scopes[0];
  const created = (
    await post(u1, 'requests/portal', {
      title: '프린터 드라이버 설치',
      body: '새 PC에 설치 부탁드립니다.',
      category: 'REQUEST',
      priority: 'LOW',
      corporationId: String(scope.corporation_id),
      departmentId: String(scope.department_id),
    }).expect(201)
  ).body;
  const v = (await get(engineer2, 'requests/desk/' + created.id).expect(200)).body.item.version;
  // 엔지니어는 미배정 요청을 다른 사람에게 배정할 수 없다.
  await post(engineer2, 'requests/desk/' + created.id, {
    version: v,
    assigneeId: String(await user('engineer')),
  }).expect(403);
  await post(engineer2, 'requests/desk/' + created.id, { version: v, action: 'START' }).expect(201);
  let item = (await get(engineer2, 'requests/desk/' + created.id).expect(200)).body.item;
  assert.equal(item.status, 'IN_PROGRESS');
  assert.equal(String(item.assignee_id), String(await user('engineer2')));
  // 되돌리기: 담당자가 아닌 엔지니어는 못 하고, 담당자는 사유와 함께 접수·미배정으로 돌린다.
  await post(engineer, 'requests/desk/' + created.id, {
    version: item.version,
    action: 'REVERT',
    comment: '제가 할게요',
  }).expect(403);
  await post(engineer2, 'requests/desk/' + created.id, {
    version: item.version,
    action: 'REVERT',
  }).expect(400);
  await post(engineer2, 'requests/desk/' + created.id, {
    version: item.version,
    action: 'REVERT',
    comment: '현장 출장으로 다른 분께 넘깁니다',
  }).expect(201);
  const back = (await get(engineer, 'requests/desk/' + created.id).expect(200)).body;
  assert.equal(back.item.status, 'OPEN');
  assert.equal(back.item.assignee_id, null);
  assert.ok(back.events.some((e) => e.internal && e.body.startsWith('되돌림 사유:')));
  // 요청 취소: 담당자가 없는 접수 요청은 업체 직원이 사유와 함께 취소할 수 있고, 사유는 고객에게 보인다.
  await post(engineer, 'requests/desk/' + created.id, {
    version: back.item.version,
    action: 'CANCEL',
    comment: '고객이 전화로 취소 요청',
  }).expect(201);
  item = (await get(u1, 'requests/portal/' + created.id).expect(200)).body;
  assert.equal(item.item.status, 'CANCELLED');
  assert.ok(item.events.some((e) => e.body === '취소 사유: 고객이 전화로 취소 요청'));
});

test('customer confirms a resolved request and closed requests reject changes', async () => {
  version = (await get(engineer, 'requests/desk/' + srId).expect(200)).body.item.version;
  // 처리 완료 전에는 고객이 확인할 수 없다.
  await post(u1, 'requests/portal/' + srId + '/confirm', { version }).expect(409);
  await post(engineer, 'requests/desk/' + srId, { version, action: 'RESOLVE' }).expect(201);
  let item = (await get(u1, 'requests/portal/' + srId).expect(200)).body.item;
  assert.equal(item.status, 'RESOLVED');
  // 재처리 요청 → 담당자 재처리 → 다시 완료 → 고객 확인 순서.
  // 재처리 요청은 사유가 필수이고, 사유는 처리 이력에 고객 댓글로 남는다.
  await post(u1, 'requests/portal/' + srId + '/reopen', { version: item.version }).expect(400);
  await post(u1, 'requests/portal/' + srId + '/reopen', {
    version: item.version,
    reason: '아직 인쇄가 안 됩니다.',
  }).expect(201);
  const reopened = (await get(engineer, 'requests/desk/' + srId).expect(200)).body;
  assert.ok(reopened.events.some((e) => e.body === '재처리 요청 사유: 아직 인쇄가 안 됩니다.'));
  version = (await get(engineer, 'requests/desk/' + srId).expect(200)).body.item.version;
  await post(engineer, 'requests/desk/' + srId, { version, action: 'RESOLVE' }).expect(201);
  item = (await get(u1, 'requests/portal/' + srId).expect(200)).body.item;
  await post(u1, 'requests/portal/' + srId + '/confirm', { version: item.version }).expect(201);
  item = (await get(u1, 'requests/portal/' + srId).expect(200)).body.item;
  assert.equal(item.status, 'CLOSED');
  await post(u1, 'requests/portal/' + srId + '/comment', { body: '추가 문의' }).expect(409);
  await post(engineer, 'requests/desk/' + srId, {
    version: item.version,
    comment: '종료 후 답변',
  }).expect(409);
  // 종료된 요청에도 업체 내부 메모는 남길 수 있다(고객에게는 보이지 않음, QA DL-016).
  await post(engineer, 'requests/desk/' + srId, {
    version: item.version,
    comment: '종료 후 내부 기록',
    internal: true,
  }).expect(201);
  const after = (await get(u1, 'requests/portal/' + srId).expect(200)).body;
  assert.ok(!after.events.some((e) => e.body === '종료 후 내부 기록'));
  // 알림 모두 읽음 처리.
  await post(engineer, 'notifications/read', { ids: [] }).expect(201);
  assert.equal((await engineer.agent.get('/api/notifications').expect(200)).body.unread, 0);
});

test('workspace SLA settings apply to new requests and record first response', async () => {
  const sla = (await get(admin, 'sla').expect(200)).body.items;
  assert.deepEqual(
    sla.map((r) => r.priority),
    ['URGENT', 'HIGH', 'NORMAL', 'LOW'],
  );
  assert.ok(sla.every((r) => !r.custom));
  // 첫 응답 기한이 처리 기한보다 길면 거절, 정상 값은 저장, 같은 행을 버전 없이 다시 만들면 충돌.
  await post(admin, 'sla', {
    rows: [{ priority: 'URGENT', responseHours: 9, resolveHours: 6 }],
  }).expect(409);
  await post(admin, 'sla', {
    rows: [{ priority: 'URGENT', responseHours: 2, resolveHours: 6 }],
  }).expect(201);
  await post(admin, 'sla', {
    rows: [{ priority: 'URGENT', responseHours: 3, resolveHours: 6 }],
  }).expect(409);
  await get(u1, 'sla').expect(403);
  const scope = (await get(u1, 'requests/portal').expect(200)).body.scopes[0];
  const r = (
    await post(u1, 'requests/portal', {
      title: '서버 다운',
      body: '긴급 확인 바랍니다.',
      category: 'INCIDENT',
      priority: 'URGENT',
      corporationId: String(scope.corporation_id),
      departmentId: String(scope.department_id),
    }).expect(201)
  ).body;
  const row = (
    await db.query(
      `SELECT extract(epoch FROM due_at-created_at)/3600 AS resolve,extract(epoch FROM response_due_at-created_at)/3600 AS response,
       first_response_at FROM app.service_requests WHERE id=$1`,
      [r.id],
      ws,
    )
  ).rows[0];
  assert.equal(Math.round(row.resolve), 6);
  assert.equal(Math.round(row.response), 2);
  assert.equal(row.first_response_at, null);
  // 내부 메모는 첫 응답이 아니고, 고객에게 보이는 답변은 첫 응답이다.
  let v = (await get(engineer, 'requests/desk/' + r.id).expect(200)).body.item.version;
  await post(engineer, 'requests/desk/' + r.id, {
    version: v,
    comment: '메모',
    internal: true,
  }).expect(201);
  const first = async () =>
    (await db.query('SELECT first_response_at FROM app.service_requests WHERE id=$1', [r.id], ws))
      .rows[0].first_response_at;
  assert.equal(await first(), null);
  v = (await get(engineer, 'requests/desk/' + r.id).expect(200)).body.item.version;
  await post(engineer, 'requests/desk/' + r.id, { version: v, comment: '확인했습니다.' }).expect(
    201,
  );
  assert.ok(await first());
});

test('monthly report summarizes the current month and exports Excel', async () => {
  const ExcelJS = require('exceljs');
  const month = new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Seoul' }).slice(0, 7);
  await get(admin, 'reports/monthly?month=2026-13').expect(400);
  await get(u1, 'reports/monthly?month=' + month).expect(403);
  const report = (await get(admin, 'reports/monthly?month=' + month).expect(200)).body;
  const row = report.rows.find((x) => x.customer_name === prefix);
  // 등록 3건: 확인까지 끝난 1건, 미처리 1건, 담당 규칙 테스트에서 되돌린 뒤 취소한 1건(진행 중에서 빠짐)
  assert.equal(row.created, 3);
  assert.equal(row.resolved, 1);
  assert.equal(row.closed, 1);
  assert.equal(row.resolveRate, 100);
  assert.equal(row.open_now, 1);
  assert.equal(report.total.created, row.created);
  // 다른 업체의 고객사는 리포트에 나오지 않는다.
  const platformReport = (await get(platformAdmin, 'reports/monthly?month=' + month).expect(200))
    .body;
  assert.ok(!platformReport.rows.some((x) => x.customer_name === prefix));
  const file = await get(admin, 'reports/monthly.xlsx?month=' + month)
    .buffer(true)
    .parse((res, cb) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    })
    .expect(200)
    .expect('Content-Type', /spreadsheetml/);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(file.body);
  assert.deepEqual(
    wb.worksheets.map((w) => w.name),
    // 공공 SLA 시트 3개는 incident.test.cjs에서 값까지 확인한다(견본은 아래 테스트처럼 2개).
    ['요약', '요청 목록', 'SLA 지표', '장애 조치 내역', '서비스 중단 작업'],
  );
  const list = wb.getWorksheet('요청 목록');
  assert.equal(list.rowCount, 1 + 3);
  assert.equal(list.getRow(2).getCell(5).value, 'VPN 접속 불가');
  // 등록 시각은 글자가 아니라 엑셀 날짜로 들어가야 정렬·필터가 된다(QA DLV2-011).
  assert.ok(list.getRow(2).getCell(11).value instanceof Date);
  assert.equal(wb.getWorksheet('요약').getRow(4).getCell(9).value, '평균 처리 시간(분)');
  // 실제 내려받기에는 견본 표시가 붙지 않는다(견본 표시는 report-sample.cjs의 sample=true에서만).
  assert.ok(!String(wb.getWorksheet('요약').getRow(1).getCell(1).value).includes('견본'));
});

test('sample monthly workbook is marked as fictitious and keeps the real layout', async () => {
  const ExcelJS = require('exceljs');
  const { summarize, buildWorkbook } = require('../dist/reports');
  const summary = summarize([
    {
      customer_name: '가상고객',
      created: 2,
      resolved: 1,
      closed: 1,
      auto_closed: 0,
      resolve_met: 1,
    },
  ]);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(
    await buildWorkbook({
      workspace: '예시',
      month: '2026-11',
      summary,
      details: [],
      sample: true,
    }),
  );
  const s = wb.getWorksheet('요약');
  assert.ok(String(s.getRow(1).getCell(1).value).includes('견본(가상 데이터)'));
  assert.ok(String(s.getRow(3).getCell(1).value).startsWith('이 파일은 가상 데이터로 만든 견본'));
  // 견본 안내 한 줄만큼 머리글이 내려가고, 시트 이름·열은 실제 파일과 같다.
  assert.equal(s.getRow(5).getCell(9).value, '평균 처리 시간(분)');
  assert.deepEqual(
    wb.worksheets.map((w) => w.name),
    ['요약', '요청 목록'],
  );
  assert.equal(s.getRow(6).getCell(6).value, 100);
});

test('ops stats count this workspace only and judge in-use and export months', async () => {
  const {
    collectOpsStats,
    hasThreeConsecutive,
    opsStatsGate,
    STATS_PURPOSE_FROM,
  } = require('../dist/ops-stats');
  const month = new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Seoul' }).slice(0, 7);
  // 앱 계정 + 워크스페이스 지정이면 행 수준 보안 때문에 이 업체 한 줄만 보여야 한다.
  const rows = await db.snapshot((c) => collectOpsStats(c), ws);
  assert.equal(rows.length, 1);
  const r = rows[0];
  assert.equal(r.code, prefix.replace('_', '-'));
  assert.equal(r.requests, 3);
  assert.equal(r.days_to_first_request, 0);
  // 30일 요청 3건(<5)이지만 고객 확인 완료 1건이 있어 실사용으로 본다.
  assert.equal(r.closed_30d, 1);
  assert.equal(r.in_use, true);
  assert.deepEqual(r.active, { 7: true, 14: true, 30: true });
  // 바로 앞 테스트의 엑셀 내보내기(REPORT_EXPORT 성공)가 이번 달로 잡힌다.
  assert.deepEqual(r.export_months, [month]);
  assert.equal(r.export_3_months, false);
  assert.equal((await db.snapshot((c) => collectOpsStats(c, [r.code]), ws)).length, 0);
  // --only: 지정한 코드만 남긴다(다른 코드를 지정하면 이 업체도 빠진다).
  assert.equal((await db.snapshot((c) => collectOpsStats(c, [], [r.code]), ws)).length, 1);
  assert.equal((await db.snapshot((c) => collectOpsStats(c, [], ['other-code']), ws)).length, 0);
  // 방침 시행일 전에는 --only 없이 실행할 수 없고, 시행일 당일부터는 막지 않는다.
  assert.match(opsStatsGate('2026-12-08', []), /--only/);
  assert.equal(opsStatsGate('2026-12-08', ['sample-test']), null);
  assert.equal(opsStatsGate(STATS_PURPOSE_FROM, []), null);
  // 해를 넘기는 연속도 인정하고, 한 달이라도 비면 연속이 아니다.
  assert.equal(hasThreeConsecutive(['2026-11', '2026-12', '2027-01']), true);
  assert.equal(hasThreeConsecutive(['2026-09', '2026-10', '2026-12']), false);
});

test('resolved requests close automatically after the confirmation period', async () => {
  const { Requests, AUTO_CLOSE_DAYS } = require('../dist/requests');
  const scope = (await get(u1, 'requests/portal').expect(200)).body.scopes[0];
  // 처리 완료까지 진행한 요청 하나를 만들고, 처리 완료 시각을 days일 전으로 옮긴다(기다리는 대신).
  const resolvedRequest = async (title, days) => {
    const id = (
      await post(u1, 'requests/portal', {
        title,
        body: '본문',
        category: 'REQUEST',
        priority: 'LOW',
        corporationId: String(scope.corporation_id),
        departmentId: String(scope.department_id),
      }).expect(201)
    ).body.id;
    let v = (await get(engineer, 'requests/desk/' + id).expect(200)).body.item.version;
    await post(engineer, 'requests/desk/' + id, { version: v, action: 'START' }).expect(201);
    v = (await get(engineer, 'requests/desk/' + id).expect(200)).body.item.version;
    await post(engineer, 'requests/desk/' + id, { version: v, action: 'RESOLVE' }).expect(201);
    await db.query(
      'UPDATE app.service_requests SET resolved_at=now()-make_interval(days=>$2) WHERE id=$1',
      [id, days],
      ws,
    );
    return id;
  };
  const old = await resolvedRequest('자동 완료 대상', AUTO_CLOSE_DAYS + 1);
  const recent = await resolvedRequest('아직 확인 기간', AUTO_CLOSE_DAYS - 1);
  // 확인 대기 화면에는 자동 완료 예정 시각이 함께 온다.
  const waiting = (await get(u1, 'requests/portal/' + recent).expect(200)).body.item;
  assert.ok(waiting.auto_close_at);
  const before = (await get(u1, 'requests/portal/' + old).expect(200)).body.item;
  await post(engineer, 'notifications/read', { ids: [] }).expect(201);
  await post(u1, 'notifications/read', { ids: [] }).expect(201);

  assert.ok((await app.get(Requests).autoClose()) >= 1);
  const closed = (await get(u1, 'requests/portal/' + old).expect(200)).body;
  assert.equal(closed.item.status, 'CLOSED');
  assert.equal(closed.item.auto_closed, true);
  assert.equal(closed.item.auto_close_at, null);
  // 이력에는 작성자 대신 '자동 처리'로 상태 변경과 안내 문구가 고객에게도 보인다.
  const auto = closed.events.filter((e) => e.actor_name === '자동 처리');
  assert.ok(auto.some((e) => e.kind === 'STATUS' && e.to_value === 'CLOSED'));
  assert.ok(auto.some((e) => e.kind === 'COMMENT' && e.body.includes('자동으로 완료')));
  // 확인 기간이 남은 요청은 그대로다.
  assert.equal(
    (await get(u1, 'requests/portal/' + recent).expect(200)).body.item.status,
    'RESOLVED',
  );
  // 요청자와 담당자에게 앱 안 알림이 간다.
  for (const who of [u1, engineer]) {
    const n = (await who.agent.get('/api/notifications').expect(200)).body;
    assert.ok(n.items.some((x) => x.message.includes('자동으로 완료')));
  }
  // 자동 완료된 뒤 고객이 예전 화면에서 확인을 눌러도 거절된다(이미 종료).
  await post(u1, `requests/portal/${old}/confirm`, { version: before.version }).expect(409);
  // 리포트는 고객 확인 완료와 자동 완료를 따로 센다(처리 완료 시각이 속한 달 기준).
  const month = new Date(Date.now() - (AUTO_CLOSE_DAYS + 1) * 864e5)
    .toLocaleString('sv-SE', { timeZone: 'Asia/Seoul' })
    .slice(0, 7);
  const row = (await get(admin, 'reports/monthly?month=' + month).expect(200)).body.rows.find(
    (x) => x.customer_name === prefix,
  );
  assert.ok(row.auto_closed >= 1);
});

test('attachments respect department scope, internal flag and safe download headers', async () => {
  const scope = (await get(u1, 'requests/portal').expect(200)).body.scopes[0];
  const id = (
    await post(u1, 'requests/portal', {
      title: '첨부 확인',
      body: '화면 캡처를 첨부합니다.',
      category: 'INCIDENT',
      priority: 'NORMAL',
      corporationId: String(scope.corporation_id),
      departmentId: String(scope.department_id),
    }).expect(201)
  ).body.id;
  // 파일 업로드(multipart). post 도우미는 JSON용이라 같은 머리글로 직접 보낸다.
  const upload = (who, url, file, name, type, fields = {}) => {
    let r = who.agent
      .post('/api/' + url)
      .set('Origin', settings.origin)
      .set('X-CSRF-Token', who.csrf)
      .set('X-Menu-ID', who.menu);
    for (const [k, v] of Object.entries(fields)) r = r.field(k, v);
    return r.attach('file', file, { filename: name, contentType: type });
  };
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  await upload(u1, `requests/portal/${id}/attachments`, png, '화면 캡처.png', 'image/png').expect(
    201,
  );
  // 다른 부서 고객은 올리지도 보지도 못한다.
  await upload(u2, `requests/portal/${id}/attachments`, png, 'x.png', 'image/png').expect(404);
  // 실행 파일은 거절하고, 10MB를 넘으면 한국어로 거절한다.
  await upload(
    u1,
    `requests/portal/${id}/attachments`,
    png,
    'run.exe',
    'application/octet-stream',
  ).expect(400);
  const big = await upload(
    u1,
    `requests/portal/${id}/attachments`,
    Buffer.alloc(10 * 1024 * 1024 + 1),
    'big.bin',
    'application/octet-stream',
  ).expect(413);
  assert.match(big.body.message, /10MB/);
  // 업체 담당자: 내부용 1개, 공개 1개.
  await upload(
    engineer,
    `requests/desk/${id}/attachments`,
    Buffer.from('memo'),
    'memo.txt',
    'text/plain',
    {
      internal: 'true',
    },
  ).expect(201);
  await upload(
    engineer,
    `requests/desk/${id}/attachments`,
    Buffer.from('%PDF-1.4'),
    '결과 보고.pdf',
    'application/pdf',
  ).expect(201);
  const customer = (await get(u1, 'requests/portal/' + id).expect(200)).body;
  const desk = (await get(engineer, 'requests/desk/' + id).expect(200)).body;
  assert.deepEqual(
    customer.attachments.map((f) => f.file_name),
    ['화면 캡처.png', '결과 보고.pdf'],
  );
  assert.equal(desk.attachments.length, 3);
  assert.ok(customer.events.some((e) => e.kind === 'ATTACH' && e.body === '화면 캡처.png'));
  assert.ok(!customer.events.some((e) => e.body === 'memo.txt'), 'internal attach event hidden');
  const [shot, pdf] = customer.attachments;
  const memo = desk.attachments.find((f) => f.internal);
  // 이미지만 화면 표시(inline), 나머지는 파일 저장(attachment)·일반 형식으로 내려준다.
  const img = await get(u1, `requests/portal/${id}/attachments/${shot.id}`)
    .buffer(true)
    .expect(200);
  assert.equal(img.headers['content-type'], 'image/png');
  assert.match(img.headers['content-disposition'], /^inline; filename\*=UTF-8''/);
  assert.ok(Buffer.from(img.body).equals(png));
  const doc = await get(u1, `requests/portal/${id}/attachments/${pdf.id}`).buffer(true).expect(200);
  assert.equal(doc.headers['content-type'], 'application/octet-stream');
  assert.ok(doc.headers['content-disposition'].startsWith('attachment; '));
  assert.ok(doc.headers['content-disposition'].includes(encodeURIComponent('결과 보고.pdf')));
  // 고객은 내부용 파일을, 다른 부서 고객과 다른 업체는 어떤 파일도 받을 수 없다.
  await get(u1, `requests/portal/${id}/attachments/${memo.id}`).expect(404);
  await get(u2, `requests/portal/${id}/attachments/${shot.id}`).expect(404);
  await get(engineer, `requests/desk/${id}/attachments/${memo.id}`).expect(200);
  await get(platformAdmin, `requests/desk/${id}/attachments/${shot.id}`).expect(404);
});

test('a mistaken resolve can be undone with a reason visible to the customer', async () => {
  const scope = (await get(u1, 'requests/portal').expect(200)).body.scopes[0];
  const id = (
    await post(u1, 'requests/portal', {
      title: '완료 취소 확인',
      body: '본문',
      category: 'REQUEST',
      priority: 'LOW',
      corporationId: String(scope.corporation_id),
      departmentId: String(scope.department_id),
    }).expect(201)
  ).body.id;
  const v = async () => (await get(engineer, 'requests/desk/' + id).expect(200)).body.item.version;
  await post(engineer, 'requests/desk/' + id, { version: await v(), action: 'START' }).expect(201);
  await post(engineer, 'requests/desk/' + id, { version: await v(), action: 'RESOLVE' }).expect(
    201,
  );
  // 사유 없이는 되돌릴 수 없고, 담당자가 아닌 엔지니어는 되돌릴 수 없다.
  await post(engineer, 'requests/desk/' + id, { version: await v(), action: 'UNRESOLVE' }).expect(
    400,
  );
  await post(engineer2, 'requests/desk/' + id, {
    version: await v(),
    action: 'UNRESOLVE',
    comment: '제가 할게요',
  }).expect(403);
  await post(engineer, 'requests/desk/' + id, {
    version: await v(),
    action: 'UNRESOLVE',
    comment: '확인해 보니 아직 덜 끝났습니다',
  }).expect(201);
  const seen = (await get(u1, 'requests/portal/' + id).expect(200)).body;
  assert.equal(seen.item.status, 'IN_PROGRESS');
  assert.ok(seen.events.some((e) => e.body === '완료 취소 사유: 확인해 보니 아직 덜 끝났습니다'));
  const n = (await u1.agent.get('/api/notifications').expect(200)).body;
  assert.ok(n.items.some((x) => x.message.includes('처리 완료가 취소')));
});
