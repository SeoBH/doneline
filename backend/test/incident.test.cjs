/**
 * 장애·서비스 중단 기록(027 마이그레이션)과 월간 리포트의 공공 SLA 지표 검증.
 * 새 워크스페이스에 고객사 하나와 업체 관리자·담당자 2명·고객사 사용자를 만들고,
 * 1) 기록 저장 API의 권한·입력 규칙, 2) 2026년 10월에 시각을 고정한 장애·작업 기록으로 계산한 지표가
 * 손으로 계산한 기대값(가이드 산식)과 같은지, 3) 엑셀의 SLA 시트 3개를 확인한다. _test DB에서만 실행한다.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const argon2 = require('argon2');
const crypto = require('node:crypto');
const { createApp } = require('../dist/app');
const { Db } = require('../dist/db');
const { settings } = require('../dist/config');
const prefix = 'inc_' + crypto.randomBytes(4).toString('hex');
const password = 'Incident test password 123!';
let app, db, ws, admin, engineer, engineer2, u1, other, scope;

const post = (who, url, data, menu = who.menu) =>
  who.agent
    .post('/api/' + url)
    .set('Origin', settings.origin)
    .set('X-CSRF-Token', who.csrf)
    .set('X-Menu-ID', menu)
    .send(data);
const get = (who, url, menu = who.menu) => who.agent.get('/api/' + url).set('X-Menu-ID', menu);
async function login(loginId, screen) {
  const agent = request.agent(app.getHttpServer());
  const who = { agent, csrf: (await agent.get('/api/auth/csrf').expect(200)).body.csrfToken };
  who.csrf = (await post(who, 'auth/login', { loginId, password }, '0').expect(201)).body.csrfToken;
  const nav = (await agent.get('/api/navigation').expect(200)).body;
  who.menu = nav.screens.find((s) => s.code === screen)?.menu_id;
  assert.ok(who.menu, loginId + ' must see ' + screen);
  return who;
}
// 한국 시간 '2026-10-01 10:00'을 ISO(UTC) 문자열로. 화면이 보내는 형식과 같다.
const kst = (t) => new Date(t.replace(' ', 'T') + ':00+09:00').toISOString();

before(async () => {
  if (!process.env.PGDATABASE?.endsWith('_test')) throw Error('Isolated DB required');
  app = await createApp();
  db = app.get(Db);
  db.useScriptWorkspace(await db.platformWorkspaceId());
  await db.query('DELETE FROM app.login_limits');
  const hash = await argon2.hash(password);
  ws = String(
    (await db.query('SELECT app.create_workspace($1,$2) AS id', [prefix.replace('_', '-'), prefix]))
      .rows[0].id,
  );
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
    const dept = (
      await c.query(
        "INSERT INTO app.departments(customer_id,corporation_id,code,name) VALUES($1,$2,'D1','부서1') RETURNING id",
        [customer, corp],
      )
    ).rows[0].id;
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
    const u = await add('u1', 'CUSTOMER_USER', customer);
    await c.query(
      'INSERT INTO app.user_corporations(customer_id,user_id,corporation_id) VALUES($1,$2,$3)',
      [customer, u, corp],
    );
    await c.query(
      'INSERT INTO app.user_scopes(customer_id,user_id,corporation_id,department_id) VALUES($1,$2,$3,$4)',
      [customer, u, corp, dept],
    );
  }, ws);
  // 다른 업체(워크스페이스)의 관리자: 이 업체 요청의 기록을 볼 수도 고칠 수도 없어야 한다(RLS).
  const ws2 = String(
    (
      await db.query('SELECT app.create_workspace($1,$2) AS id', [
        prefix.replace('_', '-') + '-b',
        prefix + '_b',
      ])
    ).rows[0].id,
  );
  await db.tx(async (c) => {
    const r = (await c.query("SELECT id FROM app.responsibilities WHERE code='WORKSPACE_ADMIN'"))
      .rows[0].id;
    await c.query(
      'INSERT INTO app.users(login_id,password_hash,display_name,resp_id,must_change_password) VALUES($1,$2,$3,$4,false)',
      [prefix + '_other', hash, 'other', r],
    );
  }, ws2);
  admin = await login(prefix + '_admin', 'SR_DESK');
  other = await login(prefix + '_other', 'SR_DESK');
  engineer = await login(prefix + '_engineer', 'SR_DESK');
  engineer2 = await login(prefix + '_engineer2', 'SR_DESK');
  u1 = await login(prefix + '_u1', 'SR_PORTAL');
  scope = (await get(u1, 'requests/portal').expect(200)).body.scopes[0];
});
after(async () => app?.close());

// 고객이 요청을 등록하고 ID를 돌려준다.
async function create(title, category) {
  return (
    await post(u1, 'requests/portal', {
      title,
      body: title + ' 내용',
      category,
      priority: 'NORMAL',
      corporationId: String(scope.corporation_id),
      departmentId: String(scope.department_id),
    }).expect(201)
  ).body.id;
}
const version = async (id) =>
  (await get(admin, 'requests/desk/' + id).expect(200)).body.item.version;
// 기록 저장. 빠진 항목은 '기록 없음' 값으로 채워 보낸다(화면과 같이 전체를 보냄).
async function record(who, id, values, status = 201) {
  return post(who, 'requests/desk/' + id + '/record', {
    version: await version(id),
    outage: false,
    humanError: false,
    repeatFailure: false,
    ...values,
  }).expect(status);
}

test('record API enforces category, time and permission rules', async () => {
  const inc = await create('장애 기록 규칙 확인', 'INCIDENT');
  const work = await create('작업 기록 규칙 확인', 'REQUEST');
  const q = await create('문의 기록 규칙 확인', 'QUESTION');
  const ok = { incidentGrade: 2, outage: true, startedAt: kst('2026-10-02 09:00') };
  // 고객사 사용자는 기록 API를 쓸 수 없다.
  await post(u1, 'requests/desk/' + inc + '/record', {
    version: 1,
    outage: false,
    humanError: false,
    repeatFailure: false,
  }).expect(403);
  await record(admin, q, { outage: true }, 400);
  // 작업 요청에는 장애 전용 항목을 받지 않고, 서비스 중단 작업은 시작·종료가 모두 필요하다.
  await record(admin, work, { incidentGrade: 1 }, 400);
  await record(admin, work, { humanError: true }, 400);
  await record(admin, work, { outage: true, startedAt: kst('2026-10-02 09:00') }, 400);
  await record(
    admin,
    work,
    { startedAt: kst('2026-10-02 09:00'), endedAt: kst('2026-10-02 10:00') },
    400,
  );
  // 시각 규칙: 종료만 있음, 종료≤시작, 미래, 형식 오류, 등급 범위.
  await record(admin, inc, { ...ok, startedAt: null, endedAt: kst('2026-10-02 10:00') }, 400);
  await record(admin, inc, { ...ok, endedAt: kst('2026-10-02 09:00') }, 400);
  await record(admin, inc, { ...ok, endedAt: new Date(Date.now() + 3600e3).toISOString() }, 400);
  await record(admin, inc, { ...ok, startedAt: '2026-10-02 09:00' }, 400);
  await record(admin, inc, { ...ok, incidentGrade: 5 }, 400);
  // 경계값: 시작=종료는 거절, 시작과 종료가 366일 넘게 떨어지면 거절(2025-10-01 08:00 ~ 2026-10-02 10:00).
  await record(admin, inc, { ...ok, endedAt: ok.startedAt }, 400);
  await record(
    admin,
    inc,
    { ...ok, startedAt: kst('2025-10-01 08:00'), endedAt: kst('2026-10-02 10:00') },
    400,
  );
  // 미래 시각: PC 시계 차이로 5분까지는 받고, 그보다 뒤는 거절한다(다른 요청에서 확인).
  const soon = await create('미래 시각 경계 확인', 'INCIDENT');
  const hourAgo = new Date(Date.now() - 3600e3).toISOString();
  await record(
    admin,
    soon,
    { ...ok, startedAt: hourAgo, endedAt: new Date(Date.now() + 6 * 60e3).toISOString() },
    400,
  );
  await record(
    admin,
    soon,
    { ...ok, startedAt: hourAgo, endedAt: new Date(Date.now() + 4 * 60e3).toISOString() },
    201,
  );
  // 다른 업체 관리자는 이 요청을 찾지 못한다(상세·기록 모두 404).
  await get(other, 'requests/desk/' + inc).expect(404);
  await post(other, 'requests/desk/' + inc + '/record', {
    version: await version(inc),
    outage: false,
    humanError: false,
    repeatFailure: false,
  }).expect(404);
  // 정상 저장 → 내부 이력(RECORD)이 남고, 고객 상세에는 기록도 이력도 보이지 않는다.
  await record(admin, inc, {
    ...ok,
    endedAt: kst('2026-10-02 10:30'),
    cause: '디스크 가득 참',
    action: '로그 정리',
  });
  const d = (await get(admin, 'requests/desk/' + inc).expect(200)).body;
  assert.equal(d.record.incident_grade, 2);
  assert.equal(d.record.incident_cause, '디스크 가득 참');
  const ev = d.events.find((e) => e.kind === 'RECORD');
  assert.ok(ev.internal);
  assert.match(ev.body, /장애등급 2등급/);
  assert.match(ev.body, /2026\. 10\. 2\. 09:00/);
  const portal = (await get(u1, 'requests/portal/' + inc).expect(200)).body;
  assert.equal(portal.record, undefined);
  assert.ok(!portal.events.some((e) => e.kind === 'RECORD'));
  assert.equal(portal.item.incident_cause, undefined);
  // 같은 값으로 다시 저장하면 변경 없음, 오래된 version은 충돌.
  await record(
    admin,
    inc,
    { ...ok, endedAt: kst('2026-10-02 10:30'), cause: '디스크 가득 참', action: '로그 정리' },
    400,
  );
  await post(admin, 'requests/desk/' + inc + '/record', {
    version: 1,
    outage: false,
    humanError: false,
    repeatFailure: false,
  }).expect(409);
  // 담당자가 생기면 다른 엔지니어는 못 바꾸고, 담당자 본인과 관리자는 바꾼다.
  await post(engineer, 'requests/desk/' + inc, {
    version: await version(inc),
    action: 'START',
  }).expect(201);
  await record(engineer2, inc, { ...ok }, 403);
  await record(engineer, inc, { ...ok, humanError: true }, 201);
  // 취소된 요청에는 기록할 수 없다.
  await post(admin, 'requests/desk/' + work, {
    version: await version(work),
    action: 'CANCEL',
    comment: '중복',
  }).expect(201);
  await record(
    admin,
    work,
    { outage: true, startedAt: kst('2026-10-02 09:00'), endedAt: kst('2026-10-02 10:00') },
    400,
  );
});

test('monthly SLA metrics follow the guide formulas', async () => {
  // 시나리오(2026년 10월, 31일 = 44,640분). 이 고객사는 이 테스트 전용이지만 위 테스트의 기록 2건이 10월에 있으므로
  // 별도 고객사가 아니라 '기대값 = 위 테스트 분 + 아래 분'으로 계산하지 않도록 위 기록은 지운 뒤 시작한다.
  await db.query(
    'UPDATE app.service_requests SET incident_grade=NULL,outage=false,impact_started_at=NULL,impact_ended_at=NULL,human_error=false,repeat_failure=false,incident_cause=NULL,incident_action=NULL',
    [],
    ws,
  );
  const I1 = await create('I1 1등급 중단 150분 인적', 'INCIDENT');
  const I2 = await create('I2 2등급 중단 60분 반복', 'INCIDENT');
  const I3 = await create('I3 2등급 중단 없음 240분', 'INCIDENT');
  const I4 = await create('I4 3등급 중단 9/30~10/1 120분', 'INCIDENT');
  const I5 = await create('I5 4등급 중단 10/31~11/1 90분', 'INCIDENT');
  const I6 = await create('I6 기록 미완료', 'INCIDENT');
  const I7 = await create('I7 등급 없음 10월 복구 11월 완료', 'INCIDENT');
  const W1 = await create('W1 계획 정지 120분', 'REQUEST');
  const W2 = await create('W2 기한 지남 미처리', 'REQUEST');
  const Q1 = await create('Q1 기한 내 처리', 'QUESTION');
  await record(admin, I1, {
    incidentGrade: 1,
    outage: true,
    startedAt: kst('2026-10-01 10:00'),
    endedAt: kst('2026-10-01 12:30'),
    humanError: true,
    cause: '설정 실수',
    action: '원복',
  });
  await record(admin, I2, {
    incidentGrade: 2,
    outage: true,
    startedAt: kst('2026-10-05 09:00'),
    endedAt: kst('2026-10-05 10:00'),
    repeatFailure: true,
  });
  await record(admin, I3, {
    incidentGrade: 2,
    outage: false,
    startedAt: kst('2026-10-06 09:00'),
    endedAt: kst('2026-10-06 13:00'),
  });
  await record(admin, I4, {
    incidentGrade: 3,
    outage: true,
    startedAt: kst('2026-09-30 23:00'),
    endedAt: kst('2026-10-01 01:00'),
  });
  await record(admin, I5, {
    incidentGrade: 4,
    outage: true,
    startedAt: kst('2026-10-31 23:00'),
    endedAt: kst('2026-11-01 00:30'),
  });
  await record(admin, W1, {
    outage: true,
    startedAt: kst('2026-10-10 01:00'),
    endedAt: kst('2026-10-10 03:00'),
  });
  // 처리 기한·완료 시각은 API로 과거로 돌릴 수 없으므로 DB에서 직접 맞춘다.
  const set = (id, sql, args) =>
    db.query(`UPDATE app.service_requests SET ${sql} WHERE id=$1`, [id, ...args], ws);
  await set(I6, "status='RESOLVED',resolved_at=$2", [kst('2026-10-15 12:00')]);
  // I7: 복구는 10월인데 등급이 없고 처리 완료는 11월 → 10월 장애 조치 내역과 '기록 미완료' 건수에 함께 잡혀야 한다.
  await record(admin, I7, {
    outage: true,
    startedAt: kst('2026-10-20 09:00'),
    endedAt: kst('2026-10-20 10:00'),
  });
  await set(I7, "status='RESOLVED',resolved_at=$2", [kst('2026-11-02 09:00')]);
  await set(W1, "status='RESOLVED',due_at=$2,resolved_at=$3", [
    kst('2026-10-10 09:00'),
    kst('2026-10-11 09:00'),
  ]);
  await set(W2, 'due_at=$2', [kst('2026-10-25 18:00')]);
  await set(Q1, "status='RESOLVED',due_at=$2,resolved_at=$3", [
    kst('2026-10-20 18:00'),
    kst('2026-10-19 18:00'),
  ]);

  const oct = (await get(admin, 'reports/monthly?month=2026-10').expect(200)).body.sla;
  const row = oct.rows.find((r) => r.customer_name === prefix);
  assert.equal(oct.monthMinutes, 44640);
  // 서비스 중단 장애: I1·I2·I4(I3은 중단 없음, I5는 11월 복구) → 3건, 150+60+120 = 330분, 평균 110분
  assert.equal(row.outage_count, 3);
  assert.equal(row.outage_minutes, 330);
  assert.equal(row.avgOutage, 110);
  // 허용시간 초과: I1(150>120), I3(240>180, 중단 없어도 대상) → 2건
  assert.equal(row.over_limit, 2);
  assert.equal(row.human_error, 1);
  assert.equal(row.repeat_failure, 1);
  assert.deepEqual([row.g1, row.g2, row.g3, row.g4], [150, 60, 120, 0]);
  assert.equal(row.planned_minutes, 120);
  // 가용률 = (44,640 − 120 − 등급 분) ÷ (44,640 − 120) × 100, 소수 넷째 자리까지 남기고 내림(파이썬으로 따로 계산한 값)
  assert.deepEqual(row.availability, [99.663, 99.8652, 99.7304, 100]);
  // 요청 적기 처리율: Q1 기한 내, W1 기한 초과, W2 기한 지남 미처리 → 1/3 = 33.3%
  assert.equal(row.ontime_total, 3);
  assert.equal(row.ontimeRate, 33.3);
  // 기록 미완료: I6(10월 처리 완료, 기록 없음) + I7(10월 복구, 등급 없음) → 2건
  assert.equal(row.incomplete, 2);
  // 11월: I5(4등급 90분)만. 30일 = 43,200분 → (43,200 − 90) ÷ 43,200 = 99.7916%
  const nov = (await get(admin, 'reports/monthly?month=2026-11').expect(200)).body.sla;
  const n = nov.rows.find((r) => r.customer_name === prefix);
  assert.deepEqual([n.outage_count, n.g4, n.availability[3]], [1, 90, 99.7916]);

  // 엑셀: SLA 시트 3개와 장애 조치 내역(10월 복구 4건 + 기록 미완료 2건), 서비스 중단 작업(W1).
  const ExcelJS = require('exceljs');
  const file = await get(admin, 'reports/monthly.xlsx?month=2026-10')
    .buffer(true)
    .parse((res, cb) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    })
    .expect(200);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(file.body);
  assert.deepEqual(
    wb.worksheets.map((w) => w.name),
    ['요약', '요청 목록', 'SLA 지표', '장애 조치 내역', '서비스 중단 작업'],
  );
  const sla = wb.getWorksheet('SLA 지표');
  const line = sla.getRow(6).values.slice(1);
  assert.equal(line[0], prefix);
  assert.deepEqual(
    line.slice(1, 17),
    [3, 110, 2, 1, 1, 150, 60, 120, 0, 120, 99.663, 99.8652, 99.7304, 100, 33.3, 2],
  );
  const inc = wb.getWorksheet('장애 조치 내역');
  const incRows = inc.getSheetValues().slice(2).filter(Boolean);
  assert.equal(incRows.length, 6);
  const first = incRows.find((r) => String(r[5]).startsWith('I4'));
  // 발생일시는 엑셀 날짜(한국 시각이 보이도록 9시간 옮긴 값)로 들어간다.
  assert.ok(first[1] instanceof Date);
  assert.equal(first[1].toISOString(), '2026-09-30T23:00:00.000Z');
  assert.deepEqual([first[6], first[7], first[8], first[9]], ['3등급', '예', 120, '아니요']);
  const i1 = incRows.find((r) => String(r[5]).startsWith('I1'));
  assert.deepEqual([i1[9], i1[10], i1[11], i1[12]], ['예', '설정 실수', '원복', '예']);
  const i6 = incRows.find((r) => String(r[5]).startsWith('I6'));
  assert.match(i6[15], /기록 미완료/);
  const i7 = incRows.find((r) => String(r[5]).startsWith('I7'));
  assert.match(i7[15], /기록 미완료/);
  const work = wb.getWorksheet('서비스 중단 작업').getSheetValues().slice(2).filter(Boolean);
  assert.equal(work.length, 1);
  assert.equal(work[0][6], 120);
});
