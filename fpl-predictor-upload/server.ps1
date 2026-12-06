# FPL Predictor - local web server
# Serves the web app from .\web and proxies a whitelisted set of official FPL API
# endpoints (the FPL API does not allow direct browser requests), with a small disk cache.
param(
    [int]$Port = 8765,
    [switch]$NoBrowser
)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$Web = [IO.Path]::GetFullPath((Join-Path $Root 'web'))
$CacheDir = Join-Path $Root 'cache'
New-Item -ItemType Directory -Force $CacheDir | Out-Null
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$Allowed = @(
    '^bootstrap-static/$',
    '^fixtures/$',
    '^event/\d{1,2}/live/$',
    '^entry/\d{1,10}/$',
    '^entry/\d{1,10}/history/$',
    '^entry/\d{1,10}/event/\d{1,2}/picks/$',
    '^element-summary/\d{1,4}/$'
)

$Mime = @{
    '.html' = 'text/html; charset=utf-8'; '.js' = 'text/javascript; charset=utf-8'
    '.css' = 'text/css; charset=utf-8'; '.json' = 'application/json; charset=utf-8'
    '.csv' = 'text/csv; charset=utf-8'; '.svg' = 'image/svg+xml'; '.png' = 'image/png'; '.ico' = 'image/x-icon'
    '.webmanifest' = 'application/manifest+json'; '.txt' = 'text/plain; charset=utf-8'
}

function Get-TtlSeconds([string]$path) {
    if ($path -like 'entry/*') { return 120 }
    if ($path -like 'event/*') { return 900 }
    return 600
}

Add-Type -AssemblyName System.Net.Http
[Net.ServicePointManager]::DefaultConnectionLimit = 16
$Handler = New-Object System.Net.Http.HttpClientHandler
$Handler.AutomaticDecompression = [Net.DecompressionMethods]::GZip -bor [Net.DecompressionMethods]::Deflate
$Client = New-Object System.Net.Http.HttpClient($Handler)
$Client.Timeout = [TimeSpan]::FromSeconds(60)
$Client.DefaultRequestHeaders.UserAgent.ParseAdd('Mozilla/5.0 (local fpl-predictor)')

function Get-CacheFile([string]$path) { Join-Path $CacheDir (($path.TrimEnd('/') -replace '[/\\]', '_') + '.json') }

function Test-Fresh([string]$path, [int]$ttl) {
    $file = Get-CacheFile $path
    if (-not (Test-Path $file)) { return $false }
    if ($ttl -le 0) { $ttl = Get-TtlSeconds $path }
    return ((Get-Date) - (Get-Item $file).LastWriteTime).TotalSeconds -lt $ttl
}

function Test-AllowedPath([string]$api) {
    foreach ($re in $Allowed) { if ($api -match $re) { return $true } }
    return $false
}

# Download several endpoints in parallel into the cache (the FPL API can take seconds per call).
function Invoke-Prefetch([string[]]$paths, [bool]$fresh, [int]$ttl) {
    $todo = @($paths | Where-Object { (Test-AllowedPath $_) -and ($fresh -or -not (Test-Fresh $_ $ttl)) })
    $failed = @()
    # 12 at a time: fast, but gentle on the FPL servers
    for ($i = 0; $i -lt $todo.Count; $i += 12) {
        $jobs = @{}
        foreach ($p in $todo[$i..([Math]::Min($i + 11, $todo.Count - 1))]) {
            $jobs[$p] = $Client.GetByteArrayAsync("https://fantasy.premierleague.com/api/$p")
        }
        foreach ($p in $jobs.Keys) {
            try { [IO.File]::WriteAllBytes((Get-CacheFile $p), $jobs[$p].GetAwaiter().GetResult()) }
            catch { $failed += $p }
        }
    }
    return @{ fetched = $todo.Count; failed = $failed }
}

# Prefetch a list of endpoints, then return them in one JSON object {"path": <raw json>, ...}
# without re-parsing (PowerShell JSON parsing is slow).
function Get-Bundle([string[]]$paths, [bool]$fresh, [int]$ttl) {
    $null = Invoke-Prefetch $paths $fresh $ttl
    $sb = New-Object Text.StringBuilder
    [void]$sb.Append('{')
    $first = $true
    foreach ($p in $paths) {
        if (-not (Test-AllowedPath $p)) { continue }
        $file = Get-CacheFile $p
        if (-not (Test-Path $file)) { continue }
        if (-not $first) { [void]$sb.Append(',') }
        $first = $false
        [void]$sb.Append('"').Append($p).Append('":').Append([IO.File]::ReadAllText($file))
    }
    [void]$sb.Append('}')
    return [Text.Encoding]::UTF8.GetBytes($sb.ToString())
}

function Get-Fpl([string]$path, [bool]$fresh, [int]$ttl = 0) {
    $file = Get-CacheFile $path
    if (-not $fresh -and (Test-Fresh $path $ttl)) {
        return @{ Status = 200; Bytes = [IO.File]::ReadAllBytes($file) }
    }
    $req = [Net.HttpWebRequest]::Create("https://fantasy.premierleague.com/api/$path")
    $req.UserAgent = 'Mozilla/5.0 (local fpl-predictor)'
    $req.AutomaticDecompression = [Net.DecompressionMethods]::GZip -bor [Net.DecompressionMethods]::Deflate
    $req.Timeout = 30000
    try {
        $resp = $req.GetResponse()
        $ms = New-Object IO.MemoryStream
        $resp.GetResponseStream().CopyTo($ms)
        $resp.Close()
        $bytes = $ms.ToArray()
        [IO.File]::WriteAllBytes($file, $bytes)
        return @{ Status = 200; Bytes = $bytes }
    }
    catch [Net.WebException] {
        $code = 502
        if ($_.Exception.Response) { $code = [int]$_.Exception.Response.StatusCode }
        if ($code -ne 404 -and (Test-Path $file)) {
            # Upstream hiccup: serve the last good copy rather than failing.
            return @{ Status = 200; Bytes = [IO.File]::ReadAllBytes($file) }
        }
        $msg = if ($code -eq 404) { 'Not found on the FPL API (check the team ID).' } else { "FPL API error ($code). The game may be updating - try again in a few minutes." }
        return @{ Status = $code; Bytes = [Text.Encoding]::UTF8.GetBytes((@{ error = $msg } | ConvertTo-Json -Compress)) }
    }
}

function Send([Net.HttpListenerContext]$ctx, [int]$status, [byte[]]$bytes, [string]$type) {
    $res = $ctx.Response
    $res.StatusCode = $status
    $res.ContentType = $type
    $res.Headers.Add('Cache-Control', 'no-store')
    $res.ContentLength64 = $bytes.Length
    $res.OutputStream.Write($bytes, 0, $bytes.Length)
    $res.OutputStream.Close()
}

function Send-Json([Net.HttpListenerContext]$ctx, [int]$status, [string]$msg) {
    Send $ctx $status ([Text.Encoding]::UTF8.GetBytes((@{ error = $msg } | ConvertTo-Json -Compress))) $Mime['.json']
}

function Invoke-Request([Net.HttpListenerContext]$ctx) {
    $url = $ctx.Request.Url
    $path = [Uri]::UnescapeDataString($url.AbsolutePath)
    $query = $ctx.Request.QueryString
    $fresh = $query['fresh'] -eq '1'
    $ttl = 0
    if ($query['ttl'] -match '^\d{1,7}$') { $ttl = [Math]::Min([int]$query['ttl'], 2592000) }
    if ($path -eq '/fpl-prefetch') {
        $paths = @(($query['paths'] -split '\|') | Where-Object { $_ })
        $r = Invoke-Prefetch $paths $fresh $ttl
        Send $ctx 200 ([Text.Encoding]::UTF8.GetBytes(($r | ConvertTo-Json -Compress))) $Mime['.json']
        return
    }
    if ($path -eq '/fpl-bundle' -and $ctx.Request.HttpMethod -eq 'POST') {
        $reader = New-Object IO.StreamReader($ctx.Request.InputStream)
        $body = $reader.ReadToEnd(); $reader.Close()
        $paths = @(($body -split "`n") | ForEach-Object { $_.Trim() } | Where-Object { $_ } | Select-Object -First 1000)
        Send $ctx 200 (Get-Bundle $paths $fresh $ttl) $Mime['.json']
        return
    }
    if ($path.StartsWith('/fpl/')) {
        $api = $path.Substring(5)
        if (-not $api.EndsWith('/')) { $api += '/' }
        if (-not (Test-AllowedPath $api)) { Send-Json $ctx 400 'Endpoint not allowed'; return }
        $r = Get-Fpl $api $fresh $ttl
        Send $ctx $r.Status $r.Bytes $Mime['.json']
        return
    }
    # Bookmaker odds (football-data.co.uk, free, no key): upcoming fixtures and this season's results.
    if ($path -match '^/odds/(fixtures|E0_(\d{4}))\.csv$') {
        $name = $Matches[1]
        $src = if ($name -eq 'fixtures') { 'https://www.football-data.co.uk/fixtures.csv' } else { "https://www.football-data.co.uk/mmz4281/$($Matches[2])/E0.csv" }
        $file = Join-Path $CacheDir "odds_$name.csv"
        $life = if ($ttl -gt 0) { $ttl } else { 21600 }
        $fresh2 = (Test-Path $file) -and -not $fresh -and ((Get-Date) - (Get-Item $file).LastWriteTime).TotalSeconds -lt $life
        if (-not $fresh2) {
            try { [IO.File]::WriteAllBytes($file, $Client.GetByteArrayAsync($src).GetAwaiter().GetResult()) }
            catch { if (-not (Test-Path $file)) { Send-Json $ctx 502 'Odds source unavailable'; return } }
        }
        Send $ctx 200 ([IO.File]::ReadAllBytes($file)) 'text/csv; charset=utf-8'
        return
    }
    if ($path -eq '/') { $path = '/index.html' }
    $full = [IO.Path]::GetFullPath((Join-Path $Web ($path.TrimStart('/'))))
    if (-not $full.StartsWith($Web, [StringComparison]::OrdinalIgnoreCase) -or -not (Test-Path $full -PathType Leaf)) {
        Send-Json $ctx 404 'Not found'; return
    }
    $ext = [IO.Path]::GetExtension($full).ToLower()
    $type = if ($Mime.ContainsKey($ext)) { $Mime[$ext] } else { 'application/octet-stream' }
    Send $ctx 200 ([IO.File]::ReadAllBytes($full)) $type
}

$listener = New-Object Net.HttpListener
$listener.Prefixes.Add("http://localhost:$Port/")
try { $listener.Start() }
catch {
    Write-Host "Could not start on port $Port - is the app already running? Open http://localhost:$Port/" -ForegroundColor Yellow
    if (-not $NoBrowser) { Start-Process "http://localhost:$Port/" }
    exit 1
}
Write-Host "FPL Predictor running at http://localhost:$Port/  (press Ctrl+C to stop)" -ForegroundColor Green
if (-not $NoBrowser) { Start-Process "http://localhost:$Port/" }

try {
    while ($listener.IsListening) {
        $task = $listener.GetContextAsync()
        while (-not $task.AsyncWaitHandle.WaitOne(250)) { }
        $ctx = $task.GetAwaiter().GetResult()
        try { Invoke-Request $ctx }
        catch {
            Write-Host "Request error: $($_.Exception.Message)" -ForegroundColor Red
            try { Send-Json $ctx 500 $_.Exception.Message } catch { }
        }
    }
}
finally {
    $listener.Stop()
}
