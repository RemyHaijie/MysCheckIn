// main.js 集成 mock：验证 -100 → refreshCookie → 重试一次 → 汇总通知
// 做法：把 main.js 复制成临时 .mjs（把相对 import 改成 file:/// 绝对 URL），
// 注入 BGI 全局（settings / genshin / file / http / log / notification / sleep）后 import()。

import fs from 'node:fs';
import path from 'node:path';

const SRC = 'D:/git/BetterGI-MysCheckIn/main.js';
const TMP = 'D:/git/BetterGI-MysCheckIn/tests/_main_probe.mjs';

function buildProbe() {
    let s = fs.readFileSync(SRC, 'utf8');
    s = s.replace("'./lib/mys.js'", "'file:///D:/git/BetterGI-MysCheckIn/lib/mys.js'");
    s = s.replace("'./lib/store.js'", "'file:///D:/git/BetterGI-MysCheckIn/lib/store.js'");
    fs.writeFileSync(TMP, s, 'utf8');
}

buildProbe();

const UID = '208191857';
const MID = '00o3tbmid';
const GAME_UID = '125181903';

function baseAccount(cookie) {
    return {
        uid: UID,
        mid: MID,
        stoken: 'v2_AAAsrc',
        cookie: cookie || 'ltuid_v2=' + UID + '; cookie_token_v2=OLD; ltoken_v2=OLD2',
        deviceId: 'dev0001',
        nickname: 'Remy',
        gameUids: [GAME_UID],
        createdAt: 1,
        lastLoginAt: 1,
        lastSignAt: 1,
        lastRefreshAt: 0,
    };
}

// ---------- mock 四件套 ----------

const mem = new Map();
const file = {
    readTextSync(p) { return mem.has(p) ? mem.get(p) : null; },
    writeTextSync(p, text) { mem.set(p, String(text)); },
};

const logs = [];
const log = {
    info: (m) => logs.push('INFO ' + m),
    warn: (m) => logs.push('WARN ' + m),
    error: (m) => logs.push('ERR ' + m),
};

let notifications = [];
const notification = { send: (t) => notifications.push(t) };

const settings = {
    enabledGames: ['原神'],
    action: '自动',
    notify: '是',
    randomDelay: '否',
    manualCookie: '',
    actIdOverride: '',
};

globalThis.settings = settings;
globalThis.log = log;
globalThis.notification = notification;
globalThis.file = file;
globalThis.sleep = () => Promise.resolve();
globalThis.genshin = { uid: async () => GAME_UID };
globalThis.htmlMask = { show() { return 0; }, close() {}, send() {}, setClickThrough() {} };

// ---------- 场景定义 ----------

let plan = null; // (method, url) => { status_code, headers, body }

function jsonResp(obj, headers) {
    return {
        status_code: 200,
        headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}),
        body: JSON.stringify(obj),
    };
}
function exchangeOk(dstType) {
    return jsonResp({
        retcode: 0,
        message: 'OK',
        data: {
            token: { token_type: dstType, token: 'v2_NEW_' + dstType },
            user_info: { aid: UID, mid: MID },
        },
    });
}

globalThis.http = {
    async request(method, url, body, headersJson) {
        return plan(method, url, body, JSON.parse(headersJson || '{}'));
    },
};

// ---------- 断言 ----------

let pass = 0, fail = 0;
function check(name, cond, extra) {
    if (cond) { pass++; console.log('  PASS ' + name); }
    else { fail++; console.log('  FAIL ' + name + (extra ? ' :: ' + extra : '')); }
}

async function runCase(name, fn, opts) {
    logs.length = 0;
    notifications = [];
    mem.clear();
    mem.set('local/accounts.json', JSON.stringify({
        schema: 2,
        accounts: (opts && opts.accounts) || { [UID]: baseAccount() },
        updatedAt: 0,
    }, null, 2));
    plan = fn;
    delete globalThis.__probe_loaded;
    await import('file:///' + TMP.replace(/\\/g, '/') + '?v=' + Date.now());
    // main() 是异步 IIFE，等一拍
    await new Promise((r) => setTimeout(r, 60));
    return { logs: logs.slice(), notifications: notifications.slice(), store: JSON.parse(mem.get('local/accounts.json')) };
}

// ---------- 1) 正常续期 + 重试成功 ----------

console.log('\n=== 用例1: 旧 cookie -100 → 续期成功 → 重试签到成功 ===');
{
    let rolesCalls = 0;
    let signCalls = 0;
    const out = await runCase('1', (method, url, body) => {
        if (url.includes('getUserGameRolesByCookie')) {
            rolesCalls++;
            if (rolesCalls === 1) return jsonResp({ retcode: -100, message: '登录状态失效' });
            return jsonResp({
                retcode: 0, message: 'OK',
                data: { list: [{ game_uid: GAME_UID, region: 'cn_gf01', nickname: '旅行者' }] },
            });
        }
        if (url.includes('/luna/info')) {
            return jsonResp({ retcode: 0, message: 'OK', data: { is_sign: false, total_sign_day: 5 } });
        }
        if (url.includes('/luna/sign')) {
            signCalls++;
            return jsonResp({
                retcode: 0, message: 'OK',
                data: { total_sign_day: 6, awards: [{ name: '原石', cnt: 20 }] },
            });
        }
        if (url.includes('app/exchange')) {
            return exchangeOk(JSON.parse(body).dst_token_type);
        }
        throw new Error('unexpected url ' + url);
    });
    check('签到成功', out.logs.some((l) => l.includes('signed')), out.logs.join('\n'));
    check('只签了一次 sign', signCalls === 1, 'signCalls=' + signCalls);
    check('角色接口被调了 2 次（旧+新）', rolesCalls === 2, 'rolesCalls=' + rolesCalls);
    check('账号库 lastRefreshAt 已写入', out.store.accounts[UID].lastRefreshAt > 0, out.store.accounts[UID].lastRefreshAt);
    check('账号库 cookie 已换成新 cookie', String(out.store.accounts[UID].cookie).includes('v2_NEW_4'), out.store.accounts[UID].cookie);
    check('通知标题含（已自动续期）', out.notifications.some((n) => n.includes('已自动续期')), out.notifications.join('\n'));
    check('通知正文列出已续期账号', out.notifications.some((n) => n.includes('自动续期账号') && n.includes(UID)), out.notifications.join('\n'));
}

// ---------- 2) 续期成功但重试仍 -100 ----------

console.log('\n=== 用例2: 续期成功但重试仍 -100 → 直接报需重新扫码 ===');
{
    let rolesCalls = 0;
    let exchangeCalls = 0;
    const out = await runCase('2', (method, url, body) => {
        if (url.includes('getUserGameRolesByCookie')) {
            rolesCalls++;
            return jsonResp({ retcode: -100, message: '登录状态失效' });
        }
        if (url.includes('app/exchange')) {
            exchangeCalls++;
            return exchangeOk(JSON.parse(body).dst_token_type);
        }
        throw new Error('unexpected url ' + url);
    });
    check('结果 invalid', out.logs.some((l) => l.includes('invalid')), out.logs.join('\n'));
    check('只续期了一次（两次 exchange）', exchangeCalls === 2, 'exchangeCalls=' + exchangeCalls);
    check('getRoles 只被调了 2 次（未死循环）', rolesCalls === 2, 'rolesCalls=' + rolesCalls);
    check('detail 写「已用 stoken 自动续期，但仍被拒绝」', out.logs.some((l) => l.includes('已用 stoken 自动续期，但仍被拒绝')), out.logs.join('\n'));
    check('通知提醒需重新添加账号', out.notifications.some((n) => n.includes('重新添加')), out.notifications.join('\n'));
}

// ---------- 3) 续期失败（stoken 过期） ----------

console.log('\n=== 用例3: 续期失败（stoken 失效）→ 提示需重新扫码，不重试 ===');
{
    let rolesCalls = 0;
    const out = await runCase('3', (method, url, body) => {
        if (url.includes('getUserGameRolesByCookie')) {
            rolesCalls++;
            return jsonResp({ retcode: -100, message: '登录状态失效' });
        }
        if (url.includes('app/exchange')) {
            return jsonResp({ retcode: -100, message: '登录已失效' });
        }
        throw new Error('unexpected url ' + url);
    });
    check('getRoles 只调了 1 次（续期失败不重试）', rolesCalls === 1, 'rolesCalls=' + rolesCalls);
    check('没签到请求', !out.logs.some((l) => l.includes('signed')), out.logs.join('\n'));
    check('detail 有「自动续期失败」', out.logs.some((l) => l.includes('自动续期失败')), out.logs.join('\n'));
    check('lastRefreshAt 仍为 0（失败不写盘）', (out.store.accounts[UID].lastRefreshAt || 0) === 0, String(out.store.accounts[UID].lastRefreshAt));
    check('cookie 保持旧值', String(out.store.accounts[UID].cookie).includes('cookie_token_v2=OLD'));
}

// ---------- 4) 账号库缺 stoken ----------

console.log('\n=== 用例4: 账号库缺 stoken → 明确报缺字段 ===');
{
    mem.clear();
    const acc = baseAccount();
    acc.stoken = '';
    mem.set('local/accounts.json', JSON.stringify({ schema: 2, accounts: { [UID]: acc }, updatedAt: 0 }, null, 2));
    logs.length = 0;
    notifications = [];
    plan = (method, url) => {
        if (url.includes('getUserGameRolesByCookie')) return jsonResp({ retcode: -100, message: '登录状态失效' });
        throw new Error('unexpected url ' + url);
    };
    await import('file:///' + TMP.replace(/\\/g, '/') + '?v=' + Date.now() + 'b');
    await new Promise((r) => setTimeout(r, 60));
    const out = { logs: logs.slice(), notifications: notifications.slice() };
    check('日志有「无法自动续期：账号库里缺少 stoken」', out.logs.some((l) => l.includes('缺少 stoken')), out.logs.join('\n'));
    check('detail 有「自动续期失败：缺少 stoken」', out.logs.some((l) => l.includes('自动续期失败：缺少 stoken')), out.logs.join('\n'));
}

// ---------- 5) getSignInfo -100 触发续期 ----------

console.log('\n=== 用例5: getSignInfo -100 → 续期 → 重试后签到成功 ===');
{
    let infoCalls = 0;
    let exchangeCalls = 0;
    let signCalls = 0;
    const out = await runCase('5', (method, url, body, headers) => {
        if (url.includes('getUserGameRolesByCookie')) {
            return jsonResp({
                retcode: 0, message: 'OK',
                data: { list: [{ game_uid: GAME_UID, region: 'cn_gf01', nickname: '旅行者' }] },
            });
        }
        if (url.includes('/luna/info')) {
            infoCalls++;
            if (infoCalls === 1) return jsonResp({ retcode: -100, message: '登录状态失效' });
            return jsonResp({ retcode: 0, message: 'OK', data: { is_sign: false, total_sign_day: 5 } });
        }
        if (url.includes('/luna/sign')) {
            signCalls++;
            return jsonResp({
                retcode: 0, message: 'OK',
                data: { total_sign_day: 6, awards: [{ name: '原石', cnt: 20 }] },
            });
        }
        if (url.includes('app/exchange')) {
            exchangeCalls++;
            return exchangeOk(JSON.parse(body).dst_token_type);
        }
        throw new Error('unexpected url ' + url);
    });
    check('签到成功', out.logs.some((l) => l.includes('signed')), out.logs.join('\n'));
    check('info 被调 2 次（旧 + 新）', infoCalls === 2, 'infoCalls=' + infoCalls);
    check('sign 只调 1 次', signCalls === 1, 'signCalls=' + signCalls);
    check('只续期一次（2 次 exchange）', exchangeCalls === 2, 'exchangeCalls=' + exchangeCalls);
    check('账号库 cookie 已更新', String(out.store.accounts[UID].cookie).includes('v2_NEW_4'));
    check('通知含已自动续期', out.notifications.some((n) => n.includes('已自动续期')));
}

// ---------- 6) doSign -100 触发续期 ----------

console.log('\n=== 用例6: doSign -100 → 续期 → 重试签到成功 ===');
{
    let signCalls = 0;
    let exchangeCalls = 0;
    const out = await runCase('6', (method, url, body, headers) => {
        if (url.includes('getUserGameRolesByCookie')) {
            return jsonResp({
                retcode: 0, message: 'OK',
                data: { list: [{ game_uid: GAME_UID, region: 'cn_gf01', nickname: '旅行者' }] },
            });
        }
        if (url.includes('/luna/info')) {
            return jsonResp({ retcode: 0, message: 'OK', data: { is_sign: false, total_sign_day: 5 } });
        }
        if (url.includes('/luna/sign')) {
            signCalls++;
            if (signCalls === 1) return jsonResp({ retcode: -100, message: '登录状态失效' });
            return jsonResp({
                retcode: 0, message: 'OK',
                data: { total_sign_day: 6, awards: [{ name: '原石', cnt: 20 }] },
            });
        }
        if (url.includes('app/exchange')) {
            exchangeCalls++;
            return exchangeOk(JSON.parse(body).dst_token_type);
        }
        throw new Error('unexpected url ' + url);
    });
    check('签到成功', out.logs.some((l) => l.includes('signed')), out.logs.join('\n'));
    check('sign 被调 2 次（旧 + 新）', signCalls === 2, 'signCalls=' + signCalls);
    check('只续期一次', exchangeCalls === 2, 'exchangeCalls=' + exchangeCalls);
    check('账号库 cookie 已更新', String(out.store.accounts[UID].cookie).includes('v2_NEW_4'));
}

// ---------- 7) 两个游戏共用一次续期 ----------

console.log('\n=== 用例7: 同账号两游戏 → 共用一次续期（不重复刷） ===');
{
    settings.enabledGames = ['原神', '星穹铁道'];
    let exchangeCalls = 0;
    const out = await runCase('7', (method, url, body) => {
        if (url.includes('getUserGameRolesByCookie')) {
            return jsonResp({ retcode: -100, message: '登录状态失效' });
        }
        if (url.includes('app/exchange')) {
            exchangeCalls++;
            return exchangeOk(JSON.parse(body).dst_token_type);
        }
        throw new Error('unexpected url ' + url);
    });
    settings.enabledGames = ['原神'];
    check('两个游戏各触发 invalid', out.logs.filter((l) => l.includes('invalid')).length === 2, out.logs.join('\n'));
    check('exchange 只调 2 次（一次续期 = 两票）', exchangeCalls === 2, 'exchangeCalls=' + exchangeCalls);
}

// ---------- 8) 全部已存账号都签到（含 UID 不匹配账号） ----------

console.log('\n=== 用例8: 自动模式 → 账号库里全部账号都签到（不受当前游戏 UID 限制） ===');
{
    const UID2 = '354710245';
    const UID3 = '111222333';
    function accOf(uid, mid, cookie) {
        return {
            uid, mid, stoken: 'v2_src_' + uid,
            cookie: cookie || 'ltuid_v2=' + uid + '; cookie_token_v2=CK; ltoken_v2=LT',
            deviceId: 'dev_' + uid, nickname: '号' + uid,
            gameUids: [], createdAt: 1, lastLoginAt: 1, lastSignAt: 1, lastRefreshAt: 0,
        };
    }
    const accounts = {};
    accounts[UID] = accOf(UID, MID);          // 当前游戏 UID 关联的号
    accounts[UID2] = accOf(UID2, 'mid2');     // 未关联当前游戏 UID 的号
    accounts[UID3] = accOf(UID3, 'mid3');     // 另一个号
    let signCalls = 0;
    const out = await runCase('8', (method, url, body) => {
        if (url.includes('getUserGameRolesByCookie')) {
            // 每个账号下都有原神角色（角色 UID 各不相同）
            return jsonResp({
                retcode: 0, message: 'OK',
                data: { list: [{ game_uid: GAME_UID, region: 'cn_gf01', nickname: '旅行者' }] },
            });
        }
        if (url.includes('/luna/info')) {
            return jsonResp({ retcode: 0, message: 'OK', data: { is_sign: false, total_sign_day: 5 } });
        }
        if (url.includes('/luna/sign')) {
            signCalls++;
            return jsonResp({ retcode: 0, message: 'OK', data: { total_sign_day: 6 } });
        }
        throw new Error('unexpected url ' + url);
    }, { accounts });
    check('3 个账号都发起了签到（sign 调 3 次）', signCalls === 3, 'signCalls=' + signCalls);
    check('日志列出「本次将给账号库里全部 3 个账号签到」', out.logs.some((l) => l.includes('本次将给账号库里全部 3 个账号签到')), out.logs.join('\n'));
    check('日志出现 3 个账号的处理段落', out.logs.filter((l) => l.includes('--- 账号 ')).length === 3, out.logs.join('\n'));
    check('通知含 3/3 成功', out.notifications.some((n) => n.includes('3/3 成功')), out.notifications.join('\n'));
    check('未关联 UID 的号也签了（UID2 有处理段落且 signed）',
        out.logs.some((l) => l.includes('--- 账号 ' + UID2)) &&
        out.logs.filter((l) => l.includes('signed')).length === 3,
        out.logs.join('\n'));
}

// ---------- 9) 空账号库 ----------

console.log('\n=== 用例9: 账号库为空 → 提示去添加账号，不发请求 ===');
{
    let httpCalls = 0;
    const out = await runCase('9', (method, url) => {
        httpCalls++;
        throw new Error('empty store should not call http: ' + url);
    }, { accounts: {} });
    check('没有发出任何 HTTP 请求', httpCalls === 0, 'httpCalls=' + httpCalls);
    check('通知提示去「账号管理.bat」添加', out.notifications.some((n) => n.includes('账号管理.bat')), out.notifications.join('\n'));
}

console.log('\n===== 汇总: PASS=' + pass + ' FAIL=' + fail + ' =====');
process.exit(fail ? 1 : 0);


