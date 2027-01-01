<#
  米游社签到 · 账号管理本地服务

  为什么需要它：
    浏览器直接双击 accounts.html（file://）时——
      · 读不到脚本目录里的 local/accounts.json（file 页面不能读本地文件）
      · 也调不通米游社接口：实测接口只对 Origin=https://user.mihoyo.com 返回
        Access-Control-Allow-Origin，Origin=null / localhost 一律没有，fetch 会被浏览器拦
    所以这里起一个只监听 127.0.0.1 的服务：页面与 /api/* 同源，
    联网由 .NET HttpClient 代发（不受浏览器 CORS 约束），账号库由本机文件读写。

  安全约束：
    · 只绑定 127.0.0.1（外部机器访问不到）
    · 只放行 accounts.html 与 lib/ 下固定的 4 个脚本
    · /api/* 必须带页面上的随机令牌（X-Account-Token），别的网页/程序调不动
    · /api/http 只能访问 manifest.json 里 http_allowed_urls 声明的地址
    · 用 TcpListener 而不是 HttpListener：不需要管理员权限 / URLACL 注册

  用法：双击 账号管理.bat（会调用本脚本并自动打开浏览器）
#>
param(
    [switch]$NoBrowser,
    [int]$Port = 0
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Web.Extensions
Add-Type -AssemblyName System.Net.Http

$script:Utf8 = New-Object System.Text.UTF8Encoding($false)
$script:ScriptDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$script:StoreMain = Join-Path $script:ScriptDir 'local\accounts.json'
$script:StoreBak = Join-Path $script:ScriptDir 'local\accounts.bak.json'

$script:Ser = New-Object System.Web.Script.Serialization.JavaScriptSerializer
$script:Ser.MaxJsonLength = 67108864
$script:Ser.RecursionLimit = 100

# ---------- JSON 输出（自写，避开 PSObject 包装导致 JavaScriptSerializer 报循环引用） ----------

function Write-JsonString([string]$s) {
    $sb = New-Object System.Text.StringBuilder
    $null = $sb.Append('"')
    for ($i = 0; $i -lt $s.Length; $i++) {
        $ch = $s[$i]
        $code = [int]$ch
        if ($ch -eq '"') { $null = $sb.Append('\"') }
        elseif ($ch -eq '\') { $null = $sb.Append('\\') }
        elseif ($code -eq 8) { $null = $sb.Append('\b') }
        elseif ($code -eq 12) { $null = $sb.Append('\f') }
        elseif ($code -eq 10) { $null = $sb.Append('\n') }
        elseif ($code -eq 13) { $null = $sb.Append('\r') }
        elseif ($code -eq 9) { $null = $sb.Append('\t') }
        elseif ($code -lt 32) { $null = $sb.Append('\u' + $code.ToString('x4')) }
        else { $null = $sb.Append($ch) }
    }
    $null = $sb.Append('"')
    return $sb.ToString()
}

function Write-JsonValue($v) {
    if ($null -eq $v) { return 'null' }
    if ($v -is [string]) { return (Write-JsonString $v) }
    if ($v -is [bool]) {
        if ($v) { return 'true' }
        return 'false'
    }
    if ($v -is [System.Collections.IDictionary]) {
        $sb = New-Object System.Text.StringBuilder
        $null = $sb.Append('{')
        $first = $true
        foreach ($k in @($v.Keys)) {
            if (-not $first) { $null = $sb.Append(',') }
            $first = $false
            $null = $sb.Append((Write-JsonString ([string]$k)))
            $null = $sb.Append(':')
            $null = $sb.Append((Write-JsonValue $v[$k]))
        }
        $null = $sb.Append('}')
        return $sb.ToString()
    }
    if ($v -is [int] -or $v -is [long] -or $v -is [int16] -or $v -is [byte]) {
        return [string]$v
    }
    if ($v -is [double] -or $v -is [single] -or $v -is [decimal]) {
        return [System.Convert]::ToString($v, [System.Globalization.CultureInfo]::InvariantCulture)
    }
    if ($v -is [System.Collections.IEnumerable]) {
        $sb = New-Object System.Text.StringBuilder
        $null = $sb.Append('[')
        $first = $true
        foreach ($x in $v) {
            if (-not $first) { $null = $sb.Append(',') }
            $first = $false
            $null = $sb.Append((Write-JsonValue $x))
        }
        $null = $sb.Append(']')
        return $sb.ToString()
    }
    return (Write-JsonString ([string]$v))
}

function ConvertTo-JsonText($v) {
    return (Write-JsonValue $v)
}

# ---------- 小工具 ----------

function Read-TextFile([string]$path) {
    if (-not $path) { return $null }
    if (-not (Test-Path -LiteralPath $path)) { return $null }
    try { return [System.IO.File]::ReadAllText($path, $script:Utf8) } catch { return $null }
}

function Get-NowMs {
    return [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
}

function New-Dict {
    return @{}
}

# ---------- 账号库 ----------

function New-Store {
    return @{
        schema    = 2
        accounts  = @{}
        updatedAt = 0
    }
}

function Normalize-Store($raw) {
    if (-not ($raw -is [System.Collections.IDictionary])) { return (New-Store) }
    $store = New-Store
    $accs = $raw['accounts']
    if ($accs -is [System.Collections.IDictionary]) {
        foreach ($k in @($accs.Keys)) {
            $a = $accs[$k]
            if (-not ($a -is [System.Collections.IDictionary])) { continue }
            $acc = @{}
            foreach ($f in @($a.Keys)) { $acc[[string]$f] = $a[$f] }
            if (-not ($acc['gameUids'] -is [System.Collections.IList])) { $acc['gameUids'] = @() }
            foreach ($numField in @('createdAt', 'lastLoginAt', 'lastSignAt', 'lastRefreshAt')) {
                if (-not ($acc[$numField] -is [System.ValueType])) { $acc[$numField] = 0 }
            }
            if (-not $acc['nickname']) { $acc['nickname'] = '' }
            $acc['uid'] = [string]$k
            $store['accounts'][[string]$k] = $acc
        }
    }
    if ($raw['updatedAt'] -is [System.ValueType]) { $store['updatedAt'] = $raw['updatedAt'] }
    return $store
}

function Load-Store {
    foreach ($path in @($script:StoreMain, $script:StoreBak)) {
        $text = Read-TextFile $path
        if ($text -and $text.Trim()) {
            try {
                $obj = $script:Ser.DeserializeObject($text)
                if ($obj -is [System.Collections.IDictionary]) { return (Normalize-Store $obj) }
            } catch { }
        }
    }
    return (New-Store)
}

function Save-Store($store) {
    $store['updatedAt'] = Get-NowMs
    $json = ConvertTo-JsonText $store

    $dir = Split-Path -Parent $script:StoreMain
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }

    # 写前备份旧主文件
    $old = Read-TextFile $script:StoreMain
    if ($old -and $old.Trim()) {
        try { [System.IO.File]::WriteAllText($script:StoreBak, $old, $script:Utf8) } catch { }
    }

    [System.IO.File]::WriteAllText($script:StoreMain, $json, $script:Utf8)

    # 写后回读校验，避免半截文件把账号库弄坏
    $back = Read-TextFile $script:StoreMain
    if (-not ($back -and $back.Trim())) { throw '写入账号库后回读为空' }
    $null = $script:Ser.DeserializeObject($back)
}

function List-Accounts {
    $store = Load-Store
    $list = New-Object System.Collections.ArrayList
    foreach ($k in @($store['accounts'].Keys | Sort-Object)) {
        $a = $store['accounts'][$k]
        $copy = @{}
        foreach ($f in @($a.Keys)) { $copy[[string]$f] = $a[$f] }
        $copy['uid'] = [string]$k
        $null = $list.Add($copy)
    }
    return @{
        accounts  = $list.ToArray()
        updatedAt = $store['updatedAt']
        mainPath  = $script:StoreMain
    }
}

function Save-Account($account) {
    if (-not ($account -is [System.Collections.IDictionary])) { throw '缺少 account 参数' }
    $key = ([string]$account['uid']).Trim()
    if (-not $key) { throw '缺少账号 uid' }

    $store = Load-Store
    $merged = @{}

    $old = $store['accounts'][$key]
    if ($old -is [System.Collections.IDictionary]) {
        foreach ($f in @($old.Keys)) {
            if ([string]$f -eq 'gameUids') { continue }
            $merged[[string]$f] = $old[$f]
        }
    }

    # 新值覆盖旧值，gameUids 单独合并去重
    $newGameUids = @()
    foreach ($f in @($account.Keys)) {
        $name = [string]$f
        if ($name -eq 'gameUids') {
            $newGameUids = @($account[$f])
            continue
        }
        $merged[$name] = $account[$f]
    }

    $seen = New-Object 'System.Collections.Generic.List[string]'
    if ($old -is [System.Collections.IDictionary]) {
        foreach ($u in @($old['gameUids'])) {
            $s = ([string]$u).Trim()
            if ($s -and (-not $seen.Contains($s))) { $seen.Add($s) }
        }
    }
    foreach ($u in @($newGameUids)) {
        $s = ([string]$u).Trim()
        if ($s -and (-not $seen.Contains($s))) { $seen.Add($s) }
    }
    $merged['gameUids'] = $seen.ToArray()
    $merged['uid'] = $key
    if (-not $merged['nickname']) { $merged['nickname'] = '' }
    if ((-not ($merged['createdAt'] -is [System.ValueType])) -or ([int64]$merged['createdAt'] -le 0)) {
        $merged['createdAt'] = Get-NowMs
    }
    $merged['lastLoginAt'] = Get-NowMs

    $store['accounts'][$key] = $merged
    Save-Store $store

    return @{
        accountKey = $key
        account    = $merged
    }
}

function Remove-AccountByKey([string]$key) {
    $k = ([string]$key).Trim()
    $store = Load-Store
    if (-not $store['accounts'].ContainsKey($k)) {
        return @{ removed = $false }
    }
    $store['accounts'].Remove($k)
    Save-Store $store
    return @{ removed = $true }
}

# ---------- 联网代理（按 manifest.http_allowed_urls 白名单） ----------

function Get-AllowedUrls {
    $text = Read-TextFile (Join-Path $script:ScriptDir 'manifest.json')
    $allowed = @()
    if ($text -and $text.Trim()) {
        try {
            $m = $script:Ser.DeserializeObject($text)
            if (($m -is [System.Collections.IDictionary]) -and $m['http_allowed_urls']) {
                $allowed = @($m['http_allowed_urls'])
            }
        } catch { }
    }
    return $allowed
}

function Test-UrlAllowed([string]$url, [string[]]$allowed) {
    foreach ($a in $allowed) {
        $esc = [System.Text.RegularExpressions.Regex]::Escape([string]$a)
        $pattern = '^' + $esc.Replace('\*', '.*') + '$'
        if ([System.Text.RegularExpressions.Regex]::IsMatch($url, $pattern, [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)) {
            return $true
        }
    }
    return $false
}

$script:HttpClient = $null
function Get-HttpClient {
    if (-not $script:HttpClient) {
        # 🔴 必须 UseCookies=false：默认 true 时 .NET 会静默丢弃手动设置的 Cookie 头，
        #    导致 getUserGameRolesByCookie 拿不到角色（扫码后添加账号失败、账号不入库）。
        $handler = New-Object System.Net.Http.HttpClientHandler
        $handler.UseCookies = $false
        $c = New-Object System.Net.Http.HttpClient($handler)
        $c.Timeout = [TimeSpan]::FromSeconds(30)
        $script:HttpClient = $c
    }
    return $script:HttpClient
}

function Invoke-ProxyHttp($payload) {
    $method = 'GET'
    if ($payload['method']) { $method = ([string]$payload['method']).ToUpperInvariant() }
    $url = [string]$payload['url']
    if (-not $url) { throw '缺少 url' }

    $allowed = @(Get-AllowedUrls)
    if ($allowed.Count -eq 0) { throw '脚本 manifest.json 里没有配置 http_allowed_urls，无法联网' }
    if (-not (Test-UrlAllowed $url $allowed)) {
        throw ("URL 不在脚本允许的范围内：" + $url + "（允许：" + ($allowed -join ', ') + "）")
    }

    $body = $null
    if ($null -ne $payload['body']) { $body = [string]$payload['body'] }

    $headers = $payload['headers']
    if (($headers -is [string]) -and $headers.Trim()) {
        $headers = $script:Ser.DeserializeObject($headers)
    }

    $contentType = 'application/json'
    $plain = New-Object System.Collections.ArrayList
    if ($headers -is [System.Collections.IDictionary]) {
        foreach ($k in @($headers.Keys)) {
            $name = [string]$k
            $value = [string]$headers[$k]
            if ($name.ToLowerInvariant() -eq 'content-type') {
                $contentType = $value
                continue
            }
            $null = $plain.Add(@($name, $value))
        }
    }

    $req = New-Object System.Net.Http.HttpRequestMessage
    $req.Method = New-Object System.Net.Http.HttpMethod($method)
    $req.RequestUri = New-Object System.Uri($url)
    if ($null -ne $body) {
        # 🔴 mediaType 必须去掉参数（;charset=... 等）：.NET 的 MediaTypeHeaderValue
        #    构造函数不接受带参数的 media type，会抛 FormatException。
        #    编码由 $script:Utf8 负责，去掉参数不影响收发。
        $bareType = 'application/json'
        if ($contentType) {
            $mt = ([string]$contentType).Split(';')[0].Trim()
            if ($mt) { $bareType = $mt }
        }
        $req.Content = New-Object System.Net.Http.StringContent($body, $script:Utf8, $bareType)
        # charset 通过 Content-Type 参数正确方式回填（可选，.NET 默认已带 utf-8）
        if ($contentType -and ([string]$contentType) -match 'charset\s*=\s*([^;\s]+)') {
            try { $req.Content.Headers.ContentType.CharSet = $matches[1] } catch { }
        }
    }
    foreach ($pair in $plain) {
        $name = [string]$pair[0]
        $value = [string]$pair[1]
        if (-not $req.Headers.TryAddWithoutValidation($name, $value)) {
            if ($req.Content) { $null = $req.Content.Headers.TryAddWithoutValidation($name, $value) }
        }
    }

    $resp = (Get-HttpClient).SendAsync($req).GetAwaiter().GetResult()
    try {
        $respBody = $resp.Content.ReadAsStringAsync().GetAwaiter().GetResult()
        $dict = @{}
        foreach ($h in $resp.Headers) {
            $dict[$h.Key.ToLowerInvariant()] = @($h.Value)[0]
        }
        if ($resp.Content) {
            foreach ($h in $resp.Content.Headers) {
                $lk = $h.Key.ToLowerInvariant()
                if (-not $dict.ContainsKey($lk)) { $dict[$lk] = @($h.Value)[0] }
            }
        }
        return @{
            status_code = [int]$resp.StatusCode
            headers     = $dict
            body        = $respBody
        }
    } finally {
        $resp.Dispose()
    }
}

# ---------- 极简 HTTP/1.1 读写（TcpListener：免管理员权限） ----------

function Read-RequestFromStream($stream) {
    $buf = New-Object 'System.Collections.Generic.List[byte]'
    while ($true) {
        $b = $stream.ReadByte()
        if ($b -lt 0) { return $null }
        $buf.Add([byte]$b)
        if ($buf.Count -gt 262144) { return $null }
        if ($b -eq 10 -and $buf.Count -ge 4) {
            $n = $buf.Count
            if ($buf[$n - 4] -eq 13 -and $buf[$n - 3] -eq 10 -and $buf[$n - 2] -eq 13 -and $buf[$n - 1] -eq 10) { break }
        }
    }

    $raw = $buf.ToArray()
    $headText = [System.Text.Encoding]::ASCII.GetString($raw, 0, $raw.Length - 4)
    $lines = @($headText -split "`r`n")
    if ($lines.Count -lt 1) { return $null }
    $parts = @($lines[0] -split ' ')
    if ($parts.Count -lt 2) { return $null }

    $headers = @{}
    for ($i = 1; $i -lt $lines.Count; $i++) {
        $line = $lines[$i]
        $idx = $line.IndexOf(':')
        if ($idx -gt 0) {
            $headers[$line.Substring(0, $idx).Trim().ToLowerInvariant()] = $line.Substring($idx + 1).Trim()
        }
    }

    $length = 0
    if ($headers.ContainsKey('content-length')) {
        [int]::TryParse($headers['content-length'], [ref]$length) | Out-Null
    }

    $body = ''
    if ($length -gt 0) {
        $bodyBytes = New-Object byte[] $length
        $read = 0
        while ($read -lt $length) {
            $n = $stream.Read($bodyBytes, $read, $length - $read)
            if ($n -le 0) { break }
            $read += $n
        }
        $body = [System.Text.Encoding]::UTF8.GetString($bodyBytes, 0, $read)
    }

    return @{
        Method  = $parts[0].ToUpperInvariant()
        Target  = $parts[1]
        Headers = $headers
        Body    = $body
    }
}

function Send-Response($stream, [int]$code, [string]$reason, [string]$contentType, [byte[]]$body) {
    $head = "HTTP/1.1 " + $code + " " + $reason + "`r`n" +
            "Content-Type: " + $contentType + "`r`n" +
            "Content-Length: " + $body.Length + "`r`n" +
            "Cache-Control: no-store`r`n" +
            "X-Content-Type-Options: nosniff`r`n" +
            "Connection: close`r`n`r`n"
    $hb = [System.Text.Encoding]::ASCII.GetBytes($head)
    $stream.Write($hb, 0, $hb.Length)
    if ($body.Length -gt 0) { $stream.Write($body, 0, $body.Length) }
    $stream.Flush()
}

function Send-Bytes($stream, [byte[]]$bytes, [string]$contentType, [int]$code, [string]$reason) {
    Send-Response $stream $code $reason $contentType $bytes
}

function Send-Ok($stream, $data) {
    $json = ConvertTo-JsonText @{ ok = $true; data = $data }
    Send-Bytes $stream ([System.Text.Encoding]::UTF8.GetBytes($json)) 'application/json; charset=utf-8' 200 'OK'
}

function Send-Err($stream, [string]$message, [int]$code = 200) {
    $json = ConvertTo-JsonText @{ ok = $false; error = $message }
    $reason = 'OK'
    if ($code -eq 403) { $reason = 'Forbidden' }
    elseif ($code -eq 404) { $reason = 'Not Found' }
    elseif ($code -eq 500) { $reason = 'Internal Server Error' }
    Send-Bytes $stream ([System.Text.Encoding]::UTF8.GetBytes($json)) 'application/json; charset=utf-8' $code $reason
}

$script:StaticFiles = @{
    '/'              = 'accounts.html'
    '/index.html'    = 'accounts.html'
    '/accounts.html' = 'accounts.html'
    '/lib/qrcode.js' = 'lib\qrcode.js'
    '/lib/mys.js'    = 'lib\mys.js'
    '/lib/md5.js'    = 'lib\md5.js'
    '/lib/store.js'  = 'lib\store.js'
}

function Try-ServeStatic($stream, [string]$path) {
    $key = $path.ToLowerInvariant()
    if ($key -eq '/favicon.ico') {
        Send-Bytes $stream ([byte[]]@()) 'image/x-icon' 204 'No Content'
        return $true
    }
    if (-not $script:StaticFiles.ContainsKey($key)) { return $false }
    $file = Join-Path $script:ScriptDir $script:StaticFiles[$key]
    if (-not (Test-Path -LiteralPath $file)) { return $false }
    $bytes = [System.IO.File]::ReadAllBytes($file)
    $type = 'text/html; charset=utf-8'
    if ($key.EndsWith('.js')) { $type = 'text/javascript; charset=utf-8' }
    Send-Bytes $stream $bytes $type 200 'OK'
    return $true
}

# ---------- 主循环 ----------

$token = [Guid]::NewGuid().ToString('N')
$listener = $null
$startPort = 17991
if ($Port -gt 0) { $startPort = $Port }
for ($p = $startPort; $p -lt ($startPort + 60); $p++) {
    $cand = $null
    try {
        $cand = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, $p)
        $cand.Start()
        $listener = $cand
        $Port = $p
        break
    } catch {
        if ($cand) { try { $cand.Stop() } catch { } }
    }
}
if (-not $listener) { throw '找不到可用端口（17991-18050 都被占用），请先关闭多余的账号管理窗口' }

$pageUrl = 'http://127.0.0.1:' + $Port + '/?t=' + $token
Write-Host ''
Write-Host '  米游社账号管理' -ForegroundColor Cyan
Write-Host ('  浏览器地址：' + $pageUrl)
Write-Host '  只监听本机 127.0.0.1，其它机器访问不到。关掉这个黑窗口即停止服务。'
Write-Host ''

if (-not $NoBrowser) {
    try { Start-Process $pageUrl } catch { Write-Host ('  请手动在浏览器打开：' + $pageUrl) -ForegroundColor Yellow }
}

try {
    while ($true) {
        $client = $null
        $stream = $null
        try {
            $client = $listener.AcceptTcpClient()
            $client.ReceiveTimeout = 15000
            $client.SendTimeout = 15000
            $stream = $client.GetStream()

            $req = Read-RequestFromStream $stream
            if (-not $req) { continue }

            $path = [string]$req['Target']
            $qi = $path.IndexOf('?')
            if ($qi -ge 0) { $path = $path.Substring(0, $qi) }

            if ($req['Method'] -eq 'GET') {
                $served = Try-ServeStatic $stream $path
                if ($served -eq $true) { continue }
            }

            if ($path.StartsWith('/api/')) {
                $sent = ''
                if ($req['Headers'].ContainsKey('x-account-token')) { $sent = [string]$req['Headers']['x-account-token'] }
                if ($sent -ne $token) {
                    Send-Err $stream '缺少或错误的访问令牌，请用 账号管理.bat 重新打开' 403
                    continue
                }

                $action = $path.Substring(5).ToLowerInvariant()
                $payload = $null
                $bodyText = [string]$req['Body']
                if ($bodyText -and $bodyText.Trim()) {
                    try { $payload = $script:Ser.DeserializeObject($bodyText) } catch { $payload = $null }
                }
                if (-not ($payload -is [System.Collections.IDictionary])) { $payload = @{} }

                try {
                    if ($action -eq 'list') {
                        Send-Ok $stream (List-Accounts)
                    } elseif ($action -eq 'save') {
                        Send-Ok $stream (Save-Account $payload['account'])
                    } elseif ($action -eq 'remove') {
                        Send-Ok $stream (Remove-AccountByKey ([string]$payload['accountKey']))
                    } elseif ($action -eq 'http') {
                        Send-Ok $stream (Invoke-ProxyHttp $payload)
                    } elseif ($action -eq 'ping') {
                        Send-Ok $stream @{ ready = $true }
                    } else {
                        Send-Err $stream ('未知操作：' + $action)
                    }
                } catch {
                    Send-Err $stream $_.Exception.Message
                }
                continue
            }

            Send-Bytes $stream ([byte[]]@()) 'text/plain; charset=utf-8' 404 'Not Found'
        } catch {
            try {
                if ($stream) { Send-Err $stream $_.Exception.Message 500 }
            } catch { }
        } finally {
            try { if ($client) { $client.Close() } } catch { }
        }
    }
} finally {
    try { $listener.Stop() } catch { }
    try { if ($script:HttpClient) { $script:HttpClient.Dispose() } } catch { }
}
