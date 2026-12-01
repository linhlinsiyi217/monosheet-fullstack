'use strict';
/**
 * MonoSheet 本地端到端自测
 * 启动服务后运行： npm run test:e2e
 * 覆盖：健康检查 / 验证码 / 注册 / 登录 / 会话 / 空白工作台 /
 *       新建 / 编辑保存 / 分享码 / 权限边界 / QQ 申请审核 / 图片上传 / 昵称。
 * 说明：本地为 file 模式（不发真实邮件、验证码在 send-code 响应中回传），
 *       线上为 supabase 模式（真实 QQ 邮件 + 数据库 + Storage 签名直传）。
 */
const BASE = process.env.BASE_URL || 'http://localhost:3000';

function rand(n = 4) { return String(Math.floor(Math.random() * Math.pow(10, n))).padStart(n, '0'); }
function shortQQ() { return String(Date.now()).slice(-8) + rand(3); } // 11 位纯数字

async function call(path, { method = 'GET', token, body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  const resp = await fetch(BASE + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  let data = {};
  try { data = await resp.json(); } catch (e) {}
  return { status: resp.status, data };
}
function ok(cond, msg) {
  if (!cond) throw new Error('✗ ' + msg);
  console.log('  ✓ ' + msg);
}
function eq(a, b, msg) { ok(JSON.stringify(a) === JSON.stringify(b), msg + ' (得到 ' + JSON.stringify(a) + ')'); }

const ownerQQ = shortQQ();
const visitorQQ = shortQQ();
const ownerEmail = ownerQQ + '@qq.com';
const visitorEmail = visitorQQ + '@qq.com';
const PASSWORD = 'test123456';

async function register(email, nick) {
  const s = await call('/api/auth/send-code', { method: 'POST', body: { email } });
  ok(s.status === 200 && s.data.devMode && /^\d{6}$/.test(s.data.devCode || ''), '发送验证码返回 6 位码（' + email + '）');
  const r = await call('/api/auth/register', {
    method: 'POST',
    body: { email, code: s.data.devCode, password: PASSWORD, nick }
  });
  ok(r.status === 200 && r.data.token, '注册成功并返回 JWT（' + email + '）');
  return r.data;
}

async function main() {
  console.log('\n=== 1. 服务与模式 ===');
  const h = await call('/api/health');
  ok(h.status === 200 && h.data.ok, '健康检查通过');
  console.log('     mode =', h.data.mode, '| smtpConfigured =', h.data.smtpConfigured);

  console.log('\n=== 2. 注册 / 登录 / 空白工作台 ===');
  const owner = await register(ownerEmail, '表格主人');
  eq(owner.user.email, ownerEmail, '注册返回用户信息');
  const me = await call('/api/auth/me', { token: owner.token });
  ok(me.status === 200 && me.data.user.nick === '表格主人', 'JWT 可恢复会话');
  const empty = await call('/api/docs', { token: owner.token });
  eq(empty.data.docs, [], '新注册用户工作台默认空白');

  console.log('\n=== 3. 新建 / 编辑保存 / 刷新不丢失 ===');
  const sheetId = 's-' + Date.now();
  const newDoc = {
    title: '我的 AI 写词库',
    activeSheetId: sheetId,
    sheets: [{
      id: sheetId, name: '工作表1',
      columns: ['序号', '关键词预览', '关键词', '类型'],
      rows: [{ id: 'r-1', cells: ['1', { type: 'img', src: 'https://cdn.example.com/a.png' }, 'masterpiece, 1girl', '单女'] }]
    }],
    defaultVisitorPerm: 'view_no_copy', requireQQApply: true, enableWatermark: true,
    admins: [], qqRequests: []
  };
  const created = await call('/api/docs', { method: 'POST', token: owner.token, body: newDoc });
  ok(created.status === 200 && created.data.doc.id && created.data.doc.shareCode, '新建表格成功并生成分享码');
  const docId = created.data.doc.id;
  const shareCode = created.data.doc.shareCode;
  ok(/^[A-Z0-9]{8}$/.test(shareCode), '分享码为 8 位短码：' + shareCode);
  eq(created.data.doc.ownerEmail, ownerEmail, '主人字段由服务端强制写入');

  // 模拟前端编辑：改标签、插图 URL、新增一行
  const edited = JSON.parse(JSON.stringify(created.data.doc));
  edited.title = '改过标题的词库';
  edited.sheets[0].rows[0].cells[3] = '单女色色';
  edited.sheets[0].rows[0].cells[1] = { type: 'img', src: 'https://cdn.example.com/big-image.png' };
  edited.sheets[0].rows.push({ id: 'r-2', cells: ['2', '', 'soft lighting', 'NovelAI'] });
  const put = await call('/api/docs/' + docId, { method: 'PUT', token: owner.token, body: edited });
  ok(put.status === 200, '保存编辑成功');
  const reloaded = await call('/api/docs', { token: owner.token });
  const saved = reloaded.data.docs.find(d => d.id === docId);
  ok(saved && saved.title === '改过标题的词库', '刷新后标题不丢失');
  eq(saved.sheets[0].rows[0].cells[3], '单女色色', '刷新后 AI 写词标签不丢失');
  eq(saved.sheets[0].rows[0].cells[1].src, 'https://cdn.example.com/big-image.png', '刷新后图片 URL 不丢失');
  eq(saved.sheets[0].rows.length, 2, '刷新后新增行不丢失');

  console.log('\n=== 4. 鉴权与分享码权限边界 ===');
  const noToken = await call('/api/docs');
  eq(noToken.status, 401, '无 Token 访问 /api/docs 被拒绝');
  const byCode = await call('/api/docs/' + shareCode, { token: owner.token });
  ok(byCode.status === 200 && byCode.data.role === 'owner', '主人用分享码可打开');

  const visitor = await register(visitorEmail, '访客用户');
  const gated = await call('/api/docs/' + shareCode, { token: visitor.token });
  ok(gated.status === 200 && gated.data.role === 'visitor_unapproved', '未审核访客被拦截');
  eq(gated.data.doc.sheets, [], '未审核访客看不到表格内容（防越权）');
  eq(gated.data.doc.qqRequests, [], '未审核访客看不到申请人信息');
  const forbidden = await call('/api/docs/' + docId, { method: 'PUT', token: visitor.token, body: { title: '篡改' } });
  eq(forbidden.status, 403, '未审核访客无法修改表格');

  console.log('\n=== 5. QQ 申请与主人审核 ===');
  const badApply = await call('/api/docs/' + docId + '/apply', { method: 'POST', body: { qq: 'abc' } });
  eq(badApply.status, 400, '非法 QQ 号申请被拒绝');
  const applied = await call('/api/docs/' + docId + '/apply', {
    method: 'POST', body: { qq: visitorQQ, note: '想看词库' }
  });
  ok(applied.status === 200 && applied.data.ok, '提交 QQ 查看申请成功');
  const ownerView = await call('/api/docs/' + docId, { token: owner.token });
  const req = (ownerView.data.doc.qqRequests || []).find(r => r.qq === visitorQQ);
  ok(req && req.status === 'pending', '主人看到待审核申请');
  const nonOwnerReview = await call('/api/docs/' + docId + '/requests/' + req.id, {
    method: 'POST', token: visitor.token, body: { act: 'approve_copy' }
  });
  eq(nonOwnerReview.status, 403, '非主人不能审核');
  const reviewed = await call('/api/docs/' + docId + '/requests/' + req.id, {
    method: 'POST', token: owner.token, body: { act: 'approve_copy' }
  });
  ok(reviewed.status === 200, '主人审核通过（可复制）');
  const afterReview = await call('/api/docs/' + shareCode, { token: visitor.token });
  eq(afterReview.data.role, 'visitor_copy', '访客刷新后获得可复制权限');
  ok(afterReview.data.doc.sheets[0].rows.length === 2, '审核通过后访客能看到表格内容');
  const visitorList = await call('/api/docs', { token: visitor.token });
  ok(visitorList.data.docs.some(d => d.id === docId), '审核通过后文档出现在访客工作台');

  console.log('\n=== 6. 管理员设置与权限隔离 ===');
  const withAdmin = JSON.parse(JSON.stringify(reviewed.data.doc));
  withAdmin.admins.push({ id: 'adm-test', qq: visitorQQ, name: '测试管理员' });
  const admPut = await call('/api/docs/' + docId, { method: 'PUT', token: owner.token, body: withAdmin });
  ok(admPut.status === 200 && admPut.data.doc.admins.length === 1, '主人任命管理员成功');
  const adminEdit = JSON.parse(JSON.stringify(admPut.data.doc));
  adminEdit.sheets[0].rows[0].cells[2] = '管理员改的关键词';
  adminEdit.requireQQApply = false;          // 管理员不应能改分享权限
  adminEdit.admins = [];                      // 管理员不应能清空管理员列表
  const adminPut = await call('/api/docs/' + docId, { method: 'PUT', token: visitor.token, body: adminEdit });
  ok(adminPut.status === 200, '管理员可以修改表格内容');
  eq(adminPut.data.doc.sheets[0].rows[0].cells[2], '管理员改的关键词', '管理员内容修改已保存');
  eq(adminPut.data.doc.requireQQApply, true, '管理员无法关闭 QQ 申请审核');
  eq(adminPut.data.doc.admins.length, 1, '管理员无法篡改管理员列表');

  console.log('\n=== 7. 图片上传 / 昵称 / 重新登录 ===');
  const sign = await call('/api/uploads/sign', { method: 'POST', token: owner.token, body: { name: 'photo.png' } });
  ok(sign.status === 200 && sign.data.mode === 'dev', '获取上传凭证（本地开发回退）');
  const devUp = await call('/api/uploads/dev', {
    method: 'POST', token: owner.token,
    body: { dataUrl: 'data:image/png;base64,iVBORw0KGgo=' }
  });
  ok(devUp.status === 200 && /^data:image\//.test(devUp.data.url || ''), '本地上传返回可用图片 URL');
  const nick = await call('/api/users/me', { method: 'PATCH', token: owner.token, body: { nick: '墨白主人' } });
  ok(nick.status === 200 && nick.data.user.nick === '墨白主人', '昵称修改成功');
  const meAgain = await call('/api/auth/me', { token: nick.data.token });
  eq(meAgain.data.user.nick, '墨白主人', '新 Token 携带最新昵称');
  const relogin = await call('/api/auth/login', { method: 'POST', body: { email: ownerEmail, password: PASSWORD } });
  ok(relogin.status === 200 && relogin.data.token, '重新登录成功');
  const afterRelogin = await call('/api/docs', { token: relogin.data.token });
  ok(afterRelogin.data.docs.some(d => d.id === docId), '重新登录后数据完整保留');
  const badLogin = await call('/api/auth/login', { method: 'POST', body: { email: ownerEmail, password: 'wrongpass' } });
  eq(badLogin.status, 401, '错误密码被拒绝');

  console.log('\n=== 全部通过 ===');
  console.log('已验证：注册验证码 → 空白工作台 → 新建 → 插图/标签/行保存并刷新不丢失');
  console.log('        → 分享码打开 → 未审核拦截 → QQ 申请 → 主人审核 → 访客可见');
  console.log('        → 管理员任命与权限隔离 → 图片上传 → 昵称 → 重新登录持久化\n');
}

main().catch(e => { console.error('\n' + e.message); process.exit(1); });
