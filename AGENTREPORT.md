# 米游社签到（MysCheckIn）

在 BGI 调度器里运行的米游社游戏签到脚本，支持原神 / 星穹铁道 / 绝区零，多账号。

- **首次使用**：双击脚本目录里的 `账号管理.bat`，浏览器会打开账号管理页面，用米游社扫码或用 Cookie 添加账号，凭据存到本地
- **日常使用**：调度器里加载本脚本即可。脚本会把 `local/accounts.json` 里的**全部已存账号**逐个签到（`genshin.uid()` 只用来打日志对照，不再限定只签一个号）
- **不需要**填 Cookie，也**不需要**担心多账号串号
- **不依赖 BetterGI 本体任何更新**：`账号管理.bat` 只是启动一个只监听本机 `127.0.0.1` 的 PowerShell 小服务（`tools/accounts_server.ps1`），页面和账号库都在脚本目录里

> 🔴 **必须先做的一步：在调度器里给本脚本开启「JS HTTP权限」**
> BGI 默认禁止 JS 发网络请求，不开这个开关签到一定失败，报
> `当前JS脚本不允许使用HTTP请求，请在调度器通用设置中启用"JS HTTP权限"`。
> 做法：调度器 → 选中本脚本 → 右键「修改通用设置」→ 找到「JS HTTP权限」选「启用」→ 关闭对话框。
> **注意：以后只要 `manifest.json` 里的 `http_allowed_urls` 有任何改动（哪怕只是增减一条），
> 这个授权就会自动失效，必须回这里重新启用一次。** 这是 BGI 的防滥用设计，不是脚本的 bug。

---

## 一、为什么这样做

### 1. 走 App 通道扫码，拿 v2 stoken

App 通道（`token_types=1`）扫码确认后，凭据在**响应体 `data.tokens`** 里（`token_type=1` 即 v2 stoken），
BGI 能正常读到 —— 完全绕开了 `Set-Cookie` 的问题。

### 2. 用 session/app/exchange 换签到凭据

拿到 v2 stoken 后，用 **`POST /account/ma-cn-session/app/exchange`** 换出 `ltoken_v2` 和 `cookie_token_v2`。
这一步需要一套**专用签名**（详见第九节），换完拼成 Cookie 即可正常签到。

### 3. 入库前强制校验

`inspectCookie()` 检查 Cookie 里有没有 `cookie_token` / `ltoken`。**没有就拒绝入库**——这是 v1.0.0 最大的坑：当时换票失败仍存下「只含 stoken」的假 Cookie，下次运行才报 `-100`，极难排查。

### 4. 签到范围固定为「账号库里全部账号」

原本是「读当前游戏 UID → 反查账号 → 只签这一个号」。实际多账号用户要的是**跑一次把每个号都签了**，
而按 UID 反查会在多种情况下悄悄漏签（游戏没开 / 读到的 UID 未关联 / 该 UID 只对应一个账号）。
现在固定为遍历 `local/accounts.json` 的全部账号，`gameUids` 索引与 `genshin.uid()` 降级为日志对照用途。

---

## 一·补、走过的两条弯路（已废弃，勿重走）

这两条路都是实测撞墙后放弃的，写在这里是为了防止以后有人重蹈覆辙。

### 弯路 A：以为「SToken 换票已停用」

曾用老接口 `GET /account/auth/api/getCookieAccountInfoBySToken` 和 `getLTokenBySToken`，
对 App 通道的 stoken 一律返回 `-464`（"请使用最新版本产品"，**误导性**）或 `-100`。

于是误判成「米游社停用了换票能力」。**这个结论是错的** —— 换票能力一直都在，
只是米游社把接口换成了 `POST /account/ma-cn-session/app/exchange`，且需要独立签名。
换成新接口后 `retcode=0`，凭据立刻可用。

### 弯路 B：以为能「逐条剥离 Set-Cookie」

曾试图走 Web 通道（凭据只在 `Set-Cookie`），靠「CDN 不重发已持有的 cookie」反复查询同一
ticket，把多条 `Set-Cookie` 一条条剥出来。

**实测行不通**：扫码 `Confirmed` 之后，**同一个 ticket 立刻变成 `Expired`**。
BGI 真实日志里，`12:38:54.368` 刚 Confirmed，`12:38:54.738` 再查就是 `Expired`。
login ticket 是一次性的，确认即消费，根本没有「第二轮」可剥。
`peelCredentials()` 现已废弃为空实现，仅留作记录。

---

## 二、账号库结构

文件：`local/accounts.json`（写前自动备份到 `local/accounts.bak.json`）

```json
{
  "schema": 2,
  "accounts": {
    "123456789": {
      "uid": "123456789",
      "mid": "xxxx",
      "stoken": "v2_xxx",
      "cookie": "ltuid_v2=123456789; cookie_token_v2=...; ltoken_v2=...",
      "deviceId": "32位hex",
      "nickname": "旅行者",
      "gameUids": ["800000001", "810000002"],
      "createdAt": 1700000000000,
      "lastLoginAt": 0,
      "lastSignAt": 0,
      "lastRefreshAt": 0
    }
  }
}
```

**主键是米游社账号 uid（`ltuid`），不是游戏 UID。** 一个米游社账号下可以有多個区服、多个游戏角色，`gameUids` 记录该账号下已见的游戏 UID（历史上用于 `genshin.uid()` 反查；自 v1.6.0 起签到范围固定为全部账号，`gameUids` 仅作日志对照/诊断用）。

主文件损坏时会自动回退读 `.bak`；写出后会回读一次确认能解析。

> v1.1.0 起，启动时会自动清除缺 `cookie_token`/`ltoken` 的旧记录（v1.0.0 遗留的废凭据）。

---

## 二·补、账号管理（双击 `账号管理.bat`）

查看与添加账号都在一个浏览器页面里完成，**不用再每次运行脚本时扫码**，也**不需要升级 BetterGI 本体**：

1. 打开脚本目录（`<BetterGI 安装目录>\User\JsScript\MysCheckIn\`），**双击 `账号管理.bat`**；
2. 会弹出一个黑色命令行窗口（**保持它开着**），同时浏览器自动打开 `http://127.0.0.1:<端口>/?t=<随机令牌>`；
3. 页面会列出 `local/accounts.json` 里已有的全部账号（昵称、游戏 UID、凭据是否完整、最近登录/签到时间），并支持：
   - **扫码添加**：点「＋ 添加账号」→「米游社扫码添加」→ 生成二维码 → 用米游社 App 扫码确认；
   - **粘贴 Cookie 添加**：点「＋ 添加账号」→「粘贴 Cookie / 凭据」→ 粘贴完整 Cookie（或 `stoken` + `uid` + `mid`），脚本会先验证能拉到角色再入库；
   - **删除账号**：每张账号卡片右下角「删除」。

关掉那个黑窗口即停止服务。

### 为什么不是直接双击 `accounts.html`

实测米游社接口（`passport-api.mihoyo.com` / `api-takumi.mihoyo.com`）的 CORS 只放行
`Origin: https://user.mihoyo.com`，`Origin: null`（`file://`）和 `http://localhost` 都**没有**
`Access-Control-Allow-Origin`。而浏览器 JS 又不能自设 `Cookie` 头。所以裸 `file://` 页面
既读不了本地 `accounts.json`，也调不通米游社接口 —— 必须有一个同源的本机服务做这两件事。

### 实现上

- `账号管理.bat` 调 PowerShell 跑 `tools/accounts_server.ps1`：用 `TcpListener` 只绑定 `127.0.0.1`，
  端口从 17991 起顺延找空位（最多 60 个）；不用 `HttpListener` 是为了免管理员权限 / URLACL 注册。
- 只放行固定静态文件：`/`、`/index.html`、`/accounts.html` → `accounts.html`，`/lib/{qrcode,mys,md5,store}.js`；其它一律 404。
- `/api/*` 必须带随机令牌请求头 `X-Account-Token`（令牌在 `.bat` 打开的 URL `?t=` 里），否则 403；
  支持 `list` / `save` / `remove` / `http` / `ping`。
- `/api/http` 按 `manifest.json` 的 `http_allowed_urls` 做前缀通配校验（与服务端同一份清单），
  联网由 .NET `HttpClient` 代发，**不受浏览器 CORS 约束**。
- 页面用同源 `fetch('/api/xxx')` 调服务；账号库读写与旧版一致：schema 2、`gameUids` 合并去重、
  写前备份 `.bak`、写后回读校验、UTF-8 无 BOM。

> PowerShell 5.1 读无 BOM 的 UTF-8 `.ps1` 会按 ANSI(GBK) 解析，中文脚本必须带 UTF-8 BOM（本文件已带）。

---

## 三、四种运行模式

| 模式 | 行为 |
|---|---|
| **自动**（默认） | **给账号库里的全部账号签到**（不按当前 UID 过滤）；`genshin.uid()` 只用于日志对照 |
| **仅扫码登录新账号** | 只弹二维码登录，不做签到。日常添加账号请优先用 `账号管理.bat` 打开的页面 |
| **仅签到** | **同样给账号库里的全部账号签到**（可离线，不开游戏也能跑） |
| **查看账号列表** | 打印已存账号和它们关联的游戏 UID，不发任何签到请求 |

> 「自动」与「仅签到」签到范围一致（全部已存账号）；「仅签到」适合做纯定时的每日批量签到，
> 不需要开游戏。「自动」会额外读一次 `genshin.uid()` 并在日志里打印对照结果。

---

## 四、配置项

| 配置 | 说明 |
|---|---|
| 要签到的游戏 | 多选：原神 / 星穹铁道 / 绝区零。**默认只勾原神**。账号下没有该游戏角色会自动跳过（显示「该账号下没有此游戏的角色」）。需要星铁/绝区零请自行勾上——对没有该游戏的账号，勾着它每次只会多出一条噪音 |
| 手动 Cookie / SToken | **兜底方案**。留空用扫码。支持三种写法，见下 |
| 运行模式 | 见上表 |
| 发送通知 | 关闭后结果只写日志 |
| 随机延迟 0~10 分钟 | 定时任务建议开，降低风控 |
| 自定义 act_id | 活动换季失效时用，格式 `原神=e202xxx;星穹铁道=e202xxx` |

**手动凭据支持三种格式**（每行一个账号）：

```
ltuid_v2=123456789; cookie_token_v2=xxx; ltoken_v2=yyy     完整 Cookie
stoken=v2_abc123; stuid=123456789                           SToken + 账号 uid
v2_abc123                                                  裸 SToken（缺 uid，会被跳过）
```

---

## 五、签名说明

米游社不同接口的鉴权要求不一样，这是实测结论：

| 接口 | 需要 DS? | 额外头 |
|---|---|---|
| `binding/getUserGameRolesByCookie` | 需要 **DS2** | — |
| `event/luna/{info,sign}` | **不需要** | `x-rpc-signgame: hk4e/hkrpg/zzz` |
| `passport/...getCookieAccountInfoBySToken` | 不需要 | — |
| `ma-cn-passport/*/createQRLogin` | 不需要 | `x-rpc-app_id: bll8iq97cem8` |

- DS2 = `t,r,md5("salt=SALT&t=..&r=..&b=body&q=sortedQuery")`，盐 `xV8v4Qu54lUKrEYFZkJhB8cuOh9Asafs`
- DS1 = `t,r,md5("salt=SALT&t=..&r=..")`，盐 `4751cb5557bfad5e249e58462c39fb0a`

BGI 的 JS 引擎（ClearScript）没有 `crypto`，所以 `lib/md5.js` 是一份纯 JS 实现。

---

## 六、各游戏参数

| 游戏 | biz | 域名 | path | signgame | act_id |
|---|---|---|---|---|---|
| 原神 | `hk4e_cn` | `api-takumi.mihoyo.com` | `luna` | `hk4e` | `e202311201442471` |
| 星穹铁道 | `hkrpg_cn` | `api-takumi.mihoyo.com` | `luna` | `hkrpg` | `e202304121516551` |
| 绝区零 | `nap_cn` | `act-nap-api.mihoyo.com` | `luna/zzz` | `zzz` | `e202406242138391` |

⚠️ **绝区零的域名和其它两个不同**（`act-nap-api`），已在 `manifest.json` 的 `http_allowed_urls` 里单独登记。

---

## 七、返回值语义

| retcode | 含义 | 脚本处理 |
|---|---|---|
| `0` | 成功 | 显示获得的奖励 |
| `-5003` | 今日已签到 | 当作成功 |
| `-100` | 登录状态失效 | 区分「凭据不完整」与「真的过期」，分别提示 |
| `-464` | 请使用最新版本产品 | **不是版本问题**。老换票接口 `getCookieAccountInfoBySToken` 的返回，见第九节 |
| `-3501` | 二维码已失效 | 结束扫码流程 |
| `-3505` | 手机上取消了扫码 | 结束扫码流程 |
| `-3503` | 风控 | 重试 |
| `10001` | 参数错误（通常是 act_id 过期） | 提示去设置里改 act_id |

`first_bind: true` 表示这个角色还没在米游社绑定过，**必须先手动签一次**，脚本会跳过并提示。

---

## 八、常见问题

**Q：扫码成功了，但再运行却提示「凭据已失效」？**

这是 v1.0.0 / v1.1.0 的已知缺陷，v1.2.0 已修复。原因链条：

1. 旧版 `deriveCookie` 用的是**老的**换票接口
   （`getCookieAccountInfoBySToken` / `getLTokenBySToken`），它们已被米游社废弃，
   只会返回 `-464` / `-100`；
2. 换票失败时仍然返回了「只含 stoken」的 Cookie，被当成成功存进账号库；
3. 下次运行拿这个废 Cookie 调接口，必然 `-100`。

v1.2.0 的做法：
- 换票改用 **`POST /account/ma-cn-session/app/exchange`**（实测 `retcode=0`，
  能换出 `ltoken_v2` + `cookie_token_v2`），并配专用签名（见第九节）；
- 入库前用 `inspectCookie` 强制校验 —— **没有 `cookie_token`/`ltoken` 就拒绝入库**；
- 启动时自动清理旧版存下的废凭据。

→ 你现在只需要双击 `账号管理.bat` 重新添加账号（扫码或粘贴 Cookie）。

**Q：绝区零签到报 act_id 过期？**
活动换季时 act_id 会变。去米游社绝区零签到页抓一下新值，填到「自定义 act_id」。格式 `绝区零=e202406xxxxx`。

**Q：多个账号怎么加？**

双击 `账号管理.bat` 打开的页面里逐个添加（扫码或粘贴 Cookie），也可以用「仅扫码登录新账号」模式或一次性把多个 Cookie 粘到「手动 Cookie」里（每行一个）。日常推荐用 `账号管理.bat` 页面。

**Q：为什么签到成功但累计天数没变？**
看 `local/last_run.txt` 的具体返回。如果 `first_bind` 为 true 就是还需要手动签一次。

**Q：日志在哪？**
`log/better-genshin-impact<日期>.log`，搜「米游社」。

---

## 九、协议现状（2026-12-26 实测，重要）

这一节记录的是**踩过的坑与最终可用方案**，改代码前请先看。

### 9.1 换票接口换了，但能力没停

| 接口 | 结果 |
|---|---|
| ❌ `GET /account/auth/api/getCookieAccountInfoBySToken` | `-464` / `-100`，**老的，已废** |
| ❌ `GET /account/auth/api/getLTokenBySToken` | `1002`，**老的，已废** |
| ✅ `POST /account/ma-cn-session/app/exchange` | **`retcode=0`，正常换出 token** |

关键教训：老接口全线报错，**很容易误判成「米游社停用了换票能力」，但实际只是换了接口**。
判定「某个能力是否还可用」时，不要只试老接口就下结论。

实测（2026-12-26，真实 v2 stoken）：

```
POST https://passport-api.mihoyo.com/account/ma-cn-session/app/exchange
body: {"dst_token_type":2,"src_token":{"token":"v2_...","token_type":1},"mid":"00o3tb..."}
→ {"retcode":0,"data":{"token":{"token_type":2,"token":"v2_0FxuLHJ..."}}}
```

拿到后用 `build_cookie` 形态拼装，`getUserGameRolesByCookie` 与 `luna/info` 均 `retcode=0`。

### 9.2 换票接口的专用签名（最容易错的地方）

`session/app/exchange` **不能用** DS1 / DS2，它有一套独立签名：

| 项 | 值 |
|---|---|
| salt | `JwYDpKvLj6MrMqqYU6jTKF17KNO2PXoS` |
| 签名串 | `salt={salt}&t={t}&r={r}&b={body}&q=`（`q` 恒为空） |
| `r` | **6 位小写字母+数字**的随机串（不是 6 位纯数字） |
| `x-rpc-client_type` | `2` |
| `x-rpc-app_version` | `2.106.2` |
| `x-rpc-sdk_version` / `x-rpc-account_version` | `2.44.0` |
| `x-rpc-game_biz` | `bbs_cn` |

`b` 必须是**与实际发送完全一致**的 body 字符串（紧凑 JSON，无空格），否则签名对不上。

### 9.3 通道选择：必须 App 通道

| 通道 | `token_types` | 下发什么 | 凭据在哪 |
|---|---|---|---|
| **App** | **1** | **v2 stoken（可用于换票）** | **响应体 `data.tokens[token_type==1]`** ✅ |
| Web | 4 | `ltoken_v2` / `cookie_token_v2` | 只在 `Set-Cookie` ❌ |

Web 通道行不通，原因见 9.4。

### 9.4 为什么「逐条剥离 Set-Cookie」行不通（已废弃）

思路曾是：BGI 的 `Http.cs:107` 做 `ToDictionary(..., h => h.Value.First())`，
多条 `Set-Cookie` 只留第一条；而「CDN 不重发已持有的 cookie」，所以反复查询同一 ticket
把凭据一条条剥出来。

**实测证伪。** BGI 真实日志（`better-genshin-impact20261226.log`）：

```
12:38:54.368  queryQRStatus → Confirmed
12:38:54.738  queryQRStatus → Expired   ← 370ms 后同一个 ticket 已失效
```

**login ticket 是一次性的，确认即消费。** 根本没有第二轮可查，剥离逻辑必然拿不到任何东西。
`peelCredentials()` 已废弃为空实现。

> 顺带记一条仍然有效的坑：**BGI 的 ClearScript 引擎没有 `setTimeout`**
> （`Core/Script/EngineExtend.cs:151` 只注入 `sleep`）。任何等待都要用 `sleep`，
> 写成 `new Promise(r => setTimeout(r, n))` 会在真实 BGI 里抛 `ReferenceError`。

### 9.5 手动 Cookie 的正确获取方式

1. 浏览器登录 https://user.mihoyo.com
2. F12 → Application → Cookies → 选 `user.mihoyo.com`
3. 复制这几项：`ltuid_v2`、`cookie_token_v2`、`ltoken_v2`（有哪个复制哪个）
4. 拼成 `ltuid_v2=xxx; cookie_token_v2=yyy` 填进「手动 Cookie」

⚠️ **只填 `stoken=v2_xxx` 单独用不了** —— 必须配 `mid`，由脚本自动换票才行。
如果只贴 stoken，请在设置里一并确认 `mid` 能被解析出来，否则换票会失败。

---

## 九、文件说明

```
MysCheckIn/
├── manifest.json      调度器识别入口，含 http_allowed_urls 白名单
├── settings.json      设置界面定义
├── main.js            主流程：遍历全部账号签到、汇总
├── accounts.html      账号管理页面（由 账号管理.bat 打开）
├── 账号管理.bat        双击启动本机服务并打开账号管理页面
├── qr.html            扫码窗口（深色主题，内嵌 SVG 二维码）
├── tools/
│   └── accounts_server.ps1  仅监听 127.0.0.1 的本机服务：静态页 + /api 代理 + 账号库读写
├── lib/
│   ├── md5.js         纯 JS MD5（BGI 引擎无 crypto）
│   ├── mys.js         米游社协议层：DS 签名、HTTP、凭据派生、签到
│   ├── store.js       账号持久化：读写、备份、游戏 UID 索引（诊断用）
│   └── qrcode.js      二维码生成（qrcode-generator 1.4.4）
└── local/             运行时生成
    ├── accounts.json
    ├── accounts.bak.json
    └── last_run.txt
```

---

## 九·补、凭据自动续期（v1.5.0，解决「两天就失效」）

### 为什么两天就失效

| 凭据 | 有效期 | 说明 |
|---|---|---|
| `cookie_token_v2` | **约 48 小时** | 签到接口认它，所以每 2 天就 `-100` |
| `ltoken_v2` | 约 1 年 | — |
| `stoken` | 约 30 天 | 账号库里一直存着，但旧版没拿它续期 |

→ 结论：不是扫码出问题，是**派生 cookie 到期**；用 `stoken` 重换一套 `cookie_token_v2` 即可。

### 实现

- `lib/mys.js`：
  - `call()` 返回值补 `statusCode` 与 `aigis`（响应头带 `x-rpc-aigis` 即判风控）
  - `findHeader()`：大小写不敏感取响应头（BGI 返回的是 `Dictionary`，键大小写不定）
  - `exchangeTokenStrict(deviceId, stoken, mid, aid, dstType, label)`：严格换票，规则照搬
    FufuLauncher `PassportTokenExchange`（HTTP 2xx / aigis / retcode / token_type / v2_ 前缀 / user_info 串号，五项校验）
  - `refreshCookie(deviceId, stoken, mid, uid)`：**两票都拿到**才返回成功并拼装 cookie；只拿到一张返回 `{ok:false}`，不会覆盖原 cookie
  - `createClient()` 已导出 `refreshCookie`
- `main.js` `signGame(..., session)`：
  - `renewIfPossible()`：每账号每轮最多续期一次（`session.refreshed`）；成功后写 `account.cookie` + `account.lastRefreshAt`
  - 三处 `-100`（`getRoles` / `getSignInfo` / `doSign`）均先续期再重试一次
  - 续期失败**不重试**，`invalidDetail()` 把原因拼进 detail：区分「已续期仍被拒（stoken 过期）」与「续期失败：<原因>」
  - 续期成功立即 `saveStore` 落盘（避免后续网络中断丢凭据）
  - 汇总通知标题加「（已自动续期）」，并在正文列出已续期账号
- `lib/store.js`：`normalize()` 补 `lastRefreshAt = 0`
- `tools/accounts_server.ps1`：`Normalize-Store` 数值字段补 `lastRefreshAt`
- `accounts.html`：账号卡片新增「凭据续期」时间（`fmtTime(a.lastRefreshAt)`）

### 测试

两套 Node mock（不联网，直接 import 真实 `lib/mys.js` / `main.js`）：

```
node tests/test_refresh.mjs   # refreshCookie 严格校验：两票齐全 / 单票失败 / aigis / 串号 / 非2xx / token_type / v2前缀 / 缺字段
node tests/test_main.mjs      # 集成：-100 → 续期 → 重试一次 → 落盘 → 汇总通知（含两游戏共用一次续期）
```

> `test_main.mjs` 会在 `tests/` 下生成 `_main_probe.mjs`（已 gitignore），并把 `main.js` 的相对 import
> 改写成 `file:///` 绝对 URL 后用 `import()` 加载；BGI 全局（`settings`/`file`/`http`/`log`/`sleep`/
> `notification`/`genshin`/`htmlMask`）在 import 前挂到 `globalThis`。

### 关键约束（改代码时别破）

- **`manifest.json` 不要改 `http_allowed_urls`**：`https://passport-api.mihoyo.com/*` 已包含换票域名，
  改动白名单会让 BGI 的「JS HTTP 权限」授权自动失效，需用户重新启用。
- `exchangeToken`（旧的不严格版本）仍保留，供 `deriveCookie`（扫码/手动导入链路）使用；
  `refreshCookie` 只走 `exchangeTokenStrict`。
- `refreshCookie` 拼装的 cookie 字段与 `deriveCookie` 保持一致（6 个 `_v2` 字段 + 4 个旧字段兼容），
  不要只写 `_v2` 字段，否则部分接口读不到。

---

## 十、注意事项

- 本脚本会把**登录凭据明文存在本地**（`local/accounts.json`），请勿把该文件分享给他人
- 签到属于自动化操作，请自行评估账号风险；脚本已内置游戏间隔 2~5 秒的随机停顿与可选随机延迟
- act_id 是硬编码的，活动换季可能失效，这是米游社协议本身的限制
