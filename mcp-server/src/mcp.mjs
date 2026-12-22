import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { z } from 'zod';
import { LedgerError, SECTIONS, addEntry, currentMonthKst, listCategories, refreshFirebaseToken } from './ledger.mjs';

const monthSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional().describe('YYYY-MM. 생략하면 이번 달(한국 시간)');

async function run(work) {
    try { return { content: [{ type: 'text', text: await work() }] }; }
    catch (error) {
        if (!(error instanceof LedgerError)) console.error('tool failed', error?.name);
        const text = error instanceof LedgerError ? error.message : '처리 중 오류가 발생했습니다. 앱에서 등록 여부를 확인해 주세요.';
        return { isError: true, content: [{ type: 'text', text }] };
    }
}

function createServer(env, props) {
    const server = new McpServer({ name: 'smart-ledger', version: '1.0.0' }, {
        instructions: '사용자의 한국어 가계부에 내역을 추가한다. 수정과 삭제는 할 수 없으므로 앱에서 하도록 안내한다.'
    });
    const session = async () => {
        const s = await refreshFirebaseToken(env, props.refreshToken);
        if (s.uid !== props.uid) throw new LedgerError('로그인 계정이 일치하지 않습니다.');
        return s;
    };
    server.registerTool('list_categories', {
        title: '예산구분 조회', description: '가계부에서 쓸 수 있는 예산구분(카테고리) 이름을 조회한다. add_entry의 category를 정하기 전에 사용한다.',
        inputSchema: { month: monthSchema },
        annotations: { readOnlyHint: true, openWorldHint: false }
    }, ({ month }) => run(async () => {
        const names = await listCategories(env, await session(), month || currentMonthKst());
        return names.length ? `예산구분: ${names.join(', ')}` : '예산구분이 없습니다.';
    }));
    server.registerTool('add_entry', {
        title: '가계부 내역 추가',
        description: '가계부에 내역 한 건을 추가한다. 예: "점심 김밥 5천원" → item "점심 김밥", amount 5000, section "variable", category는 list_categories 중 알맞은 것. '
            + '일상 지출은 variable, 수입은 income이다. 고정비라고 말했을 때만 personal/common을 쓴다. 금액이 불분명하면 먼저 사용자에게 묻는다. '
            + '호출할 때마다 새 내역이 생기므로 같은 내역을 두 번 호출하지 않는다.',
        inputSchema: {
            item: z.string().trim().min(1).max(100).describe('항목명'),
            amount: z.number().int().describe('금액(원). 환불은 음수'),
            section: z.enum(Object.keys(SECTIONS)).default('variable').describe('income 수입, variable 변동비, personal 개인 고정비, common 공통 고정비'),
            category: z.string().max(100).optional().describe('list_categories가 돌려준 이름 그대로. 알맞은 것이 없으면 생략'),
            month: monthSchema,
            note: z.string().max(300).optional().describe('비고. 가계부에는 날짜 칸이 없으므로 사용자가 날짜를 말했으면 여기에 적는다')
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
    }, args => run(async () => {
        const month = args.month || currentMonthKst();
        const row = await addEntry(env, await session(), { ...args, month });
        return `등록 완료: ${month} ${SECTIONS[args.section]} / ${row.item} ${row.amount.toLocaleString('ko-KR')}원 / 예산구분 ${row.category || '없음'}`;
    }));
    return server;
}

export const mcpHandler = {
    async fetch(request, env, ctx) {
        if (!ctx.auth?.scope?.includes('ledger:add')) return new Response('Forbidden', { status: 403 });
        // 상태를 저장하지 않으므로 SSE용 GET과 세션 종료용 DELETE는 쓰지 않는다.
        if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
        const server = createServer(env, ctx.props);
        const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
        await server.connect(transport);
        return transport.handleRequest(request);
    }
};
