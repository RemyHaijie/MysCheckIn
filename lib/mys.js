import MD5 from './md5.js';

// ============================================================================
// lib/mys.js —— 米游社协议层
//
// 这里只放「能和米游社说话」的东西：DS 签名、HTTP 封装、扫码取凭据、签到调用。
// 全部依赖通过 init() 注入，方便在 Node 里用 mock 跑测试，不直接引用 BGI 全局。
// 注入项：{ http, log, sleep }
//   🔴 sleep 必须注入！BGI 的 ClearScript 引擎没有 setTimeout（只有 sleep 宿主对象，
//      见 Core/Script/EngineExtend.cs:151），漏了会让 peelCredentials 抛 ReferenceError。
//
// 协议要点（2026-12 实测）：
//   · luna 系列（info/sign/home）不需要 DS，但要 x-rpc-signgame 头
//   · binding/getUserGameRolesByCookie 需要 DS2
//   · passport 换 token 接口不需要 DS，靠 Cookie 里的 stoken+stuid
// ============================================================================

export const SALT_APP = 'xV8v4Qu54lUKrEYFZkJhB8cuOh9Asafs'; // DS2（带 body/query）
export const SALT_WEB = '4751cb5557bfad5e249e58462c39fb0a'; // DS1（BBS 用）
// 🔴 换票接口专用盐，与上面两个都不同。见 exchangeToken 的注释。
export const SALT_EXCHANGE = 'JwYDpKvLj6MrMqqYU6jTKF17KNO2PXoS';
export const APP_VERSION = '2.71.1';
// 换票接口要求的版本配套（来自 MiyoQian 实测可用的组合）
export const BBS_VERSION = '2.106.2';
export const PASSPORT_SDK_VERSION = '2.44.0';
export const APP_ID = 'bll8iq97cem8';

// 通行证换票接口的 src/dst token 类型
export const TOKEN_TYPE_STOKEN = 1;
export const TOKEN_TYPE_LTOKEN = 2;
export const TOKEN_TYPE_COOKIE_TOKEN = 4;

export const TOKEN_EXCHANGE_URL = 'https://passport-api.mihoyo.com/account/ma-cn-session/app/exchange';

export const UA =
    'Mozilla/5.0 (Linux; Android 13; Pixel 5 Build/TQ3A.230901.001; wv) AppleWebKit/537.36 ' +
    '(KHTML, like Gecko) Version/4.0 Chrome/118.0.0.0 Mobile Safari/537.36 miHoYoBBS/' + APP_VERSION;

// 各游戏元数据。actId 会随版本换季失效，settings 里可覆盖。
export const GAMES = {
    原神: {
        biz: 'hk4e_cn',
        api: 'https://api-takumi.mihoyo.com',
        path: 'luna',
        signgame: 'hk4e',
        actId: 'e202311201442471',
        region: 'cn_gf01',
    },
    星穹铁道: {
        biz: 'hkrpg_cn',
        api: 'https://api-takumi.mihoyo.com',
        path: 'luna',
        signgame: 'hkrpg',
        actId: 'e202304121516551',
        region: 'prod_gf_cn',
    },
    绝区零: {
        biz: 'nap_cn',
        api: 'https://act-nap-api.mihoyo.com',
        path: 'luna/zzz',
        signgame: 'zzz',
        actId: 'e202406242138391',
        region: 'prod_gf_cn',
    },
};

// ---------- 签名 ----------

function qs2str(url) {
    const idx = url.indexOf('?');
    if (idx < 0) return '';
    const q = url.slice(idx + 1).split('#')[0];
    if (!q) return '';
    return q.split('&').filter(Boolean).sort().join('&');
}

/** DS1：salt + t + r，BBS/部分 web 接口 */
export function makeDS1() {
    const t = Math.floor(Date.now() / 1000);
    const r = String(Math.floor(Math.random() * 900000) + 100000);
    return t + ',' + r + ',' + MD5('salt=' + SALT_WEB + '&t=' + t + '&r=' + r);
}

/** DS2：带 body 与 query，按 key 排序后拼 */
export function makeDS2(url, body) {
    const t = Math.floor(Date.now() / 1000);
    const r = String(Math.floor(Math.random() * 900000) + 100000);
    const b = body || '';
    const q = qs2str(url);
    return t + ',' + r + ',' + MD5('salt=' + SALT_APP + '&t=' + t + '&r=' + r + '&b=' + b + '&q=' + q);
}

/**
 * DS-exchange：换票接口（session/app/exchange）专用签名。
 *
 * 注意与 DS2 的两处差别：
 *   1. r 是 6 位小写字母+数字的随机串，不是 6 位纯数字
 *   2. q 恒为空字符串（换票接口没有 query）
 * 签错会直接拿不到 token，且报错信息毫无提示性，所以单独拆一个函数。
 */
export function makeDSExchange(body) {
    const t = Math.floor(Date.now() / 1000);
    const cs = 'abcdefghijklmnopqrstuvwxyz0123456789';
    let r = '';
    for (let i = 0; i < 6; i++) r += cs.charAt(Math.floor(Math.random() * cs.length));
    const b = body || '';
    return t + ',' + r + ',' + MD5('salt=' + SALT_EXCHANGE + '&t=' + t + '&r=' + r + '&b=' + b + '&q=');
}

/** 生成稳定的设备 id（同一个账号沿用同一个，降低风控概率） */
export function makeDeviceId() {
    const hex = '0123456789abcdef';
    let s = '';
    for (let i = 0; i < 32; i++) s += hex[Math.floor(Math.random() * 16)];
    return s;
}

// ---------- 注入依赖 ----------

let _http = null;
let _log = null;
let _sleep = null;

export function init(deps) {
    _http = deps.http;
    _sleep = deps.sleep || null;
    _log = deps.log || {
        info() {},
        warn() {},
        error() {},
    };
}

/**
 * 等待 ms 毫秒。
 *
 * 🔴 BGI 的 ClearScript 引擎【没有】setTimeout（见 Core/Script/EngineExtend.cs:151，
 * 只注入了 `engine.AddHostObject("sleep", GlobalMethod.Sleep)`）。这里如果直接写
 * `new Promise(r => setTimeout(r, ms))`，在真实 BGI 里会抛 ReferenceError，
 * 把整条剥取链路打断。
 *
 * 所以按「注入的 sleep → setTimeout → 立即返回」三级回退：
 *   · BGI 运行：用注入的 sleep（同步阻塞，包成 Promise）
 *   · Node 测试：用 setTimeout
 *   · 两者都没有：不等待，绝不抛错
 */
function waitMs(ms) {
    if (typeof _sleep === 'function') {
        try {
            const r = _sleep(ms);
            // GlobalMethod.Sleep 返回 Task；若 ClearScript 已把它转成 thenable 就等它，
            // 否则只能发起后继续（BGI 里 await sleep(...) 是既有可用写法，正常会等）。
            return r && typeof r.then === 'function' ? r : Promise.resolve(r);
        } catch (e) {
            return Promise.resolve();
        }
    }
    if (typeof setTimeout === 'function') {
        return new Promise((res) => setTimeout(res, ms));
    }
    return Promise.resolve();
}

/**
 * 发请求。返回 { retcode, message, data, setCookie }
 *
 * 注意：BGI 的 http.request 返回的 headers 是 Dictionary<string,string>，
 * 同名的多条 Set-Cookie 会被折叠成第一条（实测 ToDictionary(First)，Http.cs:107）。
 *
 * 这带来一个后果：扫码确认后服务端一次下发好几条 Set-Cookie（cookie_token_v2 /
 * ltoken_v2 / ltuid_v2 ...），这里只能看到第一条。而 SToken 换票的老链路已于
 * 2026-11 停用（恒返 -100），所以必须换个思路拿凭据 —— 见 peelCredentials：
 * 每轮把已收集的 cookie 回传，CDN 不会重发客户端已持有的 cookie，于是下一轮就能
 * 看到「下一条」，一条一条剥出来。
 */
/**
 * 判断是不是「网络层」的临时失败（可以安全重试）。
 *
 * 这类错误的原始文案由 .NET 给出，特征是 host 都还没连上就被打回来了，
 * 常见的几种中文/英文写法都收进来：
 *   · 由于目标计算机积极拒绝，无法连接。   ← ECONNREFUSED
 *   · 由于连接方在一段时间后没有正确答复…   ← 连接超时
 *   · 基础连接已经关闭 / 远程主机强迫关闭     ← 连接被重置
 *   · 未能解析此远程名称 / 无法解析主机名     ← DNS
 *   · No such host is known / Connection refused / timed out
 *
 * 这些跟「Cookie 失效」「参数错误」不同：没有语义，重试往往就过了，
 * 而用户看到「积极拒绝」时最常误判成脚本坏了。
 */
export function isTransientNetError(msg) {
    const s = String(msg || '');
    if (!s) return false;
    const keys = [
        '积极拒绝',
        '没有正确答复',
        '基础连接已经关闭',
        '远程主机强迫关闭',
        '未能解析',
        '无法解析主机',
        '连接超时',
        '操作超时',
        'Connection refused',
        'actively refused',
        'No such host',
        'timed out',
        'timeout',
        'forcibly closed',
        'reset by peer',
        'Name or service not known',
        'Temporary failure in name resolution',
    ];
    for (const k of keys) {
        if (s.toLowerCase().indexOf(k.toLowerCase()) >= 0) return true;
    }
    return false;
}

// 「网络不通」的排障提示只在汇总时给一次，见 main.js

/**
 * 把网络类失败翻译成用户能照做的下一步。
 *
 * 为什么需要这个：BGI 的依赖 HttpClient 是裸 new HttpClient()（见 Http.cs:96），
 * 会继承 .NET 默认的「系统代理」解析结果。只要 Windows 系统代理（或 WinHTTP 代理）
 * 指向一个没在监听的本地端口，请求就会在连代理那一步被 RST，
 * 报「由于目标计算机积极拒绝，无法连接」—— 和脚本参数完全无关。
 */
export function netErrorHint() {
    return (
        '\n\n👉 这是本机网络/代理不通，不是脚本参数问题。检查顺序：' +
        '\n1) 是否开着 Clash/V2Ray 之类代理但已退出（系统代理还指着它）→' +
        ' Windows 设置 → 网络和 Internet → 代理 → 关掉「使用代理服务器」。' +
        '\n2) 用浏览器能否打开 https://api-takumi.mihoyo.com —— 打不开就是网络/代理问题。' +
        '\n3) 改完代理后重启 BGI（HttpClient 在进程内复用默认代理设置），再重跑本脚本。'
    );
}

export async function call(method, url, opts = {}) {
    if (!_http) throw new Error('mys.init() 未调用');
    const headers = {
        'User-Agent': UA,
        Accept: 'application/json',
        'x-rpc-app_version': APP_VERSION,
        'x-rpc-client_type': '5',
        'x-rpc-device_id': opts.deviceId || makeDeviceId(),
        Referer: 'https://act.mihoyo.com/',
        Origin: 'https://act.mihoyo.com',
    };
    if (opts.signgame) headers['x-rpc-signgame'] = opts.signgame;
    if (opts.headers) Object.assign(headers, opts.headers);
    if (opts.ds === 2) headers.DS = makeDS2(url, opts.body || '');
    else if (opts.ds === 1) headers.DS = makeDS1();
    if (opts.cookie) headers.Cookie = opts.cookie;

    // 🔴 兜底：把 Content-Type 里的参数（;charset=... 等）去掉。
    //    原因见 doSign 的注释 —— BGI 把它原样塞进 StringContent 的 mediaType，
    //    而 .NET 的 MediaTypeHeaderValue 只接受裸 media type，带参数直接抛
    //    FormatException（表现为「网络请求失败：The format of value ... is invalid」）。
    //    编码始终是 UTF-8（StringContent 用的是 Encoding.UTF8），去掉参数不影响收发。
    const ctKey = Object.keys(headers).find((k) => k.toLowerCase() === 'content-type');
    if (ctKey) {
        const bare = String(headers[ctKey]).split(';')[0].trim();
        if (bare) headers[ctKey] = bare;
    }

    // 🔴 网络层错误自动重试：BGI 每次 http.request 都 new HttpClient()（Http.cs:96），
    //    短连接 + 频繁握手，遇到瞬时 RST / DNS 抖动很容易失败一次。
    //    这类错误没有语义，重试通常就过了，不能让用户手动重跑。
    //    注意只重试「连接层」错误，接口返回的 retcode 一律不重试（那是业务结论）。
    const retries = typeof opts.retries === 'number' ? opts.retries : 3;
    let res = null;
    let lastErr = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
        try {
            res = await _http.request(method, url, opts.body == null ? null : opts.body, JSON.stringify(headers));
            lastErr = null;
            break;
        } catch (e) {
            lastErr = e;
            const msg = e && e.message ? e.message : String(e);
            if (!isTransientNetError(msg) || attempt >= retries) break;
            _log.warn('网络抖动，' + (attempt + 1) + '/' + retries + ' 次重试：' + msg);
            await waitMs(800 * (attempt + 1));
        }
    }
    if (lastErr) {
        const msg = lastErr && lastErr.message ? lastErr.message : String(lastErr);
        // 🔴 这里只抛原始错误，不拼排障提示。
        //    提示由调用方在「汇总通知」里统一追加一次（main.js 的 netHint），
        //    否则每个账号 × 每个游戏都会各带一份，通知里会重复刷屏。
        throw new Error('网络请求失败：' + msg);
    }

    let body = res && res.body != null ? String(res.body) : '';
    let json = null;
    try {
        json = JSON.parse(body);
    } catch (e) {
        throw new Error('接口返回不是 JSON（HTTP ' + (res && res.status_code) + '）：' + body.slice(0, 200));
    }

    let setCookie = null;
    if (res && res.headers) {
        const key = Object.keys(res.headers).find((k) => k.toLowerCase() === 'set-cookie');
        if (key) setCookie = res.headers[key];
    }

    return {
        retcode: typeof json.retcode === 'number' ? json.retcode : -1,
        message: json.message || '',
        data: json.data === undefined ? null : json.data,
        setCookie,
        // 🔴 换票校验要用到：FufuLauncher 的 PassportTokenExchange 在 HTTP 非 2xx 或
        //    响应头带 x-rpc-aigis（风控挑战）时一律判失败，不管 body 里 retcode 是不是 0。
        statusCode: res && typeof res.status_code === 'number' ? res.status_code : 0,
        aigis: !!findHeader(res && res.headers, 'x-rpc-aigis'),
    };
}

/** 大小写不敏感地在 headers 里找一个头（BGI 返回的是 Dictionary，键大小写不定） */
function findHeader(headers, name) {
    if (!headers) return null;
    const want = String(name).toLowerCase();
    const key = Object.keys(headers).find((k) => k.toLowerCase() === want);
    return key ? headers[key] : null;
}

// ---------- Cookie 工具 ----------

/** 从 Cookie 串里取字段 */
export function cookieGet(cookie, name) {
    if (!cookie) return null;
    const re = new RegExp('(?:^|;\\s*)' + name + '=([^;]*)');
    const m = String(cookie).match(re);
    return m ? m[1] : null;
}

/** 组装 Cookie 串，跳过空值 */
export function cookieBuild(pairs) {
    const out = [];
    for (const k of Object.keys(pairs)) {
        const v = pairs[k];
        if (v != null && v !== '') out.push(k + '=' + v);
    }
    return out.join('; ');
}

/**
 * 判断一串 Cookie 里是否含有「能让签到接口认账」的凭据。
 *
 * 🔴 为什么需要这个：只有 stoken 而没有 cookie_token / ltoken 的 Cookie
 * 看起来像凭据，实际上签到接口一律返回 -100。必须在【存进账号库之前】
 * 就判定出来，否则会存下一个废凭据，等下次运行才报错，极难排查。
 *
 * 返回 { usable, hasCookieToken, hasLtoken, hasStoken, uid }
 */
export function inspectCookie(cookie) {
    const c = String(cookie || '');
    const hasCookieToken = !!(cookieGet(c, 'cookie_token') || cookieGet(c, 'cookie_token_v2'));
    const hasLtoken = !!(cookieGet(c, 'ltoken') || cookieGet(c, 'ltoken_v2'));
    const hasStoken = !!cookieGet(c, 'stoken');
    const uid =
        cookieGet(c, 'ltuid_v2') || cookieGet(c, 'ltuid') ||
        cookieGet(c, 'account_id_v2') || cookieGet(c, 'account_id') ||
        cookieGet(c, 'stuid');
    return {
        usable: hasCookieToken || hasLtoken,
        hasCookieToken,
        hasLtoken,
        hasStoken,
        uid: uid || null,
    };
}

/**
 * 从用户粘贴的一段文本里抽出 cookie 与 stoken。
 * 支持三种输入：
 *   1) 完整 Cookie 串（含 cookie_token_v2 / ltuid_v2 ...）
 *   2) 只有 stoken=v2_xxx 形式（通常还带 stuid/ltuid/mid）
 *   3) 裸的 v2_xxx token（配合 uid 参数）
 */
export function parseCredentialText(text) {
    const raw = String(text || '').trim();
    if (!raw) return null;

    // 多条以换行/分号分隔时，只取看起来像 cookie 的那一段
    const lines = raw.split(/[\r\n]+/).map((s) => s.trim()).filter(Boolean);
    const pick = lines.find((l) => /(?:^|;)\s*(?:cookie_token|ltoken|stoken|ltuid|account_id)/i.test(l)) || lines[0];

    const stoken = cookieGet(pick, 'stoken') || (/(v2_[A-Za-z0-9_\-=.]+)/.test(pick) ? pick.match(/(v2_[A-Za-z0-9_\-=.]+)/)[1] : null);
    // uid 可能是 ltuid_v2 / ltuid / account_id_v2 / account_id / stuid
    const uidKeys = ['ltuid_v2', 'ltuid', 'account_id_v2', 'account_id', 'stuid'];
    let uid = null;
    for (const k of uidKeys) {
        const v = cookieGet(pick, k);
        if (v && /^\d+$/.test(v)) {
            uid = v;
            break;
        }
    }
    const mid = cookieGet(pick, 'ltmid_v2') || cookieGet(pick, 'mid') || cookieGet(pick, 'account_mid_v2');

    return { cookie: pick, stoken, uid, mid };
}

// ---------- 凭据派生 ----------

/**
 * 用 stoken 换 cookie_token 与 ltoken。
 *
 * ⚠️ 2026-12 实测结论：米游社已停用这条换票链路。
 *   · getCookieAccountInfoBySToken 对 App 通道 SToken 返回 -100（登录状态失效）
 *   · 若 Cookie 里带上 mid，则返回 -464（"请使用最新版本产品"）—— 这是误导性错误，
 *     真正原因不是版本，而是这个 SToken 本身不再被接受换票
 *   · getLTokenBySToken 同样返回 -100
 *   · 控制组 getActionTicketBySToken 也是 -100，说明整条链路都不认这个 SToken
 *   · 已排除：版本号(2.71~3.0)、client_type(1/2/3/4/5/6/8)、域名(mihoyo/miyoushe/takumi)、
 *     Referer/Origin、cookie 键名(stoken/stoken_v2/SToken)、参数名(uid/account_id) —— 全部 -100
 *
 * 因此本函数只在「SToken 确实还能换票」的环境下才有用（保留是为了兼容旧凭据）。
 * 换不到就返回 null，绝不能退化成「只含 stoken 的假 Cookie」—— 那样会让调用方
 * 误以为登录成功，把废凭据存进账号库，下次运行才报 -100，极难排查。
 *
 * 返回：成功时是完整 Cookie 串；拿不到 cookie_token 和 ltoken 时返回 null。
 */
export async function deriveCookie(deviceId, stoken, uid, mid) {
    if (!stoken || !uid) return null;

    // 🔴 关键前提：v2 stoken 必须配 mid 才能换票，缺 mid 直接失败。
    if (!mid) {
        _log.warn('换票失败：缺少 mid。v2 stoken 换票必须同时提供 mid，请重新扫码登录。');
        return null;
    }

    const result = { cookie_token: null, ltoken: null, mid, uid };

    // ltoken_v2（365 天）+ cookie_token_v2（48 小时）
    result.ltoken = await exchangeToken(deviceId, stoken, mid, TOKEN_TYPE_LTOKEN, 'ltoken_v2');
    result.cookie_token = await exchangeToken(deviceId, stoken, mid, TOKEN_TYPE_COOKIE_TOKEN, 'cookie_token_v2');

    // 关键保护：两样都没换到，说明 stoken 本身失效了。
    // 绝不能返回只含 stoken 的 Cookie —— 那不是有效凭据，签到接口会一律 -100。
    if (!result.cookie_token && !result.ltoken) {
        _log.warn('stoken 换不出任何签到凭据。通常是 stoken 已过期（v2 stoken 有效期约 30 天），' +
            '或账号本身被要求重新验证，请重新扫码登录。');
        return null;
    }

    // 按 MiyoQian 的 build_cookie 形态拼装：只放 V2 字段。
    // 实测这样能同时通过 getUserGameRolesByCookie 与 luna 签到接口。
    const pairs = {
        account_id_v2: uid,
        account_mid_v2: result.mid,
        cookie_token_v2: result.cookie_token || '',
        ltmid_v2: result.mid,
        ltoken_v2: result.ltoken || '',
        ltuid_v2: uid,
    };
    // 兼容旧字段，部分接口/实现仍读它们
    pairs.ltuid = uid;
    pairs.account_id = uid;
    if (result.cookie_token) pairs.cookie_token = result.cookie_token;
    if (result.ltoken) pairs.ltoken = result.ltoken;
    return cookieBuild(pairs);
}

/**
 * 用 v2 stoken 换一个 token（POST /account/ma-cn-session/app/exchange）。
 *
 * 🔴🔴 这是踩过大坑的地方，务必记住：
 *   老的 GET /account/auth/api/getCookieAccountInfoBySToken 与
 *   GET /account/auth/api/getLTokenBySToken **已经废了**，对 App 通道的 stoken
 *   一律返回 -464（"请使用最新版本产品"，误导性）或 -100。
 *   但**换票机制本身并没有停用** —— 米游社只是换成了新的 session/exchange 接口，
 *   而且它需要一套独立的签名：
 *     · salt = PASSPORT_EXCHANGE_SALT（JwYDpK...，与 DS2/DS1 的盐都不同）
 *     · 签名串 = salt=..&t=..&r=..&b=<body>&q=   （q 恒为空）
 *     · x-rpc-client_type = 2
 *   实测（2026-12-26）用这个接口 retcode=0，能换出 ltoken_v2 / cookie_token_v2，
 *   换出来的凭据可正常查角色并签到。
 */
async function exchangeToken(deviceId, stoken, mid, dstType, label) {
    const body = JSON.stringify({
        dst_token_type: dstType,
        src_token: { token: stoken, token_type: TOKEN_TYPE_STOKEN },
        mid: mid,
    });
    try {
        const r = await call('POST', TOKEN_EXCHANGE_URL, {
            body,
            deviceId,
            headers: {
                DS: makeDSExchange(body),
                'Content-Type': 'application/json',
                'x-rpc-app_version': BBS_VERSION,
                'x-rpc-client_type': '2',
                'x-rpc-app_id': APP_ID,
                'x-rpc-device_name': 'Xiaomi MI 8',
                'x-rpc-device_model': 'MI 8',
                'x-rpc-game_biz': 'bbs_cn',
                'x-rpc-sdk_version': PASSPORT_SDK_VERSION,
                'x-rpc-account_version': PASSPORT_SDK_VERSION,
            },
        });
        if (r.retcode !== 0) {
            _log.warn('换 ' + label + ' 失败 retcode=' + r.retcode + ' ' + r.message);
            return '';
        }
        const tok = r.data && r.data.token;
        if (!tok || !tok.token) {
            _log.warn('换 ' + label + ' 失败：响应里没有 token');
            return '';
        }
        return String(tok.token);
    } catch (e) {
        _log.warn('换 ' + label + ' 异常：' + (e && e.message ? e.message : e));
        return '';
    }
}

/**
 * 严格换票：扫码/续期统一入口，校验比旧 exchangeToken 严得多。
 *
 * 规则照搬 FufuLauncher 的 PassportTokenExchange（它把这些边界都写了单测）：
 *   1. HTTP 非 2xx 或响应头带 x-rpc-aigis（风控挑战）→ 直接失败，不看 retcode
 *   2. retcode != 0、data 或 data.token 为空、token 为空串 → 失败
 *   3. 返回的 token_type 必须 == 请求的 dst_token_type（防止串票/降级）
 *   4. token 必须 v2_ 开头
 *   5. data.user_info 里若带 aid / mid，必须与本地一致（防串号）
 *
 * 有一项不满足就返回 ''（调用方据此判失败，不会把半套凭据当成功）。
 */
async function exchangeTokenStrict(deviceId, stoken, mid, aid, dstType, label) {
    const body = JSON.stringify({
        dst_token_type: dstType,
        src_token: { token: stoken, token_type: TOKEN_TYPE_STOKEN },
        mid: mid,
    });
    let r;
    try {
        r = await call('POST', TOKEN_EXCHANGE_URL, {
            body,
            deviceId,
            headers: {
                DS: makeDSExchange(body),
                'Content-Type': 'application/json',
                'x-rpc-app_version': BBS_VERSION,
                'x-rpc-client_type': '2',
                'x-rpc-app_id': APP_ID,
                'x-rpc-device_name': 'Xiaomi MI 8',
                'x-rpc-device_model': 'MI 8',
                'x-rpc-game_biz': 'bbs_cn',
                'x-rpc-sdk_version': PASSPORT_SDK_VERSION,
                'x-rpc-account_version': PASSPORT_SDK_VERSION,
            },
        });
    } catch (e) {
        _log.warn('换 ' + label + ' 异常：' + (e && e.message ? e.message : e));
        return '';
    }
    if (r.statusCode < 200 || r.statusCode >= 300) {
        _log.warn('换 ' + label + ' 失败：HTTP ' + r.statusCode);
        return '';
    }
    if (r.aigis) {
        _log.warn('换 ' + label + ' 触发风控挑战（x-rpc-aigis），放弃本次续期');
        return '';
    }
    if (r.retcode !== 0) {
        _log.warn('换 ' + label + ' 失败 retcode=' + r.retcode + ' ' + r.message);
        return '';
    }
    const tok = r.data && r.data.token;
    if (!tok || !tok.token) {
        _log.warn('换 ' + label + ' 失败：响应里没有 token');
        return '';
    }
    if (Number(tok.token_type) !== dstType) {
        _log.warn('换 ' + label + ' 失败：token_type=' + tok.token_type + ' 与请求的 ' + dstType + ' 不一致');
        return '';
    }
    const value = String(tok.token);
    if (value.indexOf('v2_') !== 0) {
        _log.warn('换 ' + label + ' 失败：返回的 token 不是 v2 格式');
        return '';
    }
    const ui = r.data.user_info;
    if (ui) {
        if (ui.aid != null && String(ui.aid) !== '' && String(ui.aid) !== String(aid)) {
            _log.warn('换 ' + label + ' 失败：返回的账号 aid=' + ui.aid + ' 与本地 ' + aid + ' 不一致（串号）');
            return '';
        }
        if (mid && ui.mid != null && String(ui.mid) !== '' && String(ui.mid) !== String(mid)) {
            _log.warn('换 ' + label + ' 失败：返回的 mid=' + ui.mid + ' 与本地不一致（串号）');
            return '';
        }
    }
    return value;
}

/**
 * 用 stoken 把「已过期/将要过期」的签到凭据重新换一套。
 *
 * 背景（这是「扫码 48 小时后 cookie 失效」的正解）：
 *   ltoken_v2 约 1 年有效，但 cookie_token_v2 **只有约 48 小时**；签到接口认的是
 *   cookie_token_v2，所以每两天就会 -100。而 v2 stoken 约 30 天有效，一直存在
 *   账号库里 —— 用它重换一套 cookie_token_v2 就行，不必重新扫码。
 *
 * 输入：deviceId / stoken / mid / uid（账号库里的 uid，即 ltuid）
 * 输出：{ ok, cookie }  form： ok=true 时 cookie 是拼好的完整 Cookie 串。
 *
 * 🔴 必须「两票都拿到」才算成功（ltoken_v2 + cookie_token_v2）。
 *    只要换到一半就返回成功，账号库里就会出现一半新一半旧的畸形凭据 —— 下次
 *    签到仍会 -100，且没有任何提示（旧代码就是这么坑的）。
 */
export async function refreshCookie(deviceId, stoken, mid, uid) {
    if (!stoken || !mid || !uid) {
        const miss = !stoken ? 'stoken' : (!mid ? 'mid' : 'uid');
        return { ok: false, error: '缺少 ' + miss + '，无法自动续期' };
    }
    // 先把两票都换出来再拼装：只换到一半绝不能覆盖原 cookie。
    const cookieToken = await exchangeTokenStrict(
        deviceId, stoken, mid, uid, TOKEN_TYPE_COOKIE_TOKEN, 'cookie_token_v2');
    if (!cookieToken) return { ok: false, error: 'cookie_token_v2 换取失败' };
    const ltoken = await exchangeTokenStrict(
        deviceId, stoken, mid, uid, TOKEN_TYPE_LTOKEN, 'ltoken_v2');
    if (!ltoken) return { ok: false, error: 'ltoken_v2 换取失败' };

    // 拼装形态与 deriveCookie 保持一致（6 个 _v2 字段 + 旧字段兼容），
    // 这样 refreshCookie 换出来的 cookie 与扫码直接拿到的完全同构。
    const pairs = {
        account_id_v2: uid,
        account_mid_v2: mid,
        cookie_token_v2: cookieToken,
        ltmid_v2: mid,
        ltoken_v2: ltoken,
        ltuid_v2: uid,
        // 兼容旧字段（部分接口/旧实现仍读它们）
        ltuid: uid,
        account_id: uid,
        cookie_token: cookieToken,
        ltoken: ltoken,
    };
    return { ok: true, cookie: cookieBuild(pairs) };
}

/**
 * ⛔ 已废弃（2026-12-26 实测推翻）。保留仅为兼容旧调用与记录踩坑过程。
 *
 * 原思路：Web 通道的凭据只在 Set-Cookie 里，而 BGI 一次只读得到第一条；
 *         又传闻「CDN 不重发已持有的 cookie」，所以打算反复查询同一 ticket、
 *         每轮回传已收集的 cookie，把凭据一条条剥出来。
 *
 * 实测为什么行不通（BGI 真实日志 better-genshin-impact20261226.log）：
 *   · 扫码确认为 Confirmed 之后，**同一个 ticket 立刻变成 Expired**。
 *     日志里 12:38:54.368 刚 Confirmed，12:38:54.738 再查就是 Expired。
 *     → login ticket 是一次性的，确认即消费，根本没有「第二轮」可剥。
 *   · 因此该函数永远不可能拿到任何凭据。
 *
 * ✅ 正确做法：用 App 通道扫码拿 v2 stoken，再用 session/app/exchange 换票
 *    （见 exchangeToken / deriveCookie）。这条链路实测 retcode=0，能换出完整凭据。
 *
 * 现在只是空实现：直接返回 null，省掉无意义的网络请求。
 */
export async function peelCredentials(deviceId, channel, ticket, opts) {
    _log.warn('peelCredentials 已废弃（ticket 确认后立即失效，无法重复查询），' +
        '请改用 deriveCookie 走 session/app/exchange 换票。');
    return { cookie: null, keys: [], rounds: 0 };
}

// ---------- 扫码登录 ----------

/**
 * 创建二维码。
 *
 * 🔴 必须走 App 通道（2026-12-26 实测确认）：
 *   · app（token_types=1）：确认后 v2 stoken 在**响应体 data.tokens** 里，
 *     BGI 能正常读到（不受 Set-Cookie 折叠影响）。拿到 stoken 后用
 *     session/app/exchange 换 ltoken_v2 / cookie_token_v2 —— 这条链路可用。
 *   · web（token_types=4）：凭据只在 Set-Cookie，BGI 一次只读得到第一条，
 *     而且 ticket 确认后立即失效、无法重复查询（见 peelCredentials 注释）。
 *     → 这条路根本走不通，不要再切回 web。
 *
 * 正确答案在 MiyoQian 项目里得到印证：它同样是 app 通道扫码 + exchange 换票。
 */
export async function createQR(deviceId, channel) {
    const ch = channel || 'app';
    const url =
        ch === 'app'
            ? 'https://passport-api.mihoyo.com/account/ma-cn-passport/app/createQRLogin'
            : 'https://passport-api.miyoushe.com/account/ma-cn-passport/web/createQRLogin';
    const r = await call('POST', url, {
        body: '{}',
        deviceId,
        headers: {
            'Content-Type': 'application/json',
            'x-rpc-app_id': APP_ID,
        },
    });
    if (r.retcode !== 0 || !r.data) {
        throw new Error('创建二维码失败 retcode=' + r.retcode + ' ' + r.message);
    }
    // 把建码时的 Set-Cookie 也带回去：里面通常有 aliyungf_tc（CDN 会话 cookie）。
    // 后续剥离凭据时先把它带上，第一轮就能跳过它，少浪费一轮。
    return { channel: ch, url: r.data.url, ticket: r.data.ticket, setCookie: r.setCookie };
}

/**
 * 轮询扫码状态。
 * 返回 { status: 'Created'|'Scanned'|'Confirmed', raw, setCookie }
 *
 * cookieOverride：把这串 Cookie 一并发出。用于 peelCredentials 逐条剥离
 * Set-Cookie —— CDN 不会重发客户端已持有的 cookie，回传已收集的就能看到下一条。
 */
export async function queryQR(deviceId, channel, ticket, cookieOverride) {
    const ch = channel || 'app';
    const url =
        ch === 'app'
            ? 'https://passport-api.mihoyo.com/account/ma-cn-passport/app/queryQRLoginStatus'
            : 'https://passport-api.miyoushe.com/account/ma-cn-passport/web/queryQRLoginStatus';
    const r = await call('POST', url, {
        body: JSON.stringify({ ticket }),
        deviceId,
        cookie: cookieOverride || undefined,
        headers: {
            'Content-Type': 'application/json',
            'x-rpc-app_id': APP_ID,
        },
    });

    if (r.retcode === -3501) return { status: 'Expired', raw: r };
    if (r.retcode === -3505) return { status: 'Canceled', raw: r };
    if (r.retcode !== 0) return { status: 'Error', raw: r };

    const st = (r.data && r.data.status) || 'Created';
    return { status: st, raw: r, data: r.data, setCookie: r.setCookie };
}

/**
 * 从扫码确认结果里提取凭据。
 *
 * Web 通道的凭据只在 Set-Cookie，而 BGI 一次只读得到第一条，所以这里
 * 做的是「能拿多少算多少」的解析 —— 剩下的由 peelCredentials 多轮补齐。
 * （不要指望这里一次就拿到完整凭据。）
 */
export function extractFromSetCookie(setCookie) {
    if (!setCookie) return {};
    const out = {};
    // Set-Cookie 可能被折叠成一条，也可能本身就带逗号分隔（少见）
    const chunks = String(setCookie).split(/,(?=\s*[A-Za-z_][A-Za-z0-9_]*=)/);
    for (const c of chunks) {
        const first = c.split(';')[0];
        const eq = first.indexOf('=');
        if (eq <= 0) continue;
        const k = first.slice(0, eq).trim();
        const v = first.slice(eq + 1).trim();
        if (k && v) out[k] = v;
    }
    return out;
}

// ---------- 角色与签到 ----------

/** 拉取账号下某游戏的全部角色 */
export async function getRoles(deviceId, cookie, gameBiz) {
    const url =
        'https://api-takumi.mihoyo.com/binding/api/getUserGameRolesByCookie?game_biz=' + encodeURIComponent(gameBiz);
    const r = await call('GET', url, { cookie, deviceId, ds: 2 });
    if (r.retcode !== 0) {
        return { ok: false, retcode: r.retcode, message: r.message, list: [] };
    }
    const list = (r.data && r.data.list) || [];
    return { ok: true, list };
}

/** 查今日签到状态 */
export async function getSignInfo(deviceId, cookie, game, actId, region, uid) {
    const g = GAMES[game];
    const url =
        g.api +
        '/event/' +
        g.path +
        '/info?lang=zh-cn&act_id=' +
        encodeURIComponent(actId) +
        '&region=' +
        encodeURIComponent(region) +
        '&uid=' +
        encodeURIComponent(uid);
    const r = await call('GET', url, { cookie, deviceId, signgame: g.signgame });
    return r;
}

/** 执行签到 */
export async function doSign(deviceId, cookie, game, actId, region, uid) {
    const g = GAMES[game];
    const url = g.api + '/event/' + g.path + '/sign';
    const body = JSON.stringify({ act_id: actId, region, uid });
    // 🔴 不要写 'application/json;charset=utf-8'：BGI 的 Http.cs 把它原样传给
    //    StringContent(body, Encoding.UTF8, contentType)，而 .NET 的
    //    MediaTypeHeaderValue 构造函数【不接受带参数的 media type】，
    //    会抛 FormatException: The format of value '...' is invalid。
    //    编码由 Encoding.UTF8 负责，这里只给裸 media type。
    const r = await call('POST', url, {
        cookie,
        deviceId,
        signgame: g.signgame,
        body,
        headers: { 'Content-Type': 'application/json' },
    });
    return r;
}

export function createClient(deps) {
    init(deps);
    return {
        call,
        createQR,
        queryQR,
        extractFromSetCookie,
        getRoles,
        getSignInfo,
        doSign,
        deriveCookie,
        refreshCookie,
        peelCredentials,
        inspectCookie,
        parseCredentialText,
        cookieGet,
        cookieBuild,
        makeDeviceId,
        makeDS1,
        makeDS2,
        isTransientNetError,
        netErrorHint,
    };
}
