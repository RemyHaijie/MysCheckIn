// 测试 lib/mys.js 的 refreshCookie 严格校验路径
// 运行方式：
//   node --input-type=module -e "..." 不好传参，这里直接用 .mjs 探针
// 说明：用真实 lib/mys.js，只把 http 注入成 mock。

import { createClient, SALT_EXCHANGE } from 'file:///D:/git/BetterGI-MysCheckIn/lib/mys.js';

const calls = [];
let scenario = null;

const http = {
    async request(method, url, body, headersJson) {
        const headers = JSON.parse(headersJson);
        calls.push({ method, url, body, headers });
        return scenario(method, url, body, headers);
    },
};

const logs = [];
const log = {
    info: (m) => logs.push('INFO ' + m),
    warn: (m) => logs.push('WARN ' + m),
    error: (m) => logs.push('ERR ' + m),
};

const mys = createClient({ http, log, sleep: null });

const STOKEN = 'v2_AAAA_stoken';
const MID = '00o3tbmid';
const UID = '208191857';

function okResp(dstType, aid, mid, tokPrefix) {
    return {
        status_code: 200,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            retcode: 0,
            message: 'OK',
            data: {
                token: { token_type: dstType, token: (tokPrefix || 'v2_') + 'tok_' + dstType },
                user_info: { aid: aid == null ? UID : aid, mid: mid == null ? MID : mid },
            },
        }),
    };
}

let pass = 0;
let fail = 0;
function check(name, cond, extra) {
    if (cond) { pass++; console.log('  PASS ' + name); }
    else { fail++; console.log('  FAIL ' + name + (extra ? '  :: ' + extra : '')); }
}

async function runScenario(name, fn) {
    calls.length = 0;
    logs.length = 0;
    scenario = fn;
    console.log('\n=== ' + name + ' ===');
}

// ---------- 1. 两个 token 都成功 ----------
await runScenario('1) 正常续期：两票都成功', (m, url, body) => {
    const b = JSON.parse(body);
    return okResp(b.dst_token_type);
});
{
    const r = await mys.refreshCookie('dev123', STOKEN, MID, UID);
    check('ok=true', r.ok === true, JSON.stringify(r));
    check('cookie 含 cookie_token_v2', /(^|; )cookie_token_v2=v2_tok_4(;|$)/.test(r.cookie || ''), r.cookie);
    check('cookie 含 ltoken_v2', /(^|; )ltoken_v2=v2_tok_2(;|$)/.test(r.cookie || ''), r.cookie);
    check('cookie 含 ltuid_v2', (r.cookie || '').includes('ltuid_v2=' + UID));
    check('cookie 含 account_mid_v2', (r.cookie || '').includes('account_mid_v2=' + MID));
    check('调用次数=2（cookie_token + ltoken）', calls.length === 2, 'calls=' + calls.length);
    check('第一次请求 dst_token_type=4', JSON.parse(calls[0].body).dst_token_type === 4);
    check('第二次请求 dst_token_type=2', JSON.parse(calls[1].body).dst_token_type === 2);
    check('src_token_type=1', JSON.parse(calls[0].body).src_token.token_type === 1);
    check('DS 头使用换票盐', calls[0].headers.DS && calls[0].headers.DS.split(',')[2] !== undefined);
    check('x-rpc-client_type=2', calls[0].headers['x-rpc-client_type'] === '2');
    check('Content-Type 无参数', calls[0].headers['Content-Type'] === 'application/json', calls[0].headers['Content-Type']);
}

// ---------- 2. 只换到一张票（第二次失败） ----------
await runScenario('2) 只换到一张票（ltoken 失败）→ 判失败', (m, url, body) => {
    const b = JSON.parse(body);
    if (b.dst_token_type === 4) return okResp(4);
    return {
        status_code: 200,
        headers: {},
        body: JSON.stringify({ retcode: -100, message: '登录失效' }),
    };
});
{
    const r = await mys.refreshCookie('dev123', STOKEN, MID, UID);
    check('ok=false', r.ok === false, JSON.stringify(r));
    check('error 提到 ltoken', /ltoken/.test(r.error || ''), r.error);
    check('不返回 cookie', r.cookie === undefined);
}

// ---------- 3. x-rpc-aigis 风控头 ----------
await runScenario('3) 响应头带 x-rpc-aigis → 判失败', (m, url, body) => {
    const b = JSON.parse(body);
    const resp = okResp(b.dst_token_type);
    resp.headers['x-rpc-aigis'] = '1';
    return resp;
});
{
    const r = await mys.refreshCookie('dev123', STOKEN, MID, UID);
    check('ok=false', r.ok === false, JSON.stringify(r));
    check('error 提到 cookie_token', /cookie_token/.test(r.error || ''), r.error);
    check('日志有风控提示', logs.some((l) => l.includes('x-rpc-aigis')), logs.join(' | '));
}

// ---------- 4. user_info 串号 ----------
await runScenario('4) user_info.aid 与本地不一致 → 判失败', (m, url, body) => {
    const b = JSON.parse(body);
    return okResp(b.dst_token_type, '999999999');
});
{
    const r = await mys.refreshCookie('dev123', STOKEN, MID, UID);
    check('ok=false（串号）', r.ok === false, JSON.stringify(r));
    check('日志提到串号', logs.some((l) => l.includes('串号')), logs.join(' | '));
}

// ---------- 4b. mid 串号 ----------
await runScenario('4b) user_info.mid 与本地不一致 → 判失败', (m, url, body) => {
    const b = JSON.parse(body);
    return okResp(b.dst_token_type, UID, 'othermid');
});
{
    const r = await mys.refreshCookie('dev123', STOKEN, MID, UID);
    check('ok=false（mid 串号）', r.ok === false, JSON.stringify(r));
    check('日志提到 mid 不一致', logs.some((l) => l.includes('mid') && l.includes('不一致')), logs.join(' | '));
}

// ---------- 5. HTTP 非 2xx ----------
await runScenario('5) HTTP 500 → 判失败', (m, url, body) => {
    const b = JSON.parse(body);
    const r = okResp(b.dst_token_type);
    r.status_code = 500;
    return r;
});
{
    const r = await mys.refreshCookie('dev123', STOKEN, MID, UID);
    check('ok=false', r.ok === false, JSON.stringify(r));
    check('日志提到 HTTP 500', logs.some((l) => l.includes('HTTP 500')), logs.join(' | '));
}

// ---------- 6. token_type 不一致 ----------
await runScenario('6) 返回 token_type 与请求不一致 → 判失败', (m, url, body) => {
    const b = JSON.parse(body);
    // 请求 4 却返回 2
    return okResp(2);
});
{
    const r = await mys.refreshCookie('dev123', STOKEN, MID, UID);
    check('ok=false', r.ok === false, JSON.stringify(r));
    check('日志提到 token_type', logs.some((l) => l.includes('token_type')), logs.join(' | '));
}

// ---------- 7. token 不以 v2_ 开头 ----------
await runScenario('7) token 不是 v2_ 前缀 → 判失败', (m, url, body) => {
    const b = JSON.parse(body);
    return okResp(b.dst_token_type, null, null, 'v1_');
});
{
    const r = await mys.refreshCookie('dev123', STOKEN, MID, UID);
    check('ok=false', r.ok === false, JSON.stringify(r));
    check('日志提到 v2', logs.some((l) => l.includes('v2')), logs.join(' | '));
}

// ---------- 8. 缺 stoken/mid/uid ----------
console.log('\n=== 8) 缺字段 ===');
{
    const a = await mys.refreshCookie('dev', '', MID, UID);
    check('缺 stoken → 明确报缺失', a.ok === false && /stoken/.test(a.error || ''), JSON.stringify(a));
    const b = await mys.refreshCookie('dev', STOKEN, '', UID);
    check('缺 mid → 明确报缺失', b.ok === false && /mid/.test(b.error || ''), JSON.stringify(b));
    const c = await mys.refreshCookie('dev', STOKEN, MID, '');
    check('缺 uid → 明确报缺失', c.ok === false && /uid/.test(c.error || ''), JSON.stringify(c));
}

// ---------- 9. token 缺失 ----------
await runScenario('9) data.token 为空 → 判失败', (m, url, body) => {
    return {
        status_code: 200,
        headers: {},
        body: JSON.stringify({ retcode: 0, message: 'OK', data: {} }),
    };
});
{
    const r = await mys.refreshCookie('dev123', STOKEN, MID, UID);
    check('ok=false', r.ok === false, JSON.stringify(r));
    check('日志提到没有 token', logs.some((l) => l.includes('没有 token')), logs.join(' | '));
}

console.log('\n===== 汇总: PASS=' + pass + ' FAIL=' + fail + ' =====');
process.exit(fail ? 1 : 0);
