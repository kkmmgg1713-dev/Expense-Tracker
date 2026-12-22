// 가계부 Firestore 접근. 이 파일에는 "읽기"와 "배열에 추가"만 있고 수정/삭제 기능은 없다.
export const SECTIONS = { income: '수입', variable: '변동비', personal: '개인 고정비', common: '공통 고정비' };
const MAX_ATTEMPTS = 4;

export class LedgerError extends Error {}

export const isValidMonth = m => /^\d{4}-(0[1-9]|1[0-2])$/.test(String(m || ''));
export function currentMonthKst(now = Date.now()) {
    return new Date(now + 9 * 3600 * 1000).toISOString().slice(0, 7);
}

const str = v => ({ stringValue: v });
const mapFields = v => v?.mapValue?.fields || {};

/** Firebase 로그인 토큰을 갱신하고, 프로젝트와 사용자 uid를 돌려준다. */
export async function refreshFirebaseToken(env, refreshToken, fetcher = fetch) {
    const base = 'https://securetoken.googleapis.com';
    const res = await fetcher(`${base}/v1/token?key=${env.FIREBASE_API_KEY}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken })
    });
    if (!res.ok) {
        await res.body?.cancel();
        throw new LedgerError(res.status < 500
            ? '가계부 로그인이 만료되었습니다. claude.ai 설정에서 이 연결을 다시 연결해 주세요.'
            : 'Google 로그인 서버가 응답하지 않습니다. 등록되지 않았으니 잠시 후 다시 시도해 주세요.');
    }
    const body = await res.json();
    return { idToken: body.id_token, uid: body.user_id, refreshToken: body.refresh_token };
}

/** 로그인한 계정이 허용된 본인인지 확인한다. OWNER_EMAIL이 없으면 아무도 통과하지 못한다. */
export async function verifyOwner(env, refreshToken, fetcher = fetch) {
    const owner = String(env.OWNER_EMAIL || '').trim().toLowerCase();
    if (!owner) throw new LedgerError('서버에 OWNER_EMAIL이 설정되지 않았습니다.');
    const session = await refreshFirebaseToken(env, refreshToken, fetcher);
    const base = 'https://identitytoolkit.googleapis.com';
    const res = await fetcher(`${base}/v1/accounts:lookup?key=${env.FIREBASE_API_KEY}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken: session.idToken })
    });
    if (!res.ok) { await res.body?.cancel(); throw new LedgerError('로그인 계정을 확인하지 못했습니다.'); }
    const user = (await res.json()).users?.[0];
    if (!user || user.localId !== session.uid || user.emailVerified !== true || String(user.email || '').toLowerCase() !== owner) {
        throw new LedgerError('이 계정은 이 가계부 연결을 사용할 수 없습니다.');
    }
    return { uid: session.uid, refreshToken: session.refreshToken };
}

function firestore(env, session, fetcher) {
    const root = `projects/${env.FIREBASE_PROJECT_ID}/databases/(default)/documents`;
    const base = 'https://firestore.googleapis.com';
    const name = `${root}/users/${session.uid}/ledger/main`;
    const headers = { Authorization: `Bearer ${session.idToken}`, 'Content-Type': 'application/json' };
    return {
        name,
        // 필요한 부분만 읽는다: 예산 이름과 해당 월
        get: month => fetcher(`${base}/v1/${name}?` + new URLSearchParams([
            ['mask.fieldPaths', 'data.budgets'], ['mask.fieldPaths', `data.months.\`${month}\``]]), { headers }),
        commit: write => fetcher(`${base}/v1/${root}:commit`, { method: 'POST', headers, body: JSON.stringify({ writes: [write] }) })
    };
}

async function readLedger(db, month) {
    const res = await db.get(month);
    if (!res.ok) {
        await res.body?.cancel();
        if (res.status === 404) throw new LedgerError('저장된 가계부가 없습니다. 가계부 앱에 먼저 로그인해 주세요.');
        if (res.status === 403) throw new LedgerError('Firestore 권한이 거부되었습니다. Firestore 규칙을 확인해 주세요.');
        throw new LedgerError(`가계부를 읽지 못했습니다(${res.status}). 등록되지 않았습니다.`);
    }
    const doc = await res.json();
    return { updateTime: doc.updateTime, data: mapFields(doc.fields?.data) };
}

/** 앱과 같은 규칙: 해당 연도 예산이 없으면 전년도 항목을 사용한다. */
function categoriesFor(data, month) {
    const names = value => (value?.arrayValue?.values || []).map(b => mapFields(b).name?.stringValue || '').filter(n => n.trim());
    if (data.budgets?.arrayValue) return names(data.budgets);
    const budgets = mapFields(data.budgets), year = Number(month.slice(0, 4));
    if (budgets[year]?.arrayValue) return names(budgets[year]);
    return names(budgets[year - 1]);
}

export async function listCategories(env, session, month, fetcher = fetch) {
    const { data } = await readLedger(firestore(env, session, fetcher), month);
    return categoriesFor(data, month);
}

export async function addEntry(env, session, entry, fetcher = fetch) {
    const { section, item, amount, month } = entry;
    if (!Object.hasOwn(SECTIONS, section)) throw new LedgerError('구분이 올바르지 않습니다.');
    if (!item?.trim()) throw new LedgerError('항목명이 비어 있습니다.');
    if (!Number.isSafeInteger(amount) || amount === 0) throw new LedgerError('금액은 0이 아닌 정수(원)여야 합니다.');
    if (!isValidMonth(month)) throw new LedgerError('월은 YYYY-MM 형식이어야 합니다.');
    // 앱의 수입 화면에는 예산구분이 없다.
    const category = section === 'income' ? '' : (entry.category || '').trim();
    const row = { id: `row-mcp-${crypto.randomUUID()}`, item: item.trim(), amount, note: (entry.note || '').trim(), category };
    const db = firestore(env, session, fetcher);

    for (let attempt = 1; ; attempt++) {
        const { data, updateTime } = await readLedger(db, month);
        const categories = categoriesFor(data, month);
        if (category && !categories.includes(category)) {
            throw new LedgerError(`등록하지 않았습니다. '${category}'는 없는 예산구분입니다. 사용 가능: ${categories.join(', ') || '없음'}`);
        }
        // appendMissingElements는 배열이 아닌 값을 덮어쓰므로, 예상과 다른 구조면 쓰지 않는다.
        const monthValue = mapFields(data.months)[month];
        const list = mapFields(monthValue)[section];
        if ((data.months && !data.months.mapValue) || (monthValue && !monthValue.mapValue) || (list && !list.arrayValue)) {
            throw new LedgerError('가계부 데이터 구조가 예상과 달라 등록하지 않았습니다.');
        }
        let res;
        try {
            res = await db.commit({
                update: { name: db.name, fields: { updatedBy: str('mcp-connector') } },
                updateMask: { fieldPaths: ['updatedBy'] },
                updateTransforms: [
                    { fieldPath: `data.months.\`${month}\`.${section}`, appendMissingElements: { values: [{ mapValue: { fields: {
                        id: str(row.id), item: str(row.item), amount: { integerValue: String(amount) }, note: str(row.note), category: str(category)
                    } } }] } },
                    { fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' }
                ],
                // 읽은 뒤 문서가 바뀌었으면 쓰지 않고 다시 읽는다.
                currentDocument: { updateTime }
            });
        } catch { throw new LedgerError('저장 중 연결이 끊겼습니다. 등록되었을 수도 있으니, 앱에서 확인한 뒤 다시 시도해 주세요.'); }
        if (res.ok) { await res.body?.cancel(); return row; }
        const status = (await res.json().catch(() => null))?.error?.status;
        const conflict = status === 'FAILED_PRECONDITION' || status === 'ABORTED';
        if (conflict && attempt < MAX_ATTEMPTS) { await new Promise(r => setTimeout(r, 100 * attempt)); continue; }
        if (conflict) throw new LedgerError('앱에서 동시에 저장 중이라 등록하지 못했습니다. 잠시 후 다시 시도해 주세요.');
        if (res.status >= 500) throw new LedgerError('저장 결과를 확인하지 못했습니다. 앱에서 확인한 뒤 다시 시도해 주세요.');
        throw new LedgerError(`등록하지 못했습니다(${status || res.status}).`);
    }
}
