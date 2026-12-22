import { AuthorizationError, CimdFetchError, OAuthProvider } from '@cloudflare/workers-oauth-provider';
import { LedgerError, verifyOwner } from './ledger.mjs';
import { mcpHandler } from './mcp.mjs';

const SCOPE = 'ledger:add';
const CLAUDE_CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
const FIREBASE_VERSION = '12.12.1'; // 가계부 앱과 같은 버전
const DAY = 86400;

const escapeHtml = v => String(v).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const jsLiteral = v => JSON.stringify(v).replace(/</g, '\\u003c');

function page(body, headers = new Headers(), status = 200) {
    headers.set('Content-Type', 'text/html; charset=utf-8');
    headers.set('Cache-Control', 'no-store');
    return new Response(`<!doctype html><html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>가계부 연결</title><style>body{font:16px/1.6 system-ui,sans-serif;max-width:420px;margin:12vh auto;padding:0 20px;color:#203330}
button{width:100%;min-height:48px;margin-top:10px;border:0;border-radius:12px;font:inherit;font-weight:700;background:#087f72;color:#fff}
button[value=deny]{background:#eef2ef;color:#657570}#msg{color:#c44e48}</style>${body}</html>`, { status, headers });
}
const errorPage = (message, status = 400) => page(`<h1>연결하지 못했습니다</h1><p>${escapeHtml(message)}</p><p>claude.ai에서 연결을 다시 시작해 주세요.</p>`, undefined, status);

function loginPage(env, details, consent) {
    const config = { apiKey: env.FIREBASE_API_KEY, authDomain: env.FIREBASE_AUTH_DOMAIN, projectId: env.FIREBASE_PROJECT_ID };
    return page(`<h1>가계부에 연결할까요?</h1>
<p><strong>${escapeHtml(details.clientDomain || details.clientName)}</strong>에 가계부 <strong>내역 추가</strong>와 <strong>예산구분 이름 조회</strong>를 허용합니다. 기존 내역은 수정하거나 삭제하지 않습니다.</p>
<p>연결 정보는 <strong>${escapeHtml(details.redirectHost)}</strong>(으)로 전달됩니다.</p>
<form method="post" id="form"><input type="hidden" name="handle" value="${escapeHtml(consent.handle)}"><input type="hidden" name="refreshToken">
<button type="button" id="login" disabled>Google 로그인하고 허용</button><button name="decision" value="deny">거부</button></form><p id="msg" role="alert"></p>
<script type="module">
const msg = document.getElementById('msg'), button = document.getElementById('login'), form = document.getElementById('form');
try {
  const [{ initializeApp }, { initializeAuth, inMemoryPersistence, browserPopupRedirectResolver, GoogleAuthProvider, signInWithPopup }] = await Promise.all([
    import('https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}/firebase-app.js'), import('https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}/firebase-auth.js')]);
  const auth = initializeAuth(initializeApp(${jsLiteral(config)}), { persistence: inMemoryPersistence, popupRedirectResolver: browserPopupRedirectResolver });
  button.disabled = false;
  button.onclick = async () => {
    button.disabled = true; msg.textContent = '';
    try {
      const { user } = await signInWithPopup(auth, new GoogleAuthProvider());
      form.refreshToken.value = user.refreshToken; form.submit();
    } catch (e) {
      msg.textContent = e.code === 'auth/unauthorized-domain' ? 'Firebase 콘솔의 승인된 도메인에 ' + location.hostname + ' 을(를) 추가해 주세요.' : '로그인하지 못했습니다. (' + (e.code || '오류') + ')';
      button.disabled = false;
    }
  };
} catch { msg.textContent = 'Google 로그인을 불러오지 못했습니다. 새로고침해 주세요.'; }
</script>`, consent.headers);
}

async function authorize(request, env) {
    const oauth = env.OAUTH_PROVIDER;
    try {
        if (request.method === 'GET') {
            const authRequest = await oauth.parseAuthRequest(request);
            if (authRequest.redirectUri !== CLAUDE_CALLBACK) return errorPage('claude.ai에서 시작한 연결만 허용합니다.', 403);
            const details = await oauth.describeConsent(authRequest);
            return loginPage(env, details, await oauth.beginConsent(authRequest));
        }
        if (request.method !== 'POST') return new Response(null, { status: 405 });
        const form = await request.formData();
        const handle = String(form.get('handle') || '');
        if (form.get('decision') === 'deny') {
            const denied = await oauth.denyConsent(request, handle);
            return new Response(null, { status: 302, headers: denied.headers });
        }
        const approved = await oauth.approveConsent(request, handle, { scope: [SCOPE] });
        const owner = await verifyOwner(env, String(form.get('refreshToken') || ''));
        const { redirectTo } = await oauth.completeAuthorization({
            request: approved.request, userId: owner.uid, metadata: {}, scope: approved.request.scope, props: owner
        });
        approved.headers.set('Location', redirectTo);
        return new Response(null, { status: 302, headers: approved.headers });
    } catch (error) {
        if (error instanceof LedgerError) return errorPage(error.message, 403);
        if (error instanceof AuthorizationError && error.redirectTo?.startsWith(CLAUDE_CALLBACK + '?')) return Response.redirect(error.redirectTo, 302);
        if (error instanceof AuthorizationError || error instanceof CimdFetchError) return errorPage('연결 요청이 올바르지 않거나 만료되었습니다.');
        throw error;
    }
}

// 배포 주소는 배포해야 정해지므로, 요청이 들어온 주소로 OAuth 설정을 만든다.
const providers = new Map();
function providerFor(origin) {
    if (!providers.has(origin)) providers.set(origin, new OAuthProvider({
        apiRoute: '/mcp',
        apiHandler: mcpHandler,
        defaultHandler: {
            fetch(request, env) {
                const { pathname } = new URL(request.url);
                if (pathname === '/authorize') return authorize(request, env);
                if (pathname === '/') return page('<h1>가계부 연결 서버</h1><p>claude.ai 커스텀 연결에 이 주소 뒤에 <code>/mcp</code>를 붙여 등록하세요.</p>');
                return new Response('Not found', { status: 404 });
            }
        },
        authorizeEndpoint: '/authorize',
        tokenEndpoint: '/oauth/token',
        scopesSupported: [SCOPE, 'offline_access'],
        requiredScopes: [SCOPE],
        resourceMetadata: { resource: `${origin}/mcp`, authorization_servers: [origin] },
        clientIdMetadataDocumentEnabled: true,
        refreshTokenIdleTTL: 180 * DAY
    }));
    return providers.get(origin);
}

export default {
    fetch(request, env, ctx) { return providerFor(new URL(request.url).origin).fetch(request, env, ctx); }
};
