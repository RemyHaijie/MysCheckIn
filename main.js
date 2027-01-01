// ============================================================================
// 米游社签到 MysCheckIn
//
// 日常运行：给账号库（local/accounts.json）里【所有已存账号】逐个签到
//           （当前游戏 UID 只读出来打日志，不再作为筛选条件）
// 账号管理：双击脚本目录里的「账号管理.bat」打开浏览器页面查看/添加账号
//           （accounts.html + tools/accounts_server.ps1，本机 127.0.0.1 服务，不依赖 BGI 本体）
//
// 关键设计（为什么这么做）：
//   1. BGI 的 http.request 返回的 headers 是 Dictionary<string,string>，
//      多条 Set-Cookie 会被折叠成第一条（实测 ToDictionary(First)，见 Http.cs:107）。
//   2. 扫码必须走 App 通道：确认后 v2 stoken 在响应体 data.tokens 里，
//      BGI 能正常读到；再用 session/app/exchange 换 ltoken_v2 / cookie_token_v2 即可签到。
//      Web 通道的凭据只在 Set-Cookie 里（读不全），且 ticket 确认后立即失效，走不通。
//   3. 凭据入库前必须校验：只有 cookie_token / ltoken 才是签到接口认的凭据。
//      只有 stoken 的是「假凭据」，签到必报 -100。
//   4. 用「米游社账号 uid」做主键；游戏 UID 仍记录在 gameUids 里（用于日志对照/诊断），
//      但签到范围固定为「全部已存账号」，不按当前游戏 UID 过滤。
//   5. 所有网络请求前置 JS HTTP 权限校验，manifest 里已声明 http_allowed_urls。
//   6. cookie_token_v2 约 48h 过期：遇到 -100 时用账号库里的 stoken 自动续期并重试一次
//      （lib/mys.js → refreshCookie，每账号每轮最多续期一次）。
// ============================================================================

import { createClient, GAMES, makeDeviceId, isTransientNetError, netErrorHint } from './lib/mys.js';
import {
    loadStore,
    saveStore,
    findByGameUid,
    linkGameUid,
    upsertAccount,
    listAccounts,
    freshStore,
} from './lib/store.js';

// ---------- 配置 ----------

// 默认要签到的游戏。与 settings.json 的 default 保持一致：只有原神。
// 星铁 / 绝区零需要用户自己在该配置项里勾上——对没有该游戏的账号，
// 勾着它只会每次多出一条「该账号下没有此游戏的角色」的噪音。
const DEFAULT_ENABLED_GAMES = ['原神'];

/**
 * 把 BGI 传进来的 multi-checkbox 值转成真正的 JS 字符串数组。
 *
 * 🔴🔴 必须用 Array.from / spread，**不能用 Array.prototype.slice.call**：
 *     `settings` 是 .NET 的 ExpandoObject，multi-checkbox 的值是 .NET 的
 *     `List<string>`，ClearScript 暴露给 JS 的是一个「有 Count 和索引器、
 *     但没有 length 属性」的代理对象。`Array.prototype.slice.call` 靠读
 *     `.length` 决定拷贝多少个 → 读到 undefined（当 0）→ **返回空数组**，
 *     表现为「明明勾选了游戏却回答『没有启用任何游戏』」。
 *     Array.from / [...] 走的是迭代器协议，能正确拿到全部元素。
 */
function toStrArray(v) {
    if (v === undefined || v === null) return null;
    let arr = [];
    try {
        arr = Array.from(v);
    } catch (e) {
        arr = [];
    }
    // 🔴 兜底：Array.from 遇到「没有迭代器也没有 length」的代理对象不会报错，
    //    而是静默返回 []（Array.from 对 array-like 读 .length，读不到当 0）。
    //    此时用 .Count（.NET 集合的真实数量）+ 索引器手动取一遍。
    //    只有 Count 明显大于已取得的数量才走这条路，避免误判正常数组。
    try {
        const n = typeof v.Count === 'number' ? v.Count : -1;
        if (n > arr.length) {
            const manual = [];
            for (let i = 0; i < n; i++) manual.push(String(v[i]));
            if (manual.length > arr.length) arr = manual;
        }
    } catch (e2) {}
    return arr.map(function (x) {
        return String(x);
    });
}

function readSettings() {
    const s = typeof settings !== 'undefined' ? settings : {};
    const enabledGames = toStrArray(s.enabledGames);
    return {
        // 🔴 用 !== undefined 判断「用户从未打开过自定义配置」，不要用 .length：
        //    用户主动把三个游戏全取消勾选时 enabledGames 是 []（length 为 0），
        //    那是「一个都不签」的明确意图，不能悄悄回退到默认的原神。
        enabledGames: enabledGames !== null ? enabledGames : DEFAULT_ENABLED_GAMES.slice(),
        manualCookie: s.manualCookie != undefined ? String(s.manualCookie).trim() : '',
        action: s.action != undefined ? String(s.action) : '自动',
        notify: (s.notify != undefined ? String(s.notify) : '是') !== '否',
        randomDelay: (s.randomDelay != undefined ? String(s.randomDelay) : '否') === '是',
        actIdOverride: s.actIdOverride != undefined ? String(s.actIdOverride).trim() : '',
    };
}

/** 解析 actIdOverride："原神=e2023...;星穹铁道=e2023..." */
function applyActIdOverride(text) {
    if (!text) return;
    const parts = text.split(/[;\n]+/);
    for (const p of parts) {
        const i = p.indexOf('=');
        if (i <= 0) continue;
        const name = p.slice(0, i).trim();
        const id = p.slice(i + 1).trim();
        if (GAMES[name] && id) GAMES[name].actId = id;
    }
}

function notify(title, body) {
    const text = title + (body ? '\n' + body : '');
    try {
        log.info(text);
    } catch (e) {}
    try {
        if (typeof notification !== 'undefined' && notification.send) notification.send(text);
    } catch (e) {}
}

// ---------- 扫码登录 ----------

/**
 * 轮询扫码状态直到确认。
 * 返回 { stoken, uid, mid, nickname } 或 null（用户取消/超时）
 *
 * 凭据来源优先级：
 *   1. data.tokens 里 token_type == 1 的 token（App 通道，这是 SToken）
 *   2. data.user_info.aid / mid（账号 ID）
 *   3. Set-Cookie（Web 通道，但 BGI 只能拿到第一条，通常只有 aliyungf_tc）
 */
async function waitForScan(mys, windowId, deviceId, channel, ticket, timeoutMs) {
    const start = Date.now();
    let lastStatus = '';

    while (Date.now() - start < timeoutMs) {
        let r;
        try {
            r = await mys.queryQR(deviceId, channel, ticket);
        } catch (e) {
            // 网络抖动不算失败，稍后重试
            await sleep(1500);
            continue;
        }

        if (r.status === 'Expired') return { canceled: true, reason: '二维码已过期' };
        if (r.status === 'Canceled') return { canceled: true, reason: '已在手机上取消' };
        if (r.status === 'Error') {
            // -3503 是风控，可重试；其它当失败
            if (r.raw && (r.raw.retcode === -3503 || r.raw.retcode === -3101)) {
                await sleep(2000);
                continue;
            }
            return { canceled: true, reason: '查询失败 retcode=' + (r.raw ? r.raw.retcode : '?') + ' ' + (r.raw ? r.raw.message : '') };
        }

        if (r.status !== lastStatus && windowId) {
            lastStatus = r.status;
            if (r.status === 'Scanned') {
                sendToWindow(windowId, '/status', { text: '已扫描，请在手机上点击「确认登录」', level: 'ok' });
            }
        }

        if (r.status === 'Confirmed') {
            // App 通道的 v2 stoken 在响应体 data.tokens 里，正常一次就能拿到。
            // 偶尔会晚一步下发，所以重试几次补捞。
            //
            // 🔴 注意：ticket 一旦 Confirmed 就变为一次性（再查会返回 Expired），
            // 所以重试窗口很短，拿不到就得让用户重新扫码，不能死等。
            let cred = extractCredential(r.data, r.setCookie);
            const need = () => !cred || !cred.stoken || !cred.mid || !cred.uid;

            for (let i = 0; i < 3 && need(); i++) {
                await sleep(1200);
                let again;
                try {
                    again = await mys.queryQR(deviceId, channel, ticket);
                } catch (e) {
                    continue;
                }
                if (again.status !== 'Confirmed') continue;
                cred = extractCredential(again.data, again.setCookie);
            }

            // 统一打上 confirmed 标记：上层据此决定「已有凭据可直接用」还是「需要换票」
            const out = cred || { stoken: null, uid: null, mid: null, nickname: '', cookie: null };
            out.confirmed = true;
            return out;
        }

        await sleep(1500);
    }
    return { canceled: true, reason: '等待超时' };
}

/** 从 downloadQR 的 Confirmed 结果里挖凭据 */
function extractCredential(data, setCookie) {
    const out = { stoken: null, uid: null, mid: null, nickname: '', cookie: null };

    if (data) {
        const ui = data.user_info || {};
        out.uid = ui.aid || ui.uid || ui.account_id || null;
        out.mid = ui.mid || null;
        out.nickname = ui.nickname || ui.nick_name || '';

        // App 通道：tokens 数组里 token_type=1 就是 v2 stoken
        if (Array.isArray(data.tokens) && data.tokens.length) {
            let looseLtoken = null;
            for (const t of data.tokens) {
                if (!t || typeof t !== 'object' || !t.token) continue;
                const ty = String(t.token_type);
                if (ty === '1') out.stoken = t.token;
                // 有些实现会把 ltoken 放在 token_type=2
                if (ty === '2' && t.token) looseLtoken = String(t.token);
            }
            // 兜底：只有一个 token 且类型不是 1/2 时，按惯例它就是 stoken
            // （MiyoQian 就是直接取 tokens[0]，不校验类型）
            if (!out.stoken && !looseLtoken && data.tokens.length === 1) {
                const only = data.tokens[0];
                if (only && only.token) out.stoken = String(only.token);
            }
            // 🔴 单独一个 ltoken 不能直接当 cookie 用：inspectCookie 会判「可用」从而
            // 跳过换票，却存下没有 ltuid_v2 / account_id_v2 的残缺凭据。
            // 既然这里已经能拿到 uid/mid，就一次性把六字段补齐。
            if (looseLtoken && out.uid) {
                const pairs = ['ltoken_v2=' + looseLtoken, 'ltuid_v2=' + out.uid, 'account_id_v2=' + out.uid];
                if (out.mid) {
                    pairs.push('ltmid_v2=' + out.mid);
                    pairs.push('account_mid_v2=' + out.mid);
                }
                out.cookie = pairs.join('; ');
            }
        }
    }

    // Web 通道：凭据在 Set-Cookie（BGI 只给第一条，能拿多少算多少）
    const sc = setCookie ? parseSetCookie(setCookie) : null;
    if (sc) {
        if (!out.stoken && sc.stoken) out.stoken = sc.stoken;
        if (!out.uid && (sc.ltuid_v2 || sc.ltuid || sc.account_id_v2 || sc.account_id)) {
            out.uid = sc.ltuid_v2 || sc.ltuid || sc.account_id_v2 || sc.account_id;
        }
        if (!out.mid && (sc.ltmid_v2 || sc.mid || sc.account_mid_v2)) {
            out.mid = sc.ltmid_v2 || sc.mid || sc.account_mid_v2;
        }
        const pairs = [];
        for (const k of [
            'cookie_token', 'cookie_token_v2', 'ltoken', 'ltoken_v2',
            'ltuid', 'ltuid_v2', 'account_id', 'account_id_v2',
            'mid', 'ltmid_v2', 'account_mid_v2', 'stoken',
        ]) {
            if (sc[k]) pairs.push(k + '=' + sc[k]);
        }
        if (pairs.length) out.cookie = pairs.join('; ');
    }

    if (!out.uid) return null;
    return out;
}

/** 解析单条或多条 Set-Cookie 文本 */
function parseSetCookie(text) {
    if (!text) return null;
    const out = {};
    // 多条会以 ", name=" 形式拼接；先按此切开再逐条解析首段
    const chunks = String(text).split(/,(?=\s*[A-Za-z_][A-Za-z0-9_]*=)/);
    for (const c of chunks) {
        const first = c.split(';')[0];
        const eq = first.indexOf('=');
        if (eq <= 0) continue;
        const k = first.slice(0, eq).trim();
        const v = first.slice(eq + 1).trim();
        // 过滤 CDN 会话 cookie，它没有认证价值
        if (k === 'aliyungf_tc') continue;
        if (k && v) out[k] = v;
    }
    return out;
}

function sendToWindow(windowId, url, data) {
    try {
        htmlMask.send(windowId, url, JSON.stringify(data));
    } catch (e) {}
}

/**
 * 完整扫码流程。返回 { accountKey, account } 或 null
 *
 * 🔴 通道选择（2026-12 实测，绕了一大圈才定下来）：
 *   App 通道（token_types=1）只下发 SToken。而米游社已停用「SToken 换 cookie_token/ltoken」
 *   的两个接口，所以 App 通道拿到的 SToken 是【死凭据】，签到必然 -100。
 *   → 必须走 Web 通道（token_types=4），它直接下发 ltoken_v2 / cookie_token_v2。
 *
 *   Web 通道的凭据只在 Set-Cookie 里（data.tokens 恒为空），而 BGI 的 Http.cs 只读
 *   response.Headers 的第一个值，一次只能看到一条 Set-Cookie。
 *   突破口：CDN 不重发客户端已持有的 cookie。把已拿到的 cookie 回传，
 *   下一次就能看到「下一条」→ 逐条把所有凭据剥回来（mys.peelCredentials）。
 *
 *   实测数据：带 aliyungf_tc 再请求，Set-Cookie 条数从 1 变 0，证明剥离可行。
 */
async function scanLogin(mys, store, deviceId) {
    // 🔴 必须 App 通道优先（2026-12-26 实测）：
    // App 通道扫码后 v2 stoken 在响应体 data.tokens 里，BGI 能正常读到；
    // 再用 session/app/exchange 换 ltoken_v2 / cookie_token_v2 即可签到。
    // Web 通道凭据只在 Set-Cookie（BGI 读不全），且 ticket 确认后立即失效，走不通。
    let channel = null;
    let qr = null;
    const errors = [];
    for (const ch of ['app', 'web']) {
        try {
            qr = await mys.createQR(deviceId, ch);
            channel = ch;
            break;
        } catch (e) {
            errors.push(ch + ': ' + (e && e.message ? e.message : e));
            log.warn('创建二维码失败（' + ch + ' 通道）：' + (e && e.message ? e.message : e));
        }
    }
    if (!qr) {
        log.error('无法创建登录二维码：' + errors.join(' / '));
        return null;
    }
    if (channel === 'web') {
        log.warn('App 通道建码失败，退回 Web 通道。注意：Web 通道的凭据只在 Set-Cookie 里，' +
            '而 BGI 读不全多条 Set-Cookie，扫码后很可能无法签到。建议稍后重试。');
    }

    let windowId = null;
    try {
        windowId = htmlMask.show('qr.html', 'mys-qr-login');
        htmlMask.setClickThrough(windowId, false);
    } catch (e) {
        log.error('弹出二维码窗口失败：' + (e && e.message ? e.message : e));
        return null;
    }

    // 等窗口加载完再推二维码
    await sleep(600);
    sendToWindow(windowId, '/qr', { url: qr.url });
    sendToWindow(windowId, '/status', { text: '请用米游社 App 扫描二维码', level: '' });

    log.info('已弹出二维码，等待扫码（2 分钟超时）');
    const cred = await waitForScan(mys, windowId, deviceId, channel, qr.ticket, 120000);

    if (!cred || cred.canceled) {
        try {
            htmlMask.close(windowId);
        } catch (e) {}
        log.warn('扫码未完成：' + ((cred && cred.reason) || '未知原因'));
        return null;
    }

    // 确认登录后：用 v2 stoken 换 ltoken_v2 / cookie_token_v2。
    // （不要试图反复查询 ticket 去剥 Set-Cookie —— 确认后 ticket 立即失效，见 peelCredentials 注释。）
    sendToWindow(windowId, '/status', { text: '已确认，正在换取登录凭据…', level: 'ok' });

    let cookie = cred.cookie || '';
    let uid = cred.uid || '';
    let info = mys.inspectCookie(cookie);

    // 主路径：stoken 换票（session/app/exchange）
    if (!info.usable && cred.stoken) {
        log.info('正在用 stoken 换取签到凭据…');
        const derived = await mys.deriveCookie(deviceId, cred.stoken, uid, cred.mid);
        if (derived) {
            cookie = derived;
            info = mys.inspectCookie(cookie);
            if (info.usable) log.info('换取成功（ltoken_v2 + cookie_token_v2）');
        }
    }

    try {
        htmlMask.close(windowId);
    } catch (e) {}

    // 最终判定：没有 cookie_token / ltoken 就绝不入库
    if (!info.usable) {
        let why;
        if (!cred.stoken) {
            why = '扫码结果里没有 stoken（通道 ' + channel + '）';
        } else if (!cred.mid) {
            why = '扫码结果里缺少 mid，v2 stoken 换票必须同时有 mid';
        } else {
            why = 'stoken 换票失败，通常是 stoken 已过期，或该账号需要重新验证';
        }
        log.error('扫码登录失败：' + why + '。请重试，或改用手动 Cookie。');
        return null;
    }

    uid = uid || info.uid || cred.uid || '';
    if (!uid) {
        log.error('拿到凭据但缺少账号 uid，无法入库');
        return null;
    }

    const accountKey = String(uid);
    const acc = upsertAccount(store, accountKey, {
        mid: cred.mid || '',
        stoken: cred.stoken || '',
        cookie,
        deviceId,
        nickname: cred.nickname || '',
        lastLoginAt: Date.now(),
    });
    saveStore(file, store);

    log.info('登录成功：账号 ' + accountKey + (cred.nickname ? '（' + cred.nickname + '）' : '') +
        '，凭据含 ' + (info.hasCookieToken ? 'cookie_token ' : '') + (info.hasLtoken ? 'ltoken' : ''));
    return { accountKey, account: acc };
}

// ---------- 签到 ----------

/**
 * 给一个账号下的某游戏签到。
 * 返回 { game, uid, region, result, detail }
 *   result: 'signed' | 'already' | 'invalid' | 'skip' | 'error'
 */
async function signGame(mys, account, game, targetGameUid, session) {
    const g = GAMES[game];
    const deviceId = account.deviceId || makeDeviceId();

    /**
     * 凭据被拒（-100）时尝试用 stoken 自动续期，每账号每轮最多一次。
     * 返回 true 表示拿到了新 cookie（account.cookie 已就地更新）。
     */
    async function renewIfPossible() {
        if (!session || session.refreshed) return false;
        session.refreshed = true;
        if (!account.stoken || !account.mid || !account.uid) {
            const miss = !account.stoken ? 'stoken' : (!account.mid ? 'mid' : 'uid');
            session.refreshError = '缺少 ' + miss;
            log.warn('  无法自动续期：账号库里缺少 ' + miss);
            return false;
        }
        log.info('  凭据已失效，正在用 stoken 自动续期…');
        let r;
        try {
            r = await mys.refreshCookie(deviceId, account.stoken, String(account.mid), String(account.uid));
        } catch (e) {
            session.refreshError = e && e.message ? e.message : String(e);
            log.warn('  自动续期异常：' + session.refreshError);
            return false;
        }
        if (!r || !r.ok) {
            session.refreshError = (r && r.error) || '续期失败';
            log.warn('  自动续期失败：' + session.refreshError);
            return false;
        }
        account.cookie = r.cookie;
        account.lastRefreshAt = Date.now();
        session.refreshedOk = true;
        log.info('  自动续期成功（cookie_token_v2 + ltoken_v2 已更新）');
        return true;
    }

    /** 给「凭据失效」的 detail 补上续期结论，区分「已续期仍失效」与「续期失败」 */
    function invalidDetail(base) {
        if (session && session.refreshed) {
            if (session.refreshedOk) {
                return base + '（已用 stoken 自动续期，但仍被拒绝：stoken 可能已过期，需重新扫码）';
            }
            return base + '（自动续期失败：' + (session.refreshError || '未知原因') + '，需重新扫码）';
        }
        return base;
    }

    // 1. 先验证 cookie 是否还有效，并拿到角色列表
    let rolesRes = await mys.getRoles(deviceId, account.cookie, g.biz);
    if (!rolesRes.ok && rolesRes.retcode === -100) {
        if (await renewIfPossible()) {
            rolesRes = await mys.getRoles(deviceId, account.cookie, g.biz);
        }
    }
    if (!rolesRes.ok) {
        if (rolesRes.retcode === -100) {
            // 区分「凭据本身不完整」和「真的过期了」，否则用户只会反复重扫码却无效
            const info = mys.inspectCookie(account.cookie);
            let detail;
            if (!info.usable) {
                detail = '账号库里的凭据不完整（缺 cookie_token / ltoken，只有 stoken）。' +
                    '请双击脚本目录里的「账号管理.bat」重新添加该账号';
            } else {
                detail = invalidDetail(
                    'Cookie 已失效（' + rolesRes.message + '），请双击脚本目录里的「账号管理.bat」重新添加该账号'
                );
            }
            return { game, uid: targetGameUid, result: 'invalid', detail, autoRefreshed: !!(session && session.refreshedOk) };
        }
        return { game, uid: targetGameUid, result: 'error', detail: rolesRes.message || ('retcode=' + rolesRes.retcode) };
    }

    if (!rolesRes.list.length) {
        return { game, uid: targetGameUid, result: 'skip', detail: '该账号下没有此游戏的角色' };
    }

    // 2. 默认签该账号下【全部角色】（main 调用时 targetGameUid 恒为空）；
    //    只有显式传入 targetGameUid 时才按角色过滤（保留该能力供将来按单角色签到用）
    const targets = targetGameUid && targetGameUid !== '0'
        ? rolesRes.list.filter((r) => String(r.game_uid) === String(targetGameUid))
        : rolesRes.list;

    if (!targets.length) {
        return {
            game,
            uid: targetGameUid,
            result: 'skip',
            detail: '账号下的角色 UID 与当前游戏 UID 不匹配（已有：' +
                rolesRes.list.map((r) => r.game_uid).join(',') + '）',
        };
    }

    const results = [];
    for (const role of targets) {
        const uid = String(role.game_uid);
        const region = role.region;

        // 3. 查今日状态，已签就直接跳过（省一次写请求）
        let info = null;
        try {
            info = await mys.getSignInfo(deviceId, account.cookie, game, g.actId, region, uid);
        } catch (e) {
            // 查状态失败不致命，继续尝试签到
        }
        // 换到新凭据后如果状态查询仍被拒，再续期一次没意义（每账号每轮只续一次）→ 直接判失效
        if (info && info.retcode === -100 && await renewIfPossible()) {
            try {
                info = await mys.getSignInfo(deviceId, account.cookie, game, g.actId, region, uid);
            } catch (e) {}
        }

        if (info && info.retcode === 0 && info.data && info.data.is_sign) {
            results.push({
                uid, region, result: 'already',
                detail: '今日已签到（累计 ' + (info.data.total_sign_day || '?') + ' 天）',
            });
            continue;
        }
        if (info && info.retcode === -100) {
            results.push({ uid, region, result: 'invalid', detail: invalidDetail('Cookie 已失效') });
            continue;
        }
        // first_bind=true 需要先在米游社手动签一次
        if (info && info.retcode === 0 && info.data && info.data.first_bind) {
            results.push({
                uid, region, result: 'skip',
                detail: '首次绑定需在米游社 App 手动签到一次后脚本才能代签',
            });
            continue;
        }

        // 4. 执行签到
        let sr = await mys.doSign(deviceId, account.cookie, game, g.actId, region, uid);
        if (sr.retcode === -100 && await renewIfPossible()) {
            try {
                sr = await mys.doSign(deviceId, account.cookie, game, g.actId, region, uid);
            } catch (e) {
                results.push({ uid, region, result: 'error', detail: e && e.message ? e.message : String(e) });
                continue;
            }
        }

        if (sr.retcode === 0) {
            let award = '';
            if (sr.data && Array.isArray(sr.data.awards) && sr.data.awards.length) {
                award = sr.data.awards.map((a) => a.name + '×' + a.cnt).join('、');
            }
            results.push({
                uid, region, result: 'signed',
                detail: '签到成功' + (award ? '：' + award : '') +
                    (sr.data && sr.data.total_sign_day ? '（累计 ' + sr.data.total_sign_day + ' 天）' : ''),
            });
        } else if (sr.retcode === -5003) {
            results.push({ uid, region, result: 'already', detail: '今日已签到' });
        } else if (sr.retcode === -100) {
            results.push({ uid, region, result: 'invalid', detail: invalidDetail('Cookie 已失效，需重新扫码登录') });
        } else if (sr.retcode === 10001) {
            results.push({ uid, region, result: 'error', detail: 'act_id 可能已过期，请在设置里更新 actIdOverride' });
        } else {
            results.push({ uid, region, result: 'error', detail: 'retcode=' + sr.retcode + ' ' + sr.message });
        }
    }

    // 合并多角色结果：只要有一个成功就算成功
    const rank = { signed: 3, already: 2, skip: 1, invalid: 0, error: 0 };
    let best = results[0];
    for (const r of results) if (rank[r.result] > rank[best.result]) best = r;
    return {
        game,
        uid: best.uid,
        region: best.region,
        result: best.result,
        detail: results.map((r) => (results.length > 1 ? '[' + r.uid + '] ' : '') + r.detail).join('； '),
        all: results,
        autoRefreshed: !!(session && session.refreshedOk),
    };
}

// ---------- 手动凭据 ----------

/**
 * 处理用户手动粘贴的 Cookie/SToken。
 * 支持多行，每行一个账号。
 */
async function importManualCredentials(mys, store, text) {
    const lines = String(text || '')
        .split(/[\r\n]+/)
        .map((s) => s.trim())
        .filter(Boolean);
    const added = [];

    for (const line of lines) {
        const parsed = mys.parseCredentialText(line);
        if (!parsed) continue;

        const deviceId = makeDeviceId();
        let cookie = parsed.cookie;
        let uid = parsed.uid;
        let mid = parsed.mid;

        // 没有 uid 但 Cookie 里也没有 → 从角色接口反推
        if (!uid && parsed.stoken) {
            log.warn('这段凭据里没有账号 uid，无法定位账号，跳过：' + line.slice(0, 40) + '…');
            continue;
        }

        // 有 stoken 就派生一份完整 cookie（比手动粘贴的更全）
        if (parsed.stoken && uid) {
            const derived = await mys.deriveCookie(deviceId, parsed.stoken, uid, mid);
            // 🔴 deriveCookie 现在拿不到票就返回 null，不能覆盖用户手贴的 cookie
            if (derived) cookie = derived;
        }

        if (!cookie) continue;

        // 🔴 入库前必须判定 Cookie 里有没有 cookie_token / ltoken。
        // 只有 stoken 的 Cookie 看似凭据、实则签到必报 -100。
        const info = mys.inspectCookie(cookie);
        if (!info.usable) {
            log.warn('这段凭据里没有 cookie_token / ltoken（只有 stoken 或其它字段），' +
                '签到会被拒绝。请从浏览器 DevTools 复制完整 Cookie：' + line.slice(0, 40) + '…');
            continue;
        }

        // 验证一下能否拉到角色，顺便建立 gameUid 索引
        const gameUids = [];
        let nickname = '';
        for (const name of Object.keys(GAMES)) {
            try {
                const r = await mys.getRoles(deviceId, cookie, GAMES[name].biz);
                if (r.ok) {
                    for (const role of r.list) {
                        const gu = String(role.game_uid);
                        if (gameUids.indexOf(gu) < 0) gameUids.push(gu);
                        if (!nickname && role.nickname) nickname = role.nickname;
                    }
                }
            } catch (e) {}
        }

        if (!gameUids.length) {
            log.warn('凭据无法获取任何角色（可能已失效）：' + line.slice(0, 40) + '…');
            continue;
        }

        upsertAccount(store, uid, {
            mid: mid || '',
            stoken: parsed.stoken || '',
            cookie,
            deviceId,
            nickname,
            gameUids,
            lastLoginAt: Date.now(),
        });
        added.push({ uid, nickname, gameUids });
        log.info('已导入账号 ' + uid + (nickname ? '（' + nickname + '）' : '') + '，游戏UID：' + gameUids.join(','));
    }

    if (added.length) saveStore(file, store);
    return added;
}

// ---------- 主流程 ----------

/**
 * 把底层异常翻译成用户能直接照做的话。
 *
 * 这个脚本最容易让人卡住的两个失败点，报错原文都不点明该干什么：
 *   1. 没开「JS HTTP权限」→ 提示去调度器重新启用（改过 http_allowed_urls 会失效）
 *   2. Content-Type 带参数 → 提示这是脚本内部问题（已在 v1.4.2 修复，留作兜底）
 */
function explainError(raw) {
    const msg = String(raw || '');
    if (msg.indexOf('不允许使用HTTP请求') >= 0 || msg.indexOf('JS HTTP权限') >= 0) {
        return (
            msg +
            '\n\n👉 解决办法：BGI 调度器里选中本脚本 → 右键「修改通用设置」→ ' +
            '把「JS HTTP权限」改为「启用」→ 关闭对话框后重跑。' +
            '\n（BGI 一旦发现 manifest.json 的 http_allowed_urls 有变化，' +
            '就会自动作废之前的授权，需要重新启用一次。）'
        );
    }
    if (msg.indexOf('不允许请求此URL') >= 0 || msg.indexOf('http_allowed_urls') >= 0) {
        return (
            msg +
            '\n\n👉 请求的域名不在 manifest.json 的 http_allowed_urls 白名单里。' +
            '补上对应域名后，还要回调度器重新启用一次「JS HTTP权限」。'
        );
    }
    if (msg.indexOf('format of value') >= 0 && msg.indexOf('invalid') >= 0) {
        return (
            msg +
            '\n\n👉 这是脚本内部把 Content-Type 写成带参数形式（如 application/json;charset=utf-8）' +
            '导致的，BGI 的 .NET 侧不接受带参数的 media type。请更新脚本到 v1.4.2 或更高版本。'
        );
    }
    // 网络/代理类失败：和脚本参数无关，必须把「去哪儿关代理」说清楚，
    // 否则「由于目标计算机积极拒绝」会让人以为脚本坏了。
    if (isTransientNetError(msg) || msg.indexOf('网络请求失败') >= 0) {
        return msg.indexOf('👉') >= 0 ? msg : msg + netErrorHint();
    }
    return msg;
}

(async function main() {
    try {
        await run();
    } catch (e) {
        const msg = explainError(e && e.message ? e.message : String(e));
        try {
            log.error('米游社签到异常终止：' + msg + (e && e.stack ? '\n' + e.stack : ''));
        } catch (x) {}
        try {
            if (typeof notification !== 'undefined' && notification.send) {
                notification.send('米游社签到失败\n' + msg);
            }
        } catch (x) {}
    }
})();

async function run() {
    const cfg = readSettings();
    applyActIdOverride(cfg.actIdOverride);

    const mys = createClient({ http, log, sleep });
    let store = loadStore(file);

    // 0) 迁移：清掉旧版本存下的废凭据
    //    旧版 deriveCookie 换不到票时仍返回「只含 stoken」的 Cookie，被当成成功入库。
    //    这种凭据签到必报 -100，留着只会让人反复重试。这里直接剔除并提示重扫。
    let purged = 0;
    for (const key of Object.keys(store.accounts)) {
        const a = store.accounts[key];
        if (!a || !a.cookie) continue;
        if (!mys.inspectCookie(a.cookie).usable) {
            delete store.accounts[key];
            purged++;
        }
    }
    if (purged) {
        try { saveStore(file, store); } catch (e) {}
        log.warn('已清除 ' + purged + ' 个旧版存下的不完整凭据（缺 cookie_token / ltoken），需要重新扫码。');
    }

    // 1) 手动凭据
    if (cfg.manualCookie) {
        log.info('检测到手动填写的凭据，正在导入…');
        await importManualCredentials(mys, store, cfg.manualCookie);
    }

    // 2) 查看账号列表
    if (cfg.action === '查看账号列表') {
        const list = listAccounts(store);
        if (!list.length) {
            notify('米游社签到', '还没有任何账号，请双击脚本目录里的「账号管理.bat」添加。');
            return;
        }
        const lines = list.map((a) => {
            const gone = a.gameUids && a.gameUids.length ? a.gameUids.join('/') : '（无游戏角色）';
            return '· ' + a.uid + (a.nickname ? ' ' + a.nickname : '') + ' → 游戏UID ' + gone;
        });
        notify('米游社账号列表（共 ' + list.length + ' 个）', lines.join('\n'));
        return;
    }

    // 3) 仅扫码登录
    if (cfg.action === '仅扫码登录新账号') {
        const r = await scanLogin(mys, store, makeDeviceId());
        if (!r) {
            notify('米游社扫码登录', '未完成登录。');
            return;
        }
        // 登录后顺手补全 gameUids
        try {
            const acc = r.account;
            for (const name of Object.keys(GAMES)) {
                const rr = await mys.getRoles(acc.deviceId, acc.cookie, GAMES[name].biz);
                if (rr.ok) for (const role of rr.list) linkGameUid(store, r.accountKey, role.game_uid);
            }
            saveStore(file, store);
        } catch (e) {}
        notify('米游社扫码登录', '登录成功，账号 ' + r.accountKey + '。现在可以运行签到了。');
        return;
    }

    // 4) 读当前游戏 UID（仅用于日志对照；读不到不影响批量签到）
    let currentGameUid = '';
    try {
        const u = await genshin.uid();
        if (u && String(u) !== '0') currentGameUid = String(u);
    } catch (e) {
        log.warn('读取当前游戏 UID 失败：' + (e && e.message ? e.message : e));
    }

    // 5) 决定「给谁签」
    //    🔴 固定策略：给账号库里【所有已存账号】签到，不再按当前游戏 UID 只签一个账号。
    //       理由：多账号用户的诉求是「一次运行把每个号都签了」；而原本按 UID 反查时，
    //       游戏没开 / 读到的 UID 未关联 / 只匹配到一个账号，都会悄悄漏签其它账号。
    //   当前游戏 UID 仍会读出来，仅用于日志对照（方便确认这次跑的是哪个号，不再作筛选条件）。
    // 每项形如 { accountKey, account, gameUid }，gameUid 固定为空 = 该账号下所有角色都签
    const targets = [];
    const allAccounts = listAccounts(store);

    if (currentGameUid) {
        const hit = findByGameUid(store, currentGameUid);
        log.info(
            '当前游戏 UID ' + currentGameUid +
            (hit
                ? ' → 账号 ' + hit.accountKey + (hit.account.nickname ? '（' + hit.account.nickname + '）' : '')
                : '（未关联账号，不影响批量签到）')
        );
    } else {
        log.info('未读到当前游戏 UID，直接给账号库里全部账号签到');
    }

    if (!allAccounts.length) {
        const msg = '账号库里还没有账号。\n请双击脚本目录里的「账号管理.bat」添加账号后重试。';
        log.error(msg);
        notify('米游社签到', msg);
        return;
    }

    for (const a of allAccounts) {
        targets.push({ accountKey: String(a.uid), account: a, gameUid: '' });
    }
    log.info('本次将给账号库里全部 ' + targets.length + ' 个账号签到' +
        (targets.length > 1 ? '：' + targets.map((t) => t.accountKey).join('、') : ''));

    // 6) 随机延迟（降低风控）
    if (cfg.randomDelay) {
        const ms = Math.floor(Math.random() * 10 * 60 * 1000);
        log.info('随机延迟 ' + Math.round(ms / 1000) + ' 秒后开始签到…');
        await sleep(ms);
    }

    // 7) 逐账号 × 逐游戏签到
    const games = cfg.enabledGames.filter((g) => GAMES[g]);
    if (!games.length) {
        log.warn('设置里 enabledGames=' + JSON.stringify(cfg.enabledGames) +
            '（原始值类型 ' + (typeof settings !== 'undefined' ? typeof settings.enabledGames : 'n/a') + '）');
        notify('米游社签到', '没有启用任何游戏，请在脚本设置里勾选。');
        return;
    }
    log.info('本次要签到的游戏：' + games.join('、'));

    const results = [];
    // 网络层整体不通时，后面的账号/游戏必然也失败，继续跑只会
    // 让每个游戏各重试 4 次、刷一屏同样的报错，还会拖长脚本耗时。
    let netDown = false;
    for (const t of targets) {
        if (netDown) break;
        const multi = targets.length > 1;
        if (multi) {
            log.info('--- 账号 ' + t.accountKey + (t.account.nickname ? '（' + t.account.nickname + '）' : '') + ' ---');
        }
        // 🔴 续期会话是【账号级】的：同一账号下多个游戏共用一次续期，
        //    否则第一个游戏续期成功、第二个游戏仍拿旧凭据再续一次（每账号每轮只应续一次）。
        const session = { refreshed: false, refreshedOk: false, refreshError: '' };
        for (const g of games) {
            let r;
            try {
                r = await signGame(mys, t.account, g, t.gameUid, session);
            } catch (e) {
                r = {
                    game: g, uid: t.gameUid, result: 'error',
                    detail: e && e.message ? e.message : String(e),
                };
            }
            r.accountKey = t.accountKey;
            r.autoRefreshed = !!(session && session.refreshedOk);
            results.push(r);
            log.info('  ' + g + ' → ' + r.result + '：' + r.detail);

            if (r.autoRefreshed) {
                // 续期拿到的新凭据立刻落盘，避免后续网络中断时丢在内存里
                try { saveStore(file, store); } catch (e) {}
            }

            if (r.result === 'signed') {
                t.account.lastSignAt = Date.now();
            }

            // 连接层失败（拒绝/超时/DNS）跟账号和游戏都无关，整轮直接收工
            if (r.result === 'error' && isTransientNetError(r.detail)) {
                netDown = true;
                log.error('网络不通，已中止本轮签到（剩余账号/游戏未尝试）');
                break;
            }

            // 游戏之间随机停顿，避免特征化
            await sleep(2000 + Math.floor(Math.random() * 3000));
        }
    }

    // 记住本次签到时间
    try {
        saveStore(file, store);
    } catch (e) {}

    // 8) 汇总通知
    const refreshedList = results.filter((r) => r.autoRefreshed);
    const refreshedAccounts = [];
    for (const r of refreshedList) {
        if (refreshedAccounts.indexOf(r.accountKey) < 0) refreshedAccounts.push(r.accountKey);
    }
    const icon = { signed: '✅', already: '☑️', skip: '⏭️', invalid: '🔑', error: '❌' };
    const multi = targets.length > 1;
    const lines = results.map(
        (r) => icon[r.result] + (multi ? ' [' + r.accountKey + '] ' : ' ') + r.game + '：' + r.detail +
            (r.autoRefreshed ? '（已自动续期）' : '')
    );
    const okCount = results.filter((r) => r.result === 'signed' || r.result === 'already').length;
    const needRelogin = results.some((r) => r.result === 'invalid');
    const autoRefreshed = refreshedAccounts.length > 0;
    // 全部/部分失败且报的是权限类错误时，把「怎么修」直接写进通知，
    // 否则用户只能看到一句原始异常，不知道该去哪儿开开关。
    const permHint = results.some(
        (r) => r.result === 'error' && String(r.detail || '').indexOf('JS HTTP权限') >= 0
    );
    // 网络层失败：脚本参数没问题，是本机连不上米游社（通常是残留的系统代理）
    const netHint = results.some((r) => r.result === 'error' && isTransientNetError(r.detail));

    const title = '米游社签到 ' + okCount + '/' + results.length + ' 成功' +
        (autoRefreshed ? '（已自动续期）' : '') + (netDown ? '（网络不通，已中止）' : '');
    let body = lines.join('\n');
    if (autoRefreshed) {
        body += '\n\n🔄 已用 stoken 自动续期账号：' + refreshedAccounts.join('、') +
            '（cookie_token_v2 约 48 小时有效，续期后无需重新扫码；下一次凭据到期会自动再续）';
    }
    if (needRelogin) body += '\n\n⚠️ 有账号凭据已失效，请双击脚本目录里的「账号管理.bat」重新添加该账号。';
    if (permHint) {
        body +=
            '\n\n👉 本脚本没有联网权限：BGI 调度器里选中本脚本 → 右键「修改通用设置」→ ' +
            '把「JS HTTP权限」改为「启用」→ 关闭后重跑。' +
            '\n（改动过 manifest.json 的 http_allowed_urls 会使授权自动失效，需重新启用一次。）';
    }
    if (netHint) body += netErrorHint();

    if (cfg.notify) notify(title, body);
    else log.info(title + '\n' + body);

    // 落盘最近一次结果，方便排查
    try {
        file.writeTextSync(
            'local/last_run.txt',
            new Date().toLocaleString() + '\n' + title + '\n' + body + '\n',
            false
        );
    } catch (e) {}
}
