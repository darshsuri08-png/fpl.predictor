# FPL Predictor - data snapshot for the hosted site
#
# Downloads everything the app needs from the official FPL API and football-data.co.uk, trims it to
# the fields the app uses, and writes static files to web/data/fpl/ and web/odds/. The hosted site reads
# these files, so visitors never call the FPL API themselves (it doesn't allow browser requests, and
# hundreds of visitors each downloading ~750 files would get the site blocked).
#
# Run by the GitHub Actions workflow every few hours. Works in Windows PowerShell 5.1 and PowerShell 7.
# Downloads are cached in .\cache (shared with server.ps1): finished gameweeks are kept for good,
# player histories for -HistoryMaxAgeHours, everything else is downloaded fresh each run.
param(
    [string]$Out = (Join-Path $PSScriptRoot 'web/data/fpl'),
    [string]$OddsOut = (Join-Path $PSScriptRoot 'web/odds'),
    [string]$CacheDir = (Join-Path $PSScriptRoot 'cache'),
    [int]$HistoryMaxAgeHours = 20
)

$ErrorActionPreference = 'Stop'
$started = Get-Date
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
foreach ($d in @($Out, $OddsOut, $CacheDir)) { New-Item -ItemType Directory -Force $d | Out-Null }
$Utf8 = New-Object Text.UTF8Encoding $false
$Inv = [Globalization.CultureInfo]::InvariantCulture

Add-Type -AssemblyName System.Net.Http
$Handler = New-Object System.Net.Http.HttpClientHandler
$Handler.AutomaticDecompression = [Net.DecompressionMethods]::GZip -bor [Net.DecompressionMethods]::Deflate
$Client = New-Object System.Net.Http.HttpClient($Handler)
$Client.Timeout = [TimeSpan]::FromSeconds(60)
$Client.DefaultRequestHeaders.UserAgent.ParseAdd('Mozilla/5.0 (fpl-predictor data build)')

function Get-CacheFile([string]$path) { Join-Path $CacheDir (($path.TrimEnd('/') -replace '[/\\]', '_') + '.json') }
function Write-Text([string]$file, [string]$text) { [IO.File]::WriteAllText($file, $text, $Utf8) }
function Read-Text([string]$file) { [IO.File]::ReadAllText($file, $Utf8) }

# Download FPL API paths into the cache, 12 at a time, retrying failures once. Returns the paths that still failed.
function Save-Fpl([string[]]$paths) {
    $failed = @()
    foreach ($attempt in 1, 2) {
        $todo = if ($attempt -eq 1) { @($paths) } else { @($failed) }
        $failed = @()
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
        if (-not $failed.Count) { break }
        Start-Sleep -Seconds 5
    }
    return $failed
}

function Test-CacheAge([string]$path, [double]$maxHours) {
    $f = Get-CacheFile $path
    (Test-Path $f) -and ((Get-Date) - (Get-Item $f).LastWriteTime).TotalHours -lt $maxHours
}

# JSON string literal
function Q($s) {
    if ($null -eq $s) { return 'null' }
    $sb = New-Object Text.StringBuilder
    [void]$sb.Append('"')
    foreach ($c in ([string]$s).ToCharArray()) {
        switch ($c) {
            '"' { [void]$sb.Append('\"') } '\' { [void]$sb.Append('\\') }
            "`n" { [void]$sb.Append('\n') } "`r" { [void]$sb.Append('\r') } "`t" { [void]$sb.Append('\t') }
            default { if ([int]$c -lt 32) { [void]$sb.Append(('\u{0:x4}' -f [int]$c)) } else { [void]$sb.Append($c) } }
        }
    }
    [void]$sb.Append('"')
    $sb.ToString()
}
# JSON number or string, keeping the API's own type (it sends xG as a string like "0.12")
function V($v) {
    if ($null -eq $v) { return 'null' }
    if ($v -is [string]) { return (Q $v) }
    if ($v -is [bool]) { return $(if ($v) { 'true' } else { 'false' }) }
    return ([double]$v).ToString('R', $Inv)
}

# ---------------------------------------------------------------- 1. players, teams, fixtures
Write-Host 'Downloading players and fixtures...'
$bad = Save-Fpl @('bootstrap-static/', 'fixtures/')
if ($bad.Count) { throw "FPL API unavailable ($($bad -join ', ')). Keeping the last published data." }
$bootstrapRaw = Read-Text (Get-CacheFile 'bootstrap-static/')
$fixturesRaw = Read-Text (Get-CacheFile 'fixtures/')
$bootstrap = $bootstrapRaw | ConvertFrom-Json
$fixtures = $fixturesRaw | ConvertFrom-Json
if (-not $bootstrap.elements -or -not $bootstrap.events) { throw 'FPL returned an unexpected bootstrap (the game may be updating).' }
Write-Text (Join-Path $Out 'bootstrap-static.json') $bootstrapRaw
Write-Text (Join-Path $Out 'fixtures.json') $fixturesRaw

# ---------------------------------------------------------------- 2. gameweek results (trimmed)
$gws = @($fixtures | Where-Object { $_.event -and ($_.finished -or $_.finished_provisional) } | ForEach-Object { [int]$_.event } | Sort-Object -Unique)
$checked = @{}
foreach ($e in $bootstrap.events) { if ($e.finished -and $e.data_checked -ne $false) { $checked[[int]$e.id] = $true } }
$need = @($gws | ForEach-Object { "event/$_/live/" } | Where-Object { -not ($checked[[int]($_ -replace '\D', '')] -and (Test-Path (Get-CacheFile $_))) })
Write-Host "Gameweeks with results: $($gws.Count) (downloading $($need.Count))"
$bad = Save-Fpl $need
if ($bad.Count) { throw "Could not download $($bad -join ', ')" }

$keep = 'minutes', 'total_points', 'goals_scored', 'assists', 'expected_goals', 'expected_assists', 'defensive_contribution', 'saves', 'bonus', 'yellow_cards'
foreach ($gw in $gws) {
    $j = Read-Text (Get-CacheFile "event/$gw/live/") | ConvertFrom-Json
    $sb = New-Object Text.StringBuilder
    [void]$sb.Append('{"elements":[')
    $firstEl = $true
    foreach ($el in $j.elements) {
        if (-not $firstEl) { [void]$sb.Append(',') }; $firstEl = $false
        [void]$sb.Append('{"id":').Append($el.id).Append(',"stats":{')
        $firstSt = $true
        foreach ($k in $keep) {
            if (-not $firstSt) { [void]$sb.Append(',') }; $firstSt = $false
            [void]$sb.Append('"').Append($k).Append('":').Append((V $el.stats.$k))
        }
        [void]$sb.Append('},"explain":[')
        $firstX = $true
        foreach ($x in @($el.explain)) {
            if ($null -eq $x) { continue }
            $mins = 0
            foreach ($st in @($x.stats)) { if ($st.identifier -eq 'minutes') { $mins = $st.value } }
            if (-not $firstX) { [void]$sb.Append(',') }; $firstX = $false
            [void]$sb.Append('{"fixture":').Append($x.fixture).Append(',"stats":[{"identifier":"minutes","value":').Append((V $mins)).Append('}]}')
        }
        [void]$sb.Append(']}')
    }
    [void]$sb.Append(']}')
    Write-Text (Join-Path $Out "event-$gw-live.json") $sb.ToString()
}

# ---------------------------------------------------------------- 3. player histories (trimmed)
$ids = @($bootstrap.elements | ForEach-Object { [int]$_.id })
$need = @($ids | ForEach-Object { "element-summary/$_/" } | Where-Object { -not (Test-CacheAge $_ $HistoryMaxAgeHours) })
Write-Host "Player histories: $($ids.Count) (downloading $($need.Count))"
$bad = Save-Fpl $need
if ($bad.Count) { Write-Warning "$($bad.Count) player histories failed; using older copies where available." }

$pastKeep = 'season_name', 'minutes', 'starts', 'total_points', 'goals_scored', 'assists', 'expected_goals', 'expected_assists', 'bonus', 'yellow_cards', 'saves', 'defensive_contribution', 'expected_goals_conceded', 'clean_sheets'
$sb = New-Object Text.StringBuilder
[void]$sb.Append('{')
$firstP = $true
$missing = 0
foreach ($id in $ids) {
    $f = Get-CacheFile "element-summary/$id/"
    if (-not (Test-Path $f)) { $missing++; continue }
    $s = Read-Text $f | ConvertFrom-Json
    if (-not $firstP) { [void]$sb.Append(',') }; $firstP = $false
    [void]$sb.Append('"').Append($id).Append('":{"history_past":[')
    $past = @($s.history_past)
    if ($past.Count -gt 5) { $past = $past[($past.Count - 5)..($past.Count - 1)] }
    $firstS = $true
    foreach ($h in $past) {
        if ($null -eq $h) { continue }
        if (-not $firstS) { [void]$sb.Append(',') }; $firstS = $false
        [void]$sb.Append('{')
        $firstK = $true
        foreach ($k in $pastKeep) {
            if (-not $firstK) { [void]$sb.Append(',') }; $firstK = $false
            [void]$sb.Append('"').Append($k).Append('":').Append((V $h.$k))
        }
        [void]$sb.Append('}')
    }
    [void]$sb.Append('],"history":[')
    $firstH = $true
    foreach ($h in @($s.history)) {
        if ($null -eq $h) { continue }
        if (-not $firstH) { [void]$sb.Append(',') }; $firstH = $false
        [void]$sb.Append('{"round":').Append($h.round).Append(',"transfers_balance":').Append((V $h.transfers_balance)).Append(',"selected":').Append((V $h.selected)).Append(',"value":').Append((V $h.value)).Append('}')
    }
    [void]$sb.Append(']}')
}
[void]$sb.Append('}')
Write-Text (Join-Path $Out 'history.json') $sb.ToString()
if ($missing) { Write-Warning "$missing players have no history yet." }

# ---------------------------------------------------------------- 4. bookmaker odds
# (PowerShell 7 turns ISO date strings into DateTime while parsing JSON; Windows PowerShell leaves them as text)
$kick = @($fixtures | Where-Object { $_.kickoff_time } | ForEach-Object {
        if ($_.kickoff_time -is [DateTime]) { $_.kickoff_time.ToUniversalTime() }
        else { [DateTime]::Parse($_.kickoff_time, $Inv, [Globalization.DateTimeStyles]::AdjustToUniversal) }
    } | Sort-Object)
$y = if ($kick.Count) { $kick[0].Year } else { (Get-Date).Year }
$code = ('{0:D2}{1:D2}' -f ($y % 100), (($y + 1) % 100))
$oddsFiles = @{ 'fixtures.csv' = 'https://www.football-data.co.uk/fixtures.csv'; "E0_$code.csv" = "https://www.football-data.co.uk/mmz4281/$code/E0.csv" }
foreach ($name in $oddsFiles.Keys) {
    try {
        $bytes = $Client.GetByteArrayAsync($oddsFiles[$name]).GetAwaiter().GetResult()
        [IO.File]::WriteAllBytes((Join-Path $OddsOut $name), $bytes)
        Write-Host "Odds: $name"
    }
    catch { Write-Warning "Odds file $name unavailable: $($_.Exception.Message)" }
}

# ---------------------------------------------------------------- 5. manifest (written last: the app trusts it)
$now = (Get-Date).ToUniversalTime()
$next = $bootstrap.events | Where-Object { $_.is_next } | Select-Object -First 1
$manifest = [ordered]@{
    updated   = $now.ToString('yyyy-MM-ddTHH:mm:ssZ', $Inv)
    version   = $now.ToString('yyyyMMddHHmm', $Inv)
    gameweeks = $gws
    nextGW    = if ($next) { [int]$next.id } else { $null }
    season    = $code
}
Write-Text (Join-Path $Out 'manifest.json') ($manifest | ConvertTo-Json -Compress)

$size = (Get-ChildItem $Out -File | Measure-Object Length -Sum).Sum / 1MB
Write-Host ('Done in {0:N0}s: {1} files, {2:N1} MB in {3}' -f ((Get-Date) - $started).TotalSeconds, (Get-ChildItem $Out -File).Count, $size, $Out)
