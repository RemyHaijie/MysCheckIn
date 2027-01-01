# MysCheckIn · 米游社自动签到（BetterGI JS 脚本）

在 [BetterGI](https://www.bettergi.com/) 调度器里运行的米游社每日签到脚本，支持**原神 / 星穹铁道 / 绝区零**，支持**多账号**。

- 账号凭据存在脚本目录本地，不填 Cookie、不串号
- **给账号库里所有已存账号逐个签到**（不需要开游戏，也不按当前 UID 只签一个号）
- 自动读取当前游戏 UID 仅用于日志对照；游戏没开也能离线批量签到
- 扫码添加账号走米游社 App 通道，凭据自动换取，无需手动抓包
- **凭据自动续期**：`cookie_token_v2` 约 48 小时到期，到期时用账号库里保存的 `stoken` 自动换新并重试，不用重新扫码
- **不依赖 BetterGI 本体任何更新**，装上就能用

---

## 快速开始

### 1. 安装

把整个 `MysCheckIn` 文件夹放进 BetterGI 的脚本目录：

```
<BetterGI 安装目录>\User\JsScript\MysCheckIn\
```

重启 BetterGI（或刷新脚本列表），调度器里会出现「米游社签到」。

### 2. 🔴 开启「JS HTTP权限」（必做）

BGI 默认禁止 JS 脚本发网络请求。**不开这个开关签到一定失败**，会报：

```
当前JS脚本不允许使用HTTP请求，请在调度器通用设置中启用"JS HTTP权限"
```

做法：调度器 → 选中本脚本 → 右键「**修改通用设置**」→ 把「**JS HTTP权限**」改为「**启用**」→ 关闭对话框。

> 注意：以后只要 `manifest.json` 里的 `http_allowed_urls` 有任何改动（哪怕只增减一条），
> 这个授权会自动失效，必须回来重新启用一次。这是 BGI 的防滥用设计，不是脚本的 bug。

### 3. 添加账号

打开脚本目录，**双击 `账号管理.bat`**：

1. 弹出黑色命令行窗口（**保持它开着**），浏览器自动打开账号管理页面
2. 点「＋ 添加账号」，任选一种方式：
   - **米游社扫码添加** —— 生成二维码，用米游社 App 扫码确认（推荐）
   - **粘贴 Cookie** —— 浏览器登录 [user.mihoyo.com](https://user.mihoyo.com) 后按 F12 → Application → Cookies，
     复制 `ltuid_v2` / `cookie_token_v2` / `ltoken_v2` 拼成 `ltuid_v2=xxx; cookie_token_v2=yyy` 粘贴
3. 添加完成即可关闭页面；黑窗口关掉即停止本机服务

### 4. 运行签到

调度器里运行本脚本即可。默认签到**原神**，需要星铁 / 绝区零请到「修改JS脚本自定义设置」里勾选。

---

## 配置项

| 配置 | 说明 |
|---|---|
| 要签到的游戏 | 多选：原神 / 星穹铁道 / 绝区零。**默认只勾原神**；账号下没有该游戏角色会自动跳过 |
| 手动 Cookie / SToken | 兜底方案，可留空。支持完整 Cookie / `stoken`+`uid` / 裸 SToken |
| 运行模式 | 自动（默认，给全部已存账号签到）/ 仅扫码登录新账号 / 仅签到 / 查看账号列表 |
| 发送通知 | 关闭后结果只写日志 |
| 随机延迟 0~10 分钟 | 定时任务建议开，降低风控 |
| 自定义 act_id | 活动换季失效时改，格式 `原神=e202xxx;星穹铁道=e202xxx` |

> 「仅签到」模式读不到 UID（游戏没开）时，会给账号库里**所有账号**签到，适合做纯定时每日签到。

---

## 实现流程

```
账号管理.bat ──▶ tools/accounts_server.ps1（只监听 127.0.0.1）
                    │  静态页 + /api 代理（代发联网，绕过 CORS）
                    ▼
              accounts.html  ──扫码/粘贴──▶ 校验凭据 ──▶ local/accounts.json
                                                            │
调度器运行 main.js                                          │
   │                                                        │
   ├─ 读取 local/accounts.json ──▶ 取出【全部已存账号】
   │         └─ 当前游戏 UID 仅打日志对照，不再作为筛选条件
   │                                                        │
   ├─ 对每个账号 × 勾选的游戏：
   │     binding/getUserGameRolesByCookie（DS2 签名）取角色
   │     event/luna/{info,sign} 签到（x-rpc-signgame 头，无需 DS）
   │     返回 0 成功 / -5003 今日已签 / -100 凭据失效
   │     └─ -100 时：stoken 自动续期（每账号每轮一次）→ 写回 cookie → 重试一次
   │
   └─ 汇总通知 + 写入 local/last_run.txt
```

**扫码添加账号的关键点**

- 走 **App 通道**（`token_types=1`）：扫码确认后 v2 stoken 在**响应体 `data.tokens`** 里，BGI 能正常读到
  （Web 通道的凭据只在 `Set-Cookie` 里，BGI 只保留第一条，读不全）
- 用 `POST /account/ma-cn-session/app/exchange` 把 stoken 换成 `ltoken_v2` / `cookie_token_v2`
- 入库前强制校验：**没有 `cookie_token` / `ltoken` 的凭据一律拒绝入库**

---

## 凭据自动续期（为什么不会再「过两天就失效」）

米游社的凭据有效期并不相同：

| 凭据 | 有效期 | 用途 |
|---|---|---|
| `cookie_token_v2` | **约 48 小时** | 签到接口认的就是它 |
| `ltoken_v2` | 约 1 年 | 账号接口 / 换票辅助 |
| `stoken` | 约 30 天 | 用来换上面两个 |

所以「扫码后过两天就签到失败」不是脚本坏了，而是 `cookie_token_v2` 到期了。

脚本的做法（`lib/mys.js` → `refreshCookie`）：

1. 签到请求返回 `-100`（登录状态失效）时，不直接放弃
2. 用账号库里保存的 `stoken + mid + 账号 uid` 调
   `POST https://passport-api.mihoyo.com/account/ma-cn-session/app/exchange`，
   分别换取新的 `cookie_token_v2`（`dst_token_type=4`）和 `ltoken_v2`（`dst_token_type=2`）
3. **两票都换到**才覆盖账号库里的 cookie，并写 `lastRefreshAt`（账号管理页面会显示「凭据续期」时间）
4. 换到后立即重试签到接口一次；**续期失败不会重试**，直接提示重新扫码
5. 每个账号每轮最多续期一次，避免死循环刷接口

严格的校验规则（照搬 FufuLauncher 的实现，并补了单测）：

- HTTP 非 2xx 或响应头带 `x-rpc-aigis`（风控挑战）→ 判失败
- `retcode != 0` / 没有 `data.token.token` → 判失败
- 返回的 `token_type` 必须等于请求的 `dst_token_type`
- token 必须以 `v2_` 开头
- `data.user_info` 里的 `aid` / `mid` 若存在，必须与本地账号一致（防串号）

> 什么时候仍然需要重新扫码：`stoken` 本身过期（约 30 天）或被风控要求重新验证。
> 这时通知里会明确写「自动续期失败：…，需重新扫码」，再去「账号管理.bat」重新添加即可。

---

## 文件说明

```
MysCheckIn/
├── manifest.json         调度器入口，含 http_allowed_urls 白名单
├── settings.json         设置界面定义
├── main.js               主流程：遍历账号库全部账号签到、汇总通知
├── accounts.html         账号管理页面
├── 账号管理.bat           双击启动本机服务并打开账号管理页面
├── qr.html               扫码窗口
├── tools/accounts_server.ps1   本机服务（仅 127.0.0.1）：静态页 + API 代理
├── lib/                  协议层（签名/HTTP/凭据派生）、账号存储、纯 JS MD5、二维码
├── local/                运行时生成：accounts.json、last_run.txt
└── AGENTREPORT.md        开发笔记与协议细节（面向维护者，普通用户无需阅读）
```

---

## 注意事项

- 登录凭据**明文存在本地** `local/accounts.json`，请勿分享该文件
- 签到属自动化操作，请自行评估账号风险；脚本已内置随机停顿与可选随机延迟
- `act_id` 是硬编码的，活动换季可能失效 —— 这是米游社协议本身的限制，可在配置项里覆盖
- 本脚本仅调用米游社官方接口，不修改游戏客户端，不涉及任何第三方注入

### 报「由于目标计算机积极拒绝，无法连接」怎么办

这是**本机网络/代理**问题，不是脚本参数问题。BGI 发请求用的是 .NET 默认 `HttpClient`，
会走 Windows 系统代理；如果系统代理指向一个已经退出的本地端口（比如关了 Clash 但开关没关），
连接会在代理那一跳被拒。

按顺序排查：

1. Windows 设置 → 网络和 Internet → 代理 → 关掉「使用代理服务器」（或把代理软件重新开起来）
2. 用浏览器打开 <https://api-takumi.mihoyo.com> ，能出内容才说明网络通
3. **重启 BGI** 后再运行本脚本（代理设置在进程内解析）

脚本已内置：连接层错误自动重试 3 次；仍然失败会在通知里直接写出这三步，并中止本轮，
不会再给后面每个账号各刷一遍同样的报错。
