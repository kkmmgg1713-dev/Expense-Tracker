const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const source = html.match(/<script>\s*([\s\S]*?)<\/script>/)[1].replace(/setupPwa\(\);\s*bootApp\(\);/, '');
function app() {
    const elements = new Map(), storage = new Map(), alerts = [];
    const element = id => {
        if (!elements.has(id)) {
            const classes = new Set();
            elements.set(id, { value: '', innerHTML: '', innerText: '', textContent: '', style: {}, dataset: {},
                classList: { contains: c => classes.has(c), add: c => classes.add(c), remove: c => classes.delete(c),
                    toggle: (c, on = !classes.has(c)) => on ? classes.add(c) : classes.delete(c) },
                getContext: () => ({}), focus() {}, querySelector: () => null });
        }
        return elements.get(id);
    };
    const context = vm.createContext({ console, Blob, Event, Date, Map, Set,
        window: {}, navigator: {}, location: { protocol: 'http:', hostname: 'localhost' },
        document: { getElementById: element, querySelectorAll: () => [], querySelector: () => null, addEventListener() {} },
        localStorage: { getItem: k => storage.get(k) || null, setItem: (k, v) => storage.set(k, v) },
        setTimeout: () => 1, clearTimeout() {}, alert: text => alerts.push(text), confirm: () => true });
    vm.runInContext(source, context);
    const run = code => vm.runInContext(code, context);
    run("currentData = createDefaultLedgerData(); currentMonth = '2026-09'; ensureMonth(currentMonth);");
    return { context, run, element, alerts, json: code => JSON.parse(JSON.stringify(run(code))) };
}

test('monthly and yearly totals include uncategorized entries, refunds, and unbudgeted categories', () => {
    const a = app();
    a.run(`currentData.months['2026-09'].variable = [
        {item:'점심',category:'식비',amount:12000}, {item:'점심',category:'식비',amount:8000},
        {item:'환불',category:'식비',amount:-3000}, {item:'기타',category:'',amount:5000},
        {item:'이전 분류',category:'삭제된 분류',amount:2000}];
        ensureMonth('2026-08'); currentData.months['2026-08'].common = [{item:'월세',amount:500000}];
        ensureMonth('2025-09'); currentData.months['2025-09'].variable = [{amount:999}];`);
    assert.equal(a.run('getAmountSummary().total'), 24000);
    assert.equal(a.run("getAmountSummary('year').total"), 524000);
    assert.equal(a.run("getAmountSummary('month','expense','item').groups.find(g=>g.name==='점심').amount"), 20000);
    assert.equal(a.run('getAmountSummary().count'), 5);
});

test('income and assets are separate; assets are a current snapshot in either period', () => {
    const a = app();
    a.run("currentData.assets=[{item:'예금',amount:400}]; currentData.months[currentMonth].income=[{item:'급여',amount:200}];");
    assert.equal(a.run("getAmountSummary('month','income').total"), 200);
    assert.equal(a.run("getAmountSummary('year','assets').total"), 400);
    assert.equal(a.run('getAmountSummary().total'), 0);
});

test('special category names cannot break aggregation and report text is escaped', () => {
    const a = app();
    a.run(`currentData.budgets['2026'] = [{name:'hasOwnProperty',amount:100}, {name:'__proto__',amount:100}];
        currentData.months[currentMonth].variable = [{category:'hasOwnProperty',amount:30}, {category:'__proto__',amount:20}, {item:'<img src=x>',category:'<script>',amount:10}];
        renderChart('category');`);
    assert.equal(a.run("getSpentMap('2026')['__proto__']"), 20);
    assert.equal(a.run('getAmountSummary().total'), 60);
    assert.match(a.element('chartLegend').innerHTML, /&lt;img src=x&gt;/);
    assert.equal(a.element('chartCanvasWrap').style.display, 'none');
});

test('deleting a recurring row stays deleted for that month only', () => {
    const a = app();
    a.run("currentData.recurringRules=[{id:'rent',section:'common',item:'월세',amount:100,startMonth:'2026-09'}]; applyRecurringToMonth(currentMonth); deleteRow('common',0);");
    assert.equal(a.run('applyRecurringToMonth(currentMonth)'), 0);
    assert.equal(a.run("applyRecurringToMonth('2026-10')"), 1);
});

test('recurring rows generated on two devices merge once', () => {
    const a = app();
    a.run(`currentData.recurringRules=[{id:'rent',section:'common',item:'월세',amount:100}];
        const base=cloneData(currentData); applyRecurringToMonth(currentMonth); const local=cloneData(currentData);
        currentData=cloneData(base); applyRecurringToMonth(currentMonth);
        const merged=mergeLedgerData(base,local,currentData);`);
    assert.equal(a.run("merged.months[currentMonth].common.length"), 1);
});

test('empty month input and deleting the final budget preserve valid state', () => {
    const a = app();
    a.element('monthPicker').value = '';
    a.run("changeMonth(); currentData.budgets['2026']=[]; render();");
    assert.equal(a.run('currentMonth'), '2026-09');
    assert.equal(a.run("currentData.budgets['2026'].length"), 0);
    assert.equal(a.run("Object.hasOwn(currentData.months,'')"), false);
});

test('budget category names are unique and blank renames are rejected', () => {
    const a = app();
    a.run("currentData.budgets['2026']=[]; addCategory(); addCategory(); renameCategory(1,'새 카테고리'); renameCategory(0,'  ');");
    assert.deepEqual(a.json("currentData.budgets['2026'].map(b=>b.name)"), ['새 카테고리', '새 카테고리 2']);
    assert.equal(a.alerts.length, 2);
});

test('copying previous month excludes expired rules and generates independent row IDs', () => {
    const a = app();
    a.run(`ensureMonth('2026-08'); currentData.recurringRules=[{id:'expired',section:'common',item:'구독',amount:10,endMonth:'2026-08'}];
        currentData.months['2026-08'].common=[{id:'a',item:'구독',amount:10,recurringRuleId:'expired'}, {id:'b',item:'일반',amount:20}]; copyPrevMonth();`);
    assert.equal(a.run('currentData.months[currentMonth].common.length'), 1);
    assert.notEqual(a.run('currentData.months[currentMonth].common[0].id'), 'b');
    assert.equal(a.run("currentData.months['2026-08'].common.length"), 2);
});

test('different fields edited on two devices survive a merge', () => {
    const a = app();
    assert.deepEqual(a.json("mergeIdArray([{id:'a',amount:1,note:'old'}],[{id:'a',amount:2,note:'old'}],[{id:'a',amount:1,note:'new'}])"), [{id:'a',amount:2,note:'new'}]);
});

test('saving to the cloud preserves edits typed while the transaction is pending', async () => {
    const a = app();
    let complete;
    const pending = new Promise(resolve => { complete = resolve; });
    let remote;
    a.context.holdTransaction = pending;
    a.context.capture = data => { remote = structuredClone(data); };
    a.run(`currentData.months[currentMonth].variable=[{id:'a',item:'식사',amount:10,note:''}]; normalizeLedgerData();
        lastSyncedData=cloneData(currentData); cloudBooted=true; cloudSyncEnabled=true; currentUser={uid:'test'}; localDataDirty=true;
        firebaseServices={db:{},doc:()=>({}),serverTimestamp:()=>0,runTransaction:async(db,callback)=>{
            await callback({get:async()=>({exists:()=>true,data:()=>({data:lastSyncedData})}),set:(ref,payload)=>capture(payload.data)});
            await holdTransaction;
        }};
        currentData.months[currentMonth].variable[0].amount=20;`);
    const saving = a.run('saveCloudData()');
    await new Promise(resolve => setImmediate(resolve));
    a.run("currentData.months[currentMonth].variable[0].amount=30; currentData.months[currentMonth].variable.push({id:'b',item:'추가',amount:5});");
    complete(); await saving;
    assert.equal(remote.months['2026-09'].variable[0].amount, 20);
    assert.equal(a.run('currentData.months[currentMonth].variable[0].amount'), 30);
    assert.equal(a.run('currentData.months[currentMonth].variable.length'), 2);
    assert.equal(a.run('localDataDirty'), true);
    assert.equal(a.run('cloudSaveInFlight'), null);
});

test('invalid amounts are rejected instead of silently zeroing existing data', () => {
    const a = app();
    a.run("currentData.months[currentMonth].variable=[{id:'a',amount:20}]; updateData('variable',0,'amount','Infinity');");
    assert.equal(a.run('currentData.months[currentMonth].variable[0].amount'), 20);
    assert.equal(a.alerts.length, 1);
    assert.equal(a.run("normalizeRow({amount:'1,234'}).amount"), 1234);
});

test('typing names does not replace the input DOM before its next click', () => {
    const a = app();
    a.run("currentData.months[currentMonth].variable=[{id:'a',amount:20}]; renderSections();");
    a.element('tab-detail').innerHTML = 'preserve-active-editor';
    a.run("updateData('variable',0,'item','수정');");
    assert.equal(a.element('tab-detail').innerHTML, 'preserve-active-editor');
});

async function syncedApp() {
    const a = app();
    a.run(`currentData.months[currentMonth].variable=[{id:'a',item:'점심',category:'식비',amount:20}];
        render(); normalizeLedgerData();
        const initialRemote=cloneData(currentData);
        firebaseServices={db:{},doc:()=>({}),getDoc:async()=>({exists:()=>true}),
            onSnapshot:(ref,callback)=>{globalThis.receiveCloud=callback; return ()=>{};}};`);
    await a.run("startLedgerSync({uid:'test'});");
    a.run("receiveCloud({exists:()=>true,data:()=>({data:initialRemote})});");
    // Opening the app always shows the real current month; go back to the fixture's month.
    a.run("currentMonth='2026-09'; render(); localDataDirty=false;");
    return a;
}

test('unchanged cloud acknowledgements do not replace the detail DOM', async () => {
    const a = await syncedApp();
    a.element('tab-detail').innerHTML = 'existing-inputs';
    a.run('document.activeElement={matches:()=>true};');
    a.run("receiveCloud({exists:()=>true,data:()=>({data:cloneData(currentData)})});");
    assert.equal(a.element('tab-detail').innerHTML, 'existing-inputs');
    assert.equal(a.run('pendingCloudUpdates.length'), 0);
});

test('remote row changes wait for editing to end and preserve edits against the original row', async () => {
    const a = await syncedApp();
    a.element('tab-detail').innerHTML = 'open-dropdown';
    a.run(`document.activeElement={matches:()=>true};
        const remoteEdit=cloneData(currentData);
        remoteEdit.months[currentMonth].variable.unshift({id:'b',item:'추가',amount:5});
        remoteEdit.months[currentMonth].variable[1].amount=30;
        receiveCloud({exists:()=>true,data:()=>({data:remoteEdit})});
        updateData('variable',0,'category','생활/쇼핑');
        flushPendingCloudUpdates();`);
    assert.equal(a.element('tab-detail').innerHTML, 'open-dropdown');
    assert.equal(a.run('currentData.months[currentMonth].variable[0].id'), 'a');
    a.run('document.activeElement=null; flushPendingCloudUpdates();');
    const rows = a.json('currentData.months[currentMonth].variable');
    assert.equal(rows.find(r => r.id === 'a').category, '생활/쇼핑');
    assert.equal(rows.find(r => r.id === 'a').amount, 30);
    assert.equal(rows.find(r => r.id === 'b').item, '추가');
    assert.notEqual(a.element('tab-detail').innerHTML, 'open-dropdown');
});

test('cloud updates wait through pointer transitions and open modals, and are discarded on logout', () => {
    const a = app();
    a.run(`let updates=0; editorPointerDown=true; applyCloudUpdateWhenIdle(()=>updates++);
        flushPendingCloudUpdates();`);
    assert.equal(a.run('updates'), 0);
    a.run(`editorPointerDown=false; document.querySelector=()=>({}); flushPendingCloudUpdates();`);
    assert.equal(a.run('updates'), 0);
    a.run('stopLedgerSync(); document.querySelector=()=>null; flushPendingCloudUpdates();');
    assert.equal(a.run('updates'), 0);
    assert.equal(a.run('pendingCloudUpdates.length'), 0);
});

test('transaction merges wait for the active text editor and retain subsequent typing', async () => {
    const a = await syncedApp();
    a.run(`document.activeElement={matches:()=>true}; localDataDirty=true;
        const transactionRemote=cloneData(currentData);
        transactionRemote.months[currentMonth].variable[0].amount=90;
        firebaseServices.serverTimestamp=()=>0;
        firebaseServices.runTransaction=async(db,callback)=>callback({
            get:async()=>({exists:()=>true,data:()=>({data:transactionRemote})}), set:()=>{}});`);
    a.element('tab-detail').innerHTML = 'active-text-editor';
    await a.run('saveCloudData();');
    assert.equal(a.element('tab-detail').innerHTML, 'active-text-editor');
    assert.equal(a.run('currentData.months[currentMonth].variable[0].amount'), 20);
    a.run(`updateData('variable',0,'item','점심 식사',true);
        document.activeElement=null; flushPendingCloudUpdates();`);
    assert.equal(a.run('currentData.months[currentMonth].variable[0].amount'), 90);
    assert.equal(a.run('currentData.months[currentMonth].variable[0].item'), '점심 식사');
});

test('changing months refreshes an already open report', () => {
    const a = app();
    a.element('tab-chart').classList.add('active');
    a.run("currentChartType='category'; changeMonthByArrow(1);");
    assert.match(a.element('chartLegend').innerHTML, /2026년 10월/);
});

test('calculator rejects malformed decimal input when applying', () => {
    const a = app();
    a.run("activeInputRef={value:'123',dispatchEvent:()=>{throw Error('must not save')}}; calcExpr='1.2.3'; applyCalculator();");
    assert.equal(a.run('activeInputRef.value'), '123');
    assert.equal(a.run('calcExpr'), 'Error');
});

test('budget warnings distinguish zero-budget overspending, exhaustion, and refunds', () => {
    const a = app();
    a.run("currentData.budgets['2026']=[{name:'식비',amount:0}]; currentData.months[currentMonth].variable=[{category:'식비',amount:10}]; renderBudget();");
    assert.match(a.element('budgetBody').innerHTML, /초과/);
    a.run("currentData.budgets['2026'][0].amount=10; renderBudget();");
    assert.match(a.element('budgetBody').innerHTML, /소진/);
    assert.doesNotMatch(a.element('budgetBody').innerHTML, /초과/);
    a.run("currentData.months[currentMonth].variable[0].amount=-10; renderBudget();");
    assert.match(a.element('budgetBody').innerHTML, /width:0%/);
});

test('late completion from a previous login session cannot replace current data', async () => {
    const a = app();
    let complete;
    a.context.holdTransaction = new Promise(resolve => { complete = resolve; });
    a.run(`cloudBooted=true; cloudSyncEnabled=true; currentUser={uid:'first'}; localDataDirty=true;
        firebaseServices={db:{},doc:()=>({}),serverTimestamp:()=>0,runTransaction:async(db,callback)=>{
            await callback({get:async()=>({exists:()=>false}),set:()=>{}}); await holdTransaction;
        }};`);
    const saving = a.run('saveCloudData()');
    await new Promise(resolve => setImmediate(resolve));
    a.run("stopLedgerSync(); currentData.months[currentMonth].income=[{item:'다른 계정',amount:999}];");
    complete(); await saving;
    assert.equal(a.run('currentData.months[currentMonth].income[0].amount'), 999);
});

test('numpad enters refunds with the sign toggle and never applies a bare minus', () => {
    const a = app();
    a.run(`currentData.months[currentMonth].variable=[{id:'a',amount:0}];
        globalThis.amountInput={value:'0',dispatchEvent(){ updateData('variable',0,'amount',this.value); }};
        openNumpad(amountInput); numpadToggleSign(); numpadInput('3'); numpadInput('000'); applyNumpad();`);
    assert.equal(a.run('currentData.months[currentMonth].variable[0].amount'), -3000);
    a.run("amountInput.value='-3,000'; openNumpad(amountInput); numpadBack(); numpadBack(); numpadBack(); numpadBack();");
    assert.equal(a.element('numpadDisplay').textContent, '-0');
    a.run('applyNumpad();');
    assert.equal(a.run('currentData.months[currentMonth].variable[0].amount'), 0);
    assert.equal(a.run('Object.is(getNumpadNumber(), -0)'), false);
    assert.equal(a.alerts.length, 0);
});

test('numpad ignores a leading 000 and keeps decimals from the calculator', () => {
    const a = app();
    a.run("openNumpad({value:'0'}); numpadInput('000');");
    assert.equal(a.run('numpadValue'), '0');
    a.run("openNumpad({value:'1,234.5'}); numpadBack();");
    assert.equal(a.run('getNumpadNumber()'), 1234);
});

test('opening the app shows this month even when another month was viewed last', () => {
    const a = app();
    a.run("currentData.lastViewedMonth='2025-08'; currentMonth=''; initCurrentView();");
    const now = new Date();
    assert.equal(a.run('currentMonth'), `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`);
    a.run("currentMonth='2026-09'; initCurrentView(false);");
    assert.equal(a.run('currentMonth'), '2026-09');
});

test('rows are one-line summaries until opened, and only one editor is open', () => {
    const a = app();
    a.run("currentData.budgets['2026']=[{name:'식비',amount:0}]; currentData.months[currentMonth].variable=[{id:'a',item:'점심',category:'식비',amount:1000},{id:'b',item:'택배',amount:5}]; render();");
    const html = () => a.element('tab-detail').innerHTML;
    assert.doesNotMatch(html(), /<input|<select/);
    assert.equal(html().match(/예산구분 없음/g).length, 1);
    a.run("openRowEditor('variable',0); openRowEditor('variable',1);");
    assert.equal(html().match(/<select/g).length, 1);
    a.run("closeRowEditor('variable',1);");
    assert.equal(a.alerts.length, 1);
    assert.match(html(), /<select/);
    a.run("updateData('variable',1,'category','식비'); closeRowEditor('variable',1);");
    assert.doesNotMatch(html(), /<select|예산구분 없음/);
});

test('recurring expenses need a category but income does not', () => {
    const a = app();
    a.element('recItem').value = '월세'; a.element('recAmount').value = '100'; a.element('recStartMonth').value = '2026-09';
    a.element('recSection').value = 'common';
    a.run("currentData.budgets['2026']=[{name:'식비',amount:0}]; saveRecurringRule();");
    assert.equal(a.run('currentData.recurringRules.length'), 0);
    a.element('recSection').value = 'income';
    a.run('populateRecCat = () => {}; saveRecurringRule();');
    assert.equal(a.run('currentData.recurringRules.length'), 1);
});

test('a finished save shows its time and stays shown while a field has focus', async () => {
    const a = await syncedApp();
    // Firestore hands map keys back sorted, unlike the order used locally.
    a.run(`const sortKeys=v=>Array.isArray(v)?v.map(sortKeys):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,sortKeys(v[k])])):v;
        delete currentData.lastViewedMonth; lastSyncedData=cloneData(currentData);
        globalThis.stored=sortKeys(currentData);
        document.activeElement={matches:()=>true};
        firebaseServices.serverTimestamp=()=>0;
        firebaseServices.runTransaction=async(db,callback)=>callback({
            get:async()=>({exists:()=>true,data:()=>({data:stored})}), set:(ref,payload)=>{stored=sortKeys(payload.data);}});
        updateData('variable',0,'category','생활/쇼핑');`);
    assert.match(a.element('authStatus').textContent, /저장 중/);
    await a.run('saveCloudData()');
    assert.match(a.element('authStatus').textContent, /^저장 완료 \d{2}:\d{2}:\d{2}/);
    assert.equal(a.run('localDataDirty'), false);
    a.run('receiveCloud({exists:()=>true,data:()=>({data:stored,updatedBy:SYNC_CLIENT_ID})});');
    assert.match(a.element('authStatus').textContent, /^저장 완료/);
    assert.equal(a.run('localDataDirty'), false);
});

function recurringApp(thisMonth) {
    const a = app();
    a.run(`getThisMonth = () => '${thisMonth}';
        currentData.recurringRules=[{id:'pay',section:'personal',item:'용돈',category:'식비',amount:400000,note:''},
            {id:'water',section:'common',item:'수도',category:'주거/통신',amount:30000,note:''},
            {id:'rent',section:'common',item:'월세',category:'주거/통신',amount:500000,note:''}];`);
    return a;
}

test('the allowance follows the number of Mondays from 2027 only', () => {
    const a = recurringApp('2028-12');
    const pay = mk => { a.run(`applyRecurringToMonth('${mk}')`); return a.run(`currentData.months['${mk}'].personal[0].amount`); };
    assert.deepEqual(['2026-11', '2026-12', '2027-01', '2027-02', '2027-03', '2027-05', '2028-02'].map(pay),
        [400000, 400000, 400000, 400000, 500000, 500000, 400000]);
    for (let m = 1; m <= 12; m++) {
        let mondays = 0;
        for (let d = 1; d <= new Date(2027, m, 0).getDate(); d++) if (new Date(2027, m - 1, d).getDay() === 1) mondays++;
        assert.equal(a.run(`countWeekday('2027-${String(m).padStart(2, '0')}', 1)`), mondays);
    }
    assert.equal(a.run("getRuleAmount({item:'부모님 용돈',amount:300000},'2027-03')"), 300000);
});

test('water repeats in odd months only and editing the rule keeps past even-month rows', () => {
    const a = recurringApp('2027-03');
    a.run("ensureMonth('2026-12'); currentData.months['2026-12'].common=[{id:'old',item:'수도',amount:28000,recurringRuleId:'water'}]; ['2027-01','2027-02','2027-03'].forEach(applyRecurringToMonth);");
    const count = mk => a.run(`currentData.months['${mk}'].common.filter(r=>r.recurringRuleId==='water').length`);
    assert.deepEqual(['2027-01', '2027-02', '2027-03'].map(count), [1, 0, 1]);
    a.run('syncRecurringRows(currentData.recurringRules[1]);');
    assert.equal(count('2026-12'), 1);
    assert.equal(a.run("isOddMonthRule({section:'common',item:'가스/수도'})"), false);
});

test('future months stay empty, and only untouched rows generated earlier are removed', () => {
    const a = recurringApp('2026-12');
    assert.equal(a.run("applyRecurringToMonth('2027-01')"), 0);
    a.run(`ensureMonth('2027-03'); ensureMonth('2026-12');
        const gen=(mk,over)=>({id:'recurring:'+mk+':rent',item:'월세',category:'주거/통신',amount:500000,note:'',recurringRuleId:'rent',...over});
        currentData.months['2027-03'].common=[gen('2027-03'),{id:'mine',item:'직접 입력',amount:1}];
        currentData.months['2027-03'].personal=[{id:'recurring:2027-03:pay',item:'용돈',category:'식비',amount:400000,note:'',recurringRuleId:'pay'}];
        ensureMonth('2027-04'); currentData.months['2027-04'].common=[gen('2027-04',{amount:510000})];
        currentData.months['2026-12'].common=[gen('2026-12')];`);
    assert.equal(a.run('removeFutureRecurringRows()'), 2);
    assert.deepEqual(a.json("currentData.months['2027-03'].common.map(r=>r.id)"), ['mine']);
    assert.equal(a.run("currentData.months['2027-04'].common.length"), 1);
    assert.equal(a.run("currentData.months['2026-12'].common.length"), 1);
    a.run("getThisMonth = () => '2027-03'; applyRecurringToMonth('2027-03');");
    assert.equal(a.run("currentData.months['2027-03'].personal[0].amount"), 500000);
});

test('copying the previous month recalculates the allowance and skips even-month water', () => {
    const a = recurringApp('2027-04');
    a.run("applyRecurringToMonth('2027-03'); currentMonth='2027-04'; ensureMonth(currentMonth); copyPrevMonth();");
    assert.equal(a.run('currentData.months[currentMonth].personal[0].amount'), 400000);
    assert.deepEqual(a.json('currentData.months[currentMonth].common.map(r=>r.item)'), ['월세']);
});
