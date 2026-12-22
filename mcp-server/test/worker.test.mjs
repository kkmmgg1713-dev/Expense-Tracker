// 실제 Workers 런타임(miniflare)에서 OAuth 로그인 → 도구 호출까지 확인한다. 외부 서비스는 모두 가짜다.
// FIRESTORE_EMULATOR=http://127.0.0.1:8080 을 주면 가짜 Firestore 대신 에뮬레이터를 쓴다.
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Miniflare, Response, convertV4MiniflareOptions } from 'miniflare';
import { currentMonthKst } from '../src/ledger.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const EMULATOR = process.env.FIRESTORE_EMULATOR;
const ORIGIN = 'https://ledger.example.com', CLIENT = 'https://claude.ai/test-client.json', CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
const DOC = 'projects/demo-ledger/databases/(default)/documents/users/owner-uid/ledger/main';
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const encode = v => typeof v === 'string' ? { stringValue: v } : typeof v === 'number' ? { integerValue: String(v) }
    : Array.isArray(v) ? { arrayValue: { values: v.map(encode) } }
    : { mapValue: { fields: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, encode(x)])) } };
const decode = v => 'stringValue' in v ? v.stringValue : 'integerValue' in v ? Number(v.integerValue) : 'timestampValue' in v ? 'ts'
    : v.arrayValue ? (v.arrayValue.values || []).map(decode)
    : Object.fromEntries(Object.entries(v.mapValue.fields || {}).map(([k, x]) => [k, decode(x)]));

const seed = () => ({
    budgets: { 2026: [{ name: '식비', amount: 500000 }, { name: '교통/차량', amount: 0 }] },
    months: { '2026-09': { income: [], personal: [], common: [], variable: [{ id: 'row-1', item: '기존', amount: 100, note: '메모', category: '식비' }] } },
    assets: [{ id: 'a1', item: '예금', amount: 5, note: '', category: '' }], recurringRules: [], recurringSkips: {}, lastViewedMonth: '2026-09'
});

let mf, out, store, conflicts, commits, email;
async function firestore(request, url) {
    const commit = url.pathname.endsWith(':commit');
    if (commit) {
        commits++;
        if (conflicts-- > 0) return json({ error: { status: 'FAILED_PRECONDITION' } }, 400);
    }
    if (EMULATOR) {
        const res = await fetch(EMULATOR + url.pathname + url.search, { method: request.method,
            headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' }, body: commit ? await request.text() : undefined });
        return new Response(await res.text(), { status: res.status });
    }
    if (!store) return json({ error: { status: 'NOT_FOUND' } }, 404);
    if (!commit) return json({ updateTime: 't', fields: store });
    const [write] = JSON.parse(await request.text()).writes;
    Object.assign(store, write.update.fields);
    for (const t of write.updateTransforms) {
        const keys = t.fieldPath.match(/`[^`]+`|[^.]+/g).map(k => k.replaceAll('`', '')), last = keys.pop();
        let at = store;
        for (const k of keys) at = (at[k] ??= { mapValue: { fields: {} } }).mapValue.fields ??= {};
        if (t.setToServerValue) at[last] = { timestampValue: 'now' };
        else at[last] = { arrayValue: { values: [...(at[last]?.arrayValue?.values || []), ...t.appendMissingElements.values] } };
    }
    return json({});
}
async function readData() {
    if (!EMULATOR) return decode(store.data);
    return decode((await (await fetch(`${EMULATOR}/v1/${DOC}`, { headers: { Authorization: 'Bearer owner' } })).json()).fields.data);
}

before(async () => {
    out = path.join(root, '.wrangler/test');
    execFileSync(process.execPath, [path.join(root, 'node_modules/wrangler/bin/wrangler.js'), 'deploy', '--dry-run', '--outdir', out], { cwd: root, stdio: 'pipe' });
    mf = new Miniflare(convertV4MiniflareOptions({
        modules: true, modulesRoot: out, scriptPath: path.join(out, 'index.js'), compatibilityDate: '2026-12-01', compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public'],
        kvNamespaces: ['OAUTH_KV'],
        bindings: { FIREBASE_PROJECT_ID: 'demo-ledger', FIREBASE_AUTH_DOMAIN: 'demo.example', FIREBASE_API_KEY: 'key', OWNER_EMAIL: 'Owner@example.com' },
        async outboundService(request) {
            const url = new URL(request.url);
            if (request.url === CLIENT) return json({ client_id: CLIENT, client_name: 'Claude', redirect_uris: [CALLBACK, 'http://localhost/callback'], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] });
            if (url.host === 'securetoken.googleapis.com') {
                const token = new URLSearchParams(await request.text()).get('refresh_token');
                return token === 'good' ? json({ id_token: 'id', user_id: 'owner-uid', refresh_token: 'good' }) : json({}, 400);
            }
            if (url.host === 'identitytoolkit.googleapis.com') return json({ users: [{ localId: 'owner-uid', email, emailVerified: true }] });
            if (url.host === 'firestore.googleapis.com') return firestore(request, url);
            return new Response('unexpected ' + request.url, { status: 599 });
        }
    }));
});
after(async () => { await mf?.dispose(); });
beforeEach(async () => {
    conflicts = 0; commits = 0; email = 'owner@example.com';
    store = { data: encode(seed()), updatedBy: encode('app') };
    if (EMULATOR) assert.equal((await fetch(`${EMULATOR}/v1/${DOC}`, { method: 'PATCH', headers: { Authorization: 'Bearer owner' }, body: JSON.stringify({ fields: store }) })).status, 200);
});

const request = (url, init = {}) => mf.dispatchFetch(url.startsWith('http') ? url : ORIGIN + url, { redirect: 'manual', ...init });
function authorizeUrl(verifier, redirect = CALLBACK) {
    return '/authorize?' + new URLSearchParams({ response_type: 'code', client_id: CLIENT, redirect_uri: redirect, scope: 'ledger:add', state: 'st',
        code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', resource: ORIGIN + '/mcp' });
}
async function submitLogin(refreshToken = 'good', withCookie = true) {
    const verifier = randomBytes(32).toString('base64url'), url = authorizeUrl(verifier);
    const res = await request(url), html = await res.text();
    assert.equal(res.status, 200, html);
    assert.match(html, /내역 추가/);
    const cookie = res.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
    const handle = html.match(/name="handle" value="([^"]+)"/)[1];
    const post = await request(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: ORIGIN, ...(withCookie ? { Cookie: cookie } : {}) },
        body: new URLSearchParams({ handle, refreshToken }).toString() });
    return { post, verifier };
}
async function login() {
    const { post, verifier } = await submitLogin();
    assert.equal(post.status, 302, await post.text());
    const location = new URL(post.headers.get('Location'));
    assert.equal(location.origin + location.pathname, CALLBACK);
    const res = await request('/oauth/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'authorization_code', code: location.searchParams.get('code'), client_id: CLIENT, redirect_uri: CALLBACK, code_verifier: verifier }).toString() });
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.ok(body.refresh_token);
    return body.access_token;
}
async function rpc(token, method, params) {
    const res = await request('/mcp', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    const text = await res.text();
    assert.equal(res.status, 200, text);
    return JSON.parse(text).result;
}
const call = (token, name, args) => rpc(token, 'tools/call', { name, arguments: args });

test('인증 없는 요청은 거부하고 로그인 위치를 알려 준다', async () => {
    const res = await request('/mcp', { method: 'POST', body: '{}' });
    assert.equal(res.status, 401);
    assert.match(res.headers.get('WWW-Authenticate'), /resource_metadata=/);
    const meta = await (await request('/.well-known/oauth-authorization-server')).json();
    assert.equal(meta.client_id_metadata_document_supported, true);
    assert.ok(meta.token_endpoint_auth_methods_supported.includes('none'));
    assert.deepEqual(meta.code_challenge_methods_supported, ['S256']);
});
test('다른 계정, 위조한 폼, claude.ai가 아닌 주소는 연결할 수 없다', async () => {
    email = 'other@example.com';
    assert.equal((await submitLogin()).post.status, 403);
    email = 'owner@example.com';
    assert.equal((await submitLogin('bad')).post.status, 403);
    assert.equal((await submitLogin('good', false)).post.status, 400);
    assert.equal((await request(authorizeUrl('v'.repeat(43), 'http://localhost/callback'))).status, 403);
});
test('내역을 추가해도 기존 데이터는 그대로다', async () => {
    const token = await login();
    assert.deepEqual((await rpc(token, 'tools/list', {})).tools.map(t => t.name).sort(), ['add_entry', 'list_categories']);
    assert.match((await call(token, 'list_categories', { month: '2026-09' })).content[0].text, /식비, 교통\/차량/);
    const result = await call(token, 'add_entry', { item: '점심 김밥', amount: 5000, category: '식비', month: '2026-09' });
    assert.ok(!result.isError, result.content[0].text);
    assert.match(result.content[0].text, /등록 완료: 2026-09 변동비 \/ 점심 김밥 5,000원/);
    const data = await readData(), added = data.months['2026-09'].variable.pop();
    assert.deepEqual(data, seed());
    assert.match(added.id, /^row-mcp-/);
    assert.deepEqual({ ...added, id: '' }, { id: '', item: '점심 김밥', amount: 5000, note: '', category: '식비' });
});
test('아직 없는 달에도 추가되고, 월을 생략하면 이번 달이다', async () => {
    const token = await login();
    await call(token, 'add_entry', { item: '커피', amount: 4500 });
    await call(token, 'add_entry', { item: '커피', amount: 4500 });
    const data = await readData(), month = currentMonthKst();
    assert.equal(data.months[month].variable.length, 2);
    delete data.months[month];
    assert.deepEqual(data, seed());
    assert.equal(currentMonthKst(Date.parse('2026-12-31T15:00:00Z')), '2027-01');
});
test('없는 예산구분이나 잘못된 금액은 쓰지 않는다', async () => {
    const token = await login();
    const bad = await call(token, 'add_entry', { item: 'x', amount: 1, category: '없는것', month: '2026-09' });
    assert.ok(bad.isError);
    assert.match(bad.content[0].text, /사용 가능: 식비/);
    for (const amount of [0, 1.5]) assert.ok((await call(token, 'add_entry', { item: 'x', amount, month: '2026-09' })).isError);
    assert.equal(commits, 0);
});
test('앱과 동시에 저장하면 다시 시도하고 한 번만 추가한다', async () => {
    const token = await login();
    conflicts = 2;
    assert.ok(!(await call(token, 'add_entry', { item: '버스', amount: 1500, month: '2026-09' })).isError);
    assert.equal(commits, 3);
    assert.equal((await readData()).months['2026-09'].variable.length, 2);
});
