// ============================================================================
// lib/store.js —— 账号凭据持久化
//
// 文件：local/accounts.json（主）+ local/accounts.bak.json（写前备份）
// 结构：
//   {
//     "schema": 2,
//     "accounts": {
//       "<米游社账号uid>": {
//         "uid": "123456789",
//         "mid": "xxxx",
//         "stoken": "v2_xxx",
//         "cookie": "ltuid_v2=...; cookie_token_v2=...; ...",
//         "deviceId": "32位",
//         "nickname": "",
//         "gameUids": ["100000001"],   // 该账号下已见的游戏UID，用于 genshin.uid() 反查
//         "createdAt": 1700000000000,
//         "lastLoginAt": 0,
//         "lastSignAt": 0,
//         "lastRefreshAt": 0        // 最近一次用 stoken 自动续期 cookie 的时间
//       }
//     },
//     "updatedAt": 0
//   }
//
// 设计要点：
//   · 用米游社账号 uid（ltuid）做 key，不用游戏 uid —— 一个账号多个游戏区服
//   · gameUids 是「游戏 UID → 账号」的反查表（v1.6.0 起签到范围固定为全部账号，
//     该索引/反查仅作日志对照与诊断用）
//   · 写盘先改名为 .bak，再写主文件，最后回读校验，避免半截文件
// ============================================================================

export const MAIN = 'local/accounts.json';
export const BAK = 'local/accounts.bak.json';

export function freshStore() {
    return { schema: 2, accounts: {}, updatedAt: 0 };
}

function normalize(store) {
    if (!store || typeof store !== 'object') return freshStore();
    if (!store.accounts || typeof store.accounts !== 'object') store.accounts = {};
    store.schema = 2;
    if (typeof store.updatedAt !== 'number') store.updatedAt = 0;
    for (const k of Object.keys(store.accounts)) {
        const a = store.accounts[k];
        if (!a || typeof a !== 'object') {
            delete store.accounts[k];
            continue;
        }
        if (!Array.isArray(a.gameUids)) a.gameUids = [];
        if (typeof a.createdAt !== 'number') a.createdAt = 0;
        if (typeof a.lastLoginAt !== 'number') a.lastLoginAt = 0;
        if (typeof a.lastSignAt !== 'number') a.lastSignAt = 0;
        if (typeof a.lastRefreshAt !== 'number') a.lastRefreshAt = 0;
        a.nickname = a.nickname || '';
    }
    return store;
}

/** 读取账号库；主文件损坏时回退备份。file 是 BGI 的 file 对象 */
export function loadStore(file) {
    let raw = null;
    try {
        raw = file.readTextSync(MAIN);
    } catch (e) {
        raw = null;
    }
    if (raw && String(raw).trim()) {
        try {
            return normalize(JSON.parse(raw));
        } catch (e) {
            // 主文件坏了，往下走备份
        }
    }
    try {
        const b = file.readTextSync(BAK);
        if (b && String(b).trim()) return normalize(JSON.parse(b));
    } catch (e) {
        // 备份也没有，返回空库
    }
    return freshStore();
}

/**
 * 保存账号库。返回 true 表示写盘并回读校验通过。
 * 两步写：先把旧内容挪到 .bak，再写主文件，最后重新读一遍确认能解析。
 */
export function saveStore(file, store) {
    store.updatedAt = Date.now();
    const json = JSON.stringify(store, null, 2);

    try {
        // 先备份当前主文件（第一次运行时没有，忽略）
        try {
            const old = file.readTextSync(MAIN);
            if (old && String(old).trim()) file.writeTextSync(BAK, old, false);
        } catch (e) {
            // 读不到就跳过备份
        }

        file.writeTextSync(MAIN, json, false);
    } catch (e) {
        return false;
    }

    // 回读校验：确保真的落盘且能解析
    try {
        const back = file.readTextSync(MAIN);
        const parsed = JSON.parse(back);
        return !!parsed && typeof parsed === 'object';
    } catch (e) {
        return false;
    }
}

/** 按游戏 UID 反查账号。命中返回 { accountKey, account } */
export function findByGameUid(store, gameUid) {
    const target = String(gameUid || '').trim();
    if (!target || target === '0') return null;
    for (const key of Object.keys(store.accounts)) {
        const a = store.accounts[key];
        if (!a || !Array.isArray(a.gameUids)) continue;
        if (a.gameUids.some((u) => String(u) === target)) {
            return { accountKey: key, account: a };
        }
    }
    return null;
}

/** 把游戏 UID 记到账号名下（去重） */
export function linkGameUid(store, accountKey, gameUid) {
    const a = store.accounts[accountKey];
    if (!a) return false;
    const u = String(gameUid || '').trim();
    if (!u || u === '0') return false;
    if (!Array.isArray(a.gameUids)) a.gameUids = [];
    if (a.gameUids.indexOf(u) >= 0) return false;
    a.gameUids.push(u);
    return true;
}

/** 写入/更新一个账号 */
export function upsertAccount(store, key, data) {
    const k = String(key);
    const old = store.accounts[k] || {};
    const merged = Object.assign({}, old, data);
    if (!Array.isArray(merged.gameUids)) merged.gameUids = old.gameUids || [];
    merged.uid = k;
    if (!merged.createdAt) merged.createdAt = Date.now();
    store.accounts[k] = merged;
    return merged;
}

export function listAccounts(store) {
    return Object.keys(store.accounts).map((k) => store.accounts[k]);
}

export function removeAccount(store, key) {
    if (store.accounts[key]) {
        delete store.accounts[key];
        return true;
    }
    return false;
}
