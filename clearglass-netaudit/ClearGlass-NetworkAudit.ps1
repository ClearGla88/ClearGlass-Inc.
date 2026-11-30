#Requires -Version 5.1
<#
.SYNOPSIS
    ClearGlass Network Security and Performance Audit, version 2 (read-only).

.DESCRIPTION
    Collects evidence about one Windows host and the network path it uses, scores
    it, and writes a tamper-evident report: JSON, CSV, text and a self-contained
    HTML page, plus a SHA-256 manifest. Every finding is hash-chained to the one
    before it, so editing any finding after the run breaks verification.

    Read-only by design. The script never changes firewall rules, adapter or TCP
    settings, services, the registry, or router configuration, and it never asks
    for or stores passwords. The only files it writes are its own reports.

    Modes:
      Quick     Host posture only: adapter, link ceiling, Wi-Fi security, TCP stack,
                firewall, inbound rules, listeners, legacy protocols, Defender,
                hosts file, neighbour table, DNS configuration. No traffic leaves
                the host apart from DNS lookups the system already makes.
      Standard  Quick, plus gateway and internet latency, loss and jitter, TCP
                handshake time, path MTU, first hops (double NAT), public egress
                identity, DNS timing, DNSSEC validation and DNS interception
                probes, UPnP gateway discovery and port-mapping list, and
                interface counters.
      Deep      Standard, plus a management-port check of the default gateway only
                and a DNS benchmark against three public resolvers.

    Opt-in in Standard and Deep:
      -ActiveThroughput  Multi-stream download and upload test with latency sampled
                         under load (bufferbloat). Transfers real data, capped by
                         -ThroughputMaxMB. Skipped on metered connections unless
                         -AllowMetered.
      -SnmpCommunity     SNMPv2c read of the router's description, uptime, CPU load
                         and interface counters (only for routers that run SNMP).

.PARAMETER Mode
    Quick, Standard (default) or Deep.
.PARAMETER TestHost
    Internet reference host for latency, path MTU and hops. Default 1.1.1.1.
.PARAMETER PingCount
    Echo requests per latency test. Default 20.
.PARAMETER CounterSeconds
    Length of the passive interface-counter window. Default 10.
.PARAMETER PlanMbps
    Your ISP plan's download speed in Mbps (for example 3000). Enables the
    bottleneck analysis that compares the plan with what this device's link can carry.
.PARAMETER ActiveThroughput
    Run the active download/upload test (see Description).
.PARAMETER RouterIP
    Router address for UPnP, SNMP and the gateway port check. Default: the gateway
    of the active route.
.PARAMETER SnmpCommunity
    SNMPv2c community as a SecureString, for example: -SnmpCommunity (Read-Host -AsSecureString)
.PARAMETER BaselinePath
    A previous report.json. New listeners, firewall rules, UPnP mappings, DNS
    servers, hosts entries or a changed gateway MAC become findings.
.PARAMETER OutputDirectory
    Where to write reports. Default: .\ClearGlass-NetworkAudit\<timestamp>
.PARAMETER Redact
    Mask public IP addresses, MAC addresses (beyond the vendor prefix), SSIDs and
    the computer name, so the report can be shared.
.PARAMETER VerifyReport
    Verify an existing report.json (hash chain and manifest) and exit.

.EXAMPLE
    .\ClearGlass-NetworkAudit.ps1
.EXAMPLE
    .\ClearGlass-NetworkAudit.ps1 -Mode Deep -PlanMbps 3000 -ActiveThroughput
.EXAMPLE
    .\ClearGlass-NetworkAudit.ps1 -BaselinePath .\ClearGlass-NetworkAudit\20261130-101500\report.json
.EXAMPLE
    .\ClearGlass-NetworkAudit.ps1 -VerifyReport .\ClearGlass-NetworkAudit\20261130-101500\report.json

.NOTES
    Exit codes: 0 no warnings or failures, 1 warnings, 2 failures, 3 audit incomplete
    (a probe raised an error), 4 cannot run (not Windows, or verification failed).
    Run it elevated for full coverage; without elevation some probes report NOT_VERIFIED.
    Run it only on systems and networks you own or are authorized to assess.
    CLEARGLASS: See Through Everything.
#>
[CmdletBinding()]
param(
    [ValidateSet('Quick', 'Standard', 'Deep')][string]$Mode = 'Standard',
    [ValidateNotNullOrEmpty()][string]$TestHost = '1.1.1.1',
    [ValidateRange(4, 200)][int]$PingCount = 20,
    [ValidateRange(3, 300)][int]$CounterSeconds = 10,
    [ValidateRange(0, 100000)][int]$PlanMbps = 0,
    [switch]$ActiveThroughput,
    [ValidateRange(3, 60)][int]$ThroughputSeconds = 8,
    [ValidateRange(1, 16)][int]$ThroughputStreams = 4,
    [ValidateRange(50, 20000)][int]$ThroughputMaxMB = 3000,
    [ValidatePattern('^https://')][string]$DownloadUrl = 'https://speed.cloudflare.com/__down?bytes=25000000',
    [ValidatePattern('^https://')][string]$UploadUrl = 'https://speed.cloudflare.com/__up',
    [switch]$AllowMetered,
    [string]$RouterIP = '',
    [System.Security.SecureString]$SnmpCommunity,
    [ValidateRange(1, 65535)][int]$SnmpPort = 161,
    [switch]$SkipInternetTests,
    [switch]$SkipUPnP,
    [string]$BaselinePath = '',
    [string]$OutputDirectory = '',
    [switch]$Redact,
    [switch]$NoHtml,
    [switch]$PassThru,
    [string]$VerifyReport = ''
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
$script:CgVersion = '2.0.0'
$script:CgLastReport = $null
$script:CgSchema = 'clearglass.netaudit/2'

# ============================================================================
# Core: state, findings, hash chain, probe runner
# ============================================================================

function Get-CgSha256Hex {
    param([Parameter(Mandatory)][AllowEmptyString()][string]$Text)
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $bytes = $sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($Text))
        return ([System.BitConverter]::ToString($bytes) -replace '-', '').ToLowerInvariant()
    }
    finally { $sha.Dispose() }
}

function Initialize-CgState {
    param([string]$RunMode = 'Standard', [bool]$RedactOutput = $false)
    $script:CG = [ordered]@{
        RunId        = [guid]::NewGuid().ToString()
        Mode         = $RunMode
        Redact       = $RedactOutput
        StartedUtc   = [DateTime]::UtcNow
        Findings     = New-Object System.Collections.Generic.List[object]
        Facts        = [ordered]@{}
        Measurements = [ordered]@{}
        Probes       = New-Object System.Collections.Generic.List[object]
        Seq          = 0
        PrevHash     = ''
        Genesis      = ''
    }
    $script:CG.Genesis = Get-CgSha256Hex -Text ('ClearGlass-NetAudit|' + $script:CG.RunId)
    $script:CG.PrevHash = $script:CG.Genesis
}

# The canonical text a finding's hash covers. Every field is a string or an
# integer, so the text is identical after a JSON round trip on either
# PowerShell edition (time is Unix milliseconds, never a date string).
function Get-CgFindingCanonical {
    param([Parameter(Mandatory)]$Finding)
    $fields = foreach ($name in 'PrevHash', 'Seq', 'Id', 'Category', 'Check', 'Status', 'Severity',
        'Detail', 'Recommendation', 'Reference', 'EvidenceJson', 'UnixMs') {
        $value = $null
        if ($Finding -is [System.Collections.IDictionary]) { $value = $Finding[$name] }
        else { $p = $Finding.PSObject.Properties[$name]; if ($p) { $value = $p.Value } }
        if ($null -eq $value) { '' } else { [string]$value }
    }
    return ($fields -join [string][char]0x1F)
}

function Write-CgFindingLine {
    param($Finding)
    $colors = @{ PASS = 'Green'; INFO = 'Gray'; WARN = 'Yellow'; FAIL = 'Red'; NOT_VERIFIED = 'DarkYellow'; ERROR = 'Magenta' }
    $label = ('[{0}]' -f $Finding.Status).PadRight(15)
    Write-Host ('  {0}{1}: {2}' -f $label, $Finding.Check, $Finding.Detail) -ForegroundColor $colors[$Finding.Status]
}

function Add-CgFinding {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][string]$Id,
        [Parameter(Mandatory)][string]$Category,
        [Parameter(Mandatory)][string]$Check,
        [Parameter(Mandatory)][ValidateSet('PASS', 'INFO', 'WARN', 'FAIL', 'NOT_VERIFIED', 'ERROR')][string]$Status,
        [ValidateSet('', 'Info', 'Low', 'Medium', 'High', 'Critical')][string]$Severity = '',
        [AllowEmptyString()][string]$Detail = '',
        [AllowEmptyString()][string]$Recommendation = '',
        [AllowEmptyString()][string]$Reference = '',
        $Evidence = $null,
        [switch]$Silent
    )
    if (-not $Severity) {
        $Severity = switch ($Status) { 'FAIL' { 'High' } 'WARN' { 'Medium' } 'ERROR' { 'Medium' } default { 'Info' } }
    }
    $evidenceJson = ''
    if ($null -ne $Evidence) { $evidenceJson = ConvertTo-Json -InputObject $Evidence -Depth 6 -Compress }
    $script:CG.Seq++
    $finding = [ordered]@{
        Seq            = [int]$script:CG.Seq
        Id             = $Id
        Category       = $Category
        Check          = $Check
        Status         = $Status
        Severity       = $Severity
        Detail         = $Detail
        Recommendation = $Recommendation
        Reference      = $Reference
        EvidenceJson   = $evidenceJson
        UnixMs         = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        PrevHash       = $script:CG.PrevHash
        Hash           = ''
    }
    $finding.Hash = Get-CgSha256Hex -Text (Get-CgFindingCanonical -Finding $finding)
    $script:CG.PrevHash = $finding.Hash
    $object = [pscustomobject]$finding
    $script:CG.Findings.Add($object)
    if (-not $Silent) { Write-CgFindingLine -Finding $object }
}

function Test-CgFindingChain {
    # Returns $null when the chain is intact, otherwise a description of the first break.
    param([Parameter(Mandatory)][AllowEmptyCollection()][object[]]$Findings, [Parameter(Mandatory)][string]$Genesis)
    $prev = $Genesis
    $expectedSeq = 1
    foreach ($f in $Findings) {
        if ([string]$f.PrevHash -ne $prev) { return ('finding {0}: previous-hash link broken' -f $f.Seq) }
        if ([int]$f.Seq -ne $expectedSeq) { return ('finding {0}: sequence gap (expected {1})' -f $f.Seq, $expectedSeq) }
        $computed = Get-CgSha256Hex -Text (Get-CgFindingCanonical -Finding $f)
        if ($computed -ne [string]$f.Hash) { return ('finding {0}: content does not match its hash' -f $f.Seq) }
        $prev = [string]$f.Hash
        $expectedSeq++
    }
    return $null
}

function Invoke-CgProbe {
    param(
        [Parameter(Mandatory)][string]$Name,
        [Parameter(Mandatory)][scriptblock]$Body,
        [string[]]$Modes = @('Quick', 'Standard', 'Deep'),
        [switch]$NeedsInternet
    )
    $state = 'ok'
    if ($Modes -notcontains $script:CG.Mode) { $state = 'skipped (mode)' }
    elseif ($NeedsInternet -and $script:CgSkipInternet) { $state = 'skipped (-SkipInternetTests)' }
    if ($state -ne 'ok') {
        $script:CG.Probes.Add([pscustomobject]@{ Name = $Name; State = $state; Ms = 0 })
        return
    }
    Write-Host ('-- {0}' -f $Name) -ForegroundColor DarkCyan
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    try { $null = & $Body }
    catch {
        $state = 'error'
        $line = 0
        if ($_.InvocationInfo) { $line = $_.InvocationInfo.ScriptLineNumber }
        Add-CgFinding -Id ('AUDIT.PROBE.' + $Name) -Category 'Audit integrity' -Check ('Probe ' + $Name) -Status ERROR `
            -Detail ('Probe stopped at line {0}: {1}' -f $line, $_.Exception.Message) `
            -Recommendation 'Re-run from an elevated PowerShell. If it repeats, report this line number; the other probes are unaffected.'
    }
    finally {
        $sw.Stop()
        $script:CG.Probes.Add([pscustomobject]@{ Name = $Name; State = $state; Ms = [int]$sw.ElapsedMilliseconds })
    }
}

# ============================================================================
# Helpers: platform, properties, addresses, redaction, statistics, HTTP
# ============================================================================

function Test-CgIsWindows {
    if ($PSVersionTable.PSEdition -eq 'Desktop') { return $true }
    return [bool](Get-Variable -Name IsWindows -ValueOnly -ErrorAction SilentlyContinue)
}

function Test-CgAdmin {
    if (-not (Test-CgIsWindows)) { return $false }
    $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
    return (New-Object System.Security.Principal.WindowsPrincipal($identity)).IsInRole(
        [System.Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Test-CgCommand {
    param([Parameter(Mandatory)][string]$Name)
    return [bool](Get-Command -Name $Name -ErrorAction SilentlyContinue)
}

# Property access that tolerates properties missing on older Windows builds.
function Get-CgProp {
    param($Object, [Parameter(Mandatory)][string]$Name, $Default = $null)
    if ($null -eq $Object) { return $Default }
    if ($Object -is [System.Collections.IDictionary]) {
        if ($Object.Contains($Name) -and $null -ne $Object[$Name]) { return $Object[$Name] }
        return $Default
    }
    $p = $Object.PSObject.Properties[$Name]
    if ($null -eq $p -or $null -eq $p.Value) { return $Default }
    return $p.Value
}

function Get-CgRegValue {
    param([Parameter(Mandatory)][string]$Path, [Parameter(Mandatory)][string]$Name)
    $item = Get-ItemProperty -LiteralPath $Path -Name $Name -ErrorAction SilentlyContinue
    if ($null -eq $item) { return $null }
    return Get-CgProp -Object $item -Name $Name
}

# Classifies an IPv4 address: Loopback, LinkLocal, Private (RFC 1918),
# CGNAT (RFC 6598, 100.64.0.0/10), Multicast, Public, or Invalid (includes IPv6).
function Get-CgIPv4Class {
    param([AllowNull()][AllowEmptyString()][string]$Address)
    $ip = $null
    if (-not [System.Net.IPAddress]::TryParse([string]$Address, [ref]$ip)) { return 'Invalid' }
    if ($ip.AddressFamily -ne [System.Net.Sockets.AddressFamily]::InterNetwork) { return 'Invalid' }
    $b = $ip.GetAddressBytes()
    if ($b[0] -eq 127) { return 'Loopback' }
    if ($b[0] -eq 169 -and $b[1] -eq 254) { return 'LinkLocal' }
    if ($b[0] -eq 10) { return 'Private' }
    if ($b[0] -eq 172 -and $b[1] -ge 16 -and $b[1] -le 31) { return 'Private' }
    if ($b[0] -eq 192 -and $b[1] -eq 168) { return 'Private' }
    if ($b[0] -eq 100 -and $b[1] -ge 64 -and $b[1] -le 127) { return 'CGNAT' }
    if ($b[0] -ge 224 -and $b[0] -le 239) { return 'Multicast' }
    if ($b[0] -eq 0 -or $b[0] -ge 240) { return 'Invalid' }
    return 'Public'
}

function Protect-CgValue {
    param([AllowNull()][AllowEmptyString()][string]$Value, [ValidateSet('IP', 'MAC', 'SSID', 'Host', 'Text')][string]$Kind = 'Text')
    if ([string]::IsNullOrEmpty($Value) -or -not $script:CG.Redact) { return $Value }
    switch ($Kind) {
        'IP' {
            if (@('Private', 'Loopback', 'LinkLocal') -contains (Get-CgIPv4Class -Address $Value)) { return $Value }
            return '[redacted-ip]'
        }
        'MAC' {
            $hex = $Value -replace '[^0-9A-Fa-f]', ''
            if ($hex.Length -ge 6) { return ($hex.Substring(0, 6).ToUpperInvariant() + '-xxxxxx') }
            return '[redacted-mac]'
        }
        'SSID' { return '[redacted-ssid]' }
        'Host' { return '[redacted-host]' }
        default { return '[redacted]' }
    }
}

function Get-CgPercentile {
    param([double[]]$Sorted, [double]$Percent)
    $n = @($Sorted).Count
    if ($n -eq 0) { return $null }
    $rank = [int][math]::Ceiling($Percent / 100.0 * $n)
    if ($rank -lt 1) { $rank = 1 }
    if ($rank -gt $n) { $rank = $n }
    return $Sorted[$rank - 1]
}

# Summary statistics in arrival order. Jitter is the mean absolute difference
# between consecutive samples (the inter-arrival idea in RFC 3550, unsmoothed).
function Get-CgStats {
    param([double[]]$Values)
    $v = @($Values)
    if ($v.Count -eq 0) { return $null }
    $sorted = [double[]]@($v | Sort-Object)
    $n = $v.Count
    $sum = 0.0; foreach ($x in $v) { $sum += $x }
    $mean = $sum / $n
    $sq = 0.0; foreach ($x in $v) { $sq += ($x - $mean) * ($x - $mean) }
    $std = 0.0; if ($n -gt 1) { $std = [math]::Sqrt($sq / ($n - 1)) }
    $jit = 0.0
    if ($n -gt 1) { for ($i = 1; $i -lt $n; $i++) { $jit += [math]::Abs($v[$i] - $v[$i - 1]) }; $jit = $jit / ($n - 1) }
    return [pscustomobject]@{
        Count  = $n
        Min    = $sorted[0]
        Median = Get-CgPercentile -Sorted $sorted -Percent 50
        Mean   = [math]::Round($mean, 2)
        P95    = Get-CgPercentile -Sorted $sorted -Percent 95
        Max    = $sorted[$n - 1]
        StdDev = [math]::Round($std, 2)
        Jitter = [math]::Round($jit, 2)
    }
}

# Highest TCP payload rate an Ethernet link can carry. Each full frame costs
# MTU + 38 bytes on the wire (preamble and SFD 8, header 14, FCS 4, inter-frame
# gap 12) and carries MTU - 40 bytes of payload (IPv4 20 + TCP 20), less 12
# when TCP timestamps are in use. 1 Gbps at MTU 1500: 949.3 Mbps (941.5 with timestamps).
function Get-CgTcpCeilingMbps {
    param([double]$LinkMbps, [int]$Mtu = 1500, [bool]$Timestamps = $false)
    if ($LinkMbps -le 0 -or $Mtu -lt 576) { return $null }
    $mss = $Mtu - 40
    if ($Timestamps) { $mss -= 12 }
    return [math]::Round($LinkMbps * $mss / ($Mtu + 38), 1)
}

# Echo test with System.Net.NetworkInformation.Ping, which behaves the same on
# Windows PowerShell 5.1 and PowerShell 7 (Test-Connection does not).
function Invoke-CgPing {
    param([Parameter(Mandatory)][string]$Target, [int]$Count = 10, [int]$TimeoutMs = 1000,
        [int]$IntervalMs = 200, [int]$PayloadBytes = 32)
    $ping = New-Object System.Net.NetworkInformation.Ping
    $buffer = New-Object byte[] $PayloadBytes
    $options = New-Object System.Net.NetworkInformation.PingOptions(128, $false)
    $rtts = New-Object System.Collections.Generic.List[double]
    $statuses = [ordered]@{}
    try {
        for ($i = 0; $i -lt $Count; $i++) {
            $status = 'Exception'
            try {
                $reply = $ping.Send($Target, $TimeoutMs, $buffer, $options)
                $status = [string]$reply.Status
                if ($reply.Status -eq [System.Net.NetworkInformation.IPStatus]::Success) { $rtts.Add([double]$reply.RoundtripTime) }
            }
            catch { $status = 'Exception' }
            if ($statuses.Contains($status)) { $statuses[$status]++ } else { $statuses[$status] = 1 }
            if ($i -lt $Count - 1) { Start-Sleep -Milliseconds $IntervalMs }
        }
    }
    finally { $ping.Dispose() }
    return [pscustomobject]@{
        Target   = $Target
        Sent     = $Count
        Received = $rtts.Count
        LossPct  = [math]::Round(100.0 * ($Count - $rtts.Count) / $Count, 1)
        Stats    = Get-CgStats -Values $rtts.ToArray()
        Statuses = $statuses
    }
}

# Small HTTP client on HttpWebRequest: same behaviour on both editions, can
# bypass the proxy for LAN targets, follows redirects only when asked, caps the body.
function Invoke-CgHttp {
    param([Parameter(Mandatory)][string]$Uri, [string]$Method = 'GET', [AllowNull()][string]$Body = $null,
        [hashtable]$Headers = @{}, [string]$ContentType = '', [int]$TimeoutMs = 5000, [switch]$NoProxy, [switch]$FollowRedirects,
        [int]$MaxChars = 262144)
    $request = [System.Net.HttpWebRequest][System.Net.WebRequest]::Create($Uri)
    $request.Method = $Method
    $request.Timeout = $TimeoutMs
    $request.ReadWriteTimeout = $TimeoutMs
    $request.AllowAutoRedirect = [bool]$FollowRedirects
    if ($FollowRedirects) { $request.MaximumAutomaticRedirections = 3 }
    $request.UserAgent = 'ClearGlass-NetAudit/' + $script:CgVersion
    if ($NoProxy) { $request.Proxy = $null }
    foreach ($key in $Headers.Keys) { $request.Headers[$key] = [string]$Headers[$key] }
    if ($ContentType) { $request.ContentType = $ContentType }
    if ($null -ne $Body) {
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($Body)
        $request.ContentLength = $bytes.Length
        $stream = $request.GetRequestStream()
        try { $stream.Write($bytes, 0, $bytes.Length) } finally { $stream.Dispose() }
    }
    $response = $null
    try { $response = $request.GetResponse() }
    catch {
        $ex = $_.Exception
        while ($null -ne $ex -and -not ($ex -is [System.Net.WebException])) { $ex = $ex.InnerException }
        if ($null -ne $ex -and $null -ne $ex.Response) { $response = $ex.Response } else { throw }
    }
    try {
        $reader = New-Object System.IO.StreamReader($response.GetResponseStream())
        $buffer = New-Object char[] $MaxChars
        $read = $reader.ReadBlock($buffer, 0, $MaxChars)
        return [pscustomobject]@{
            StatusCode = [int]$response.StatusCode
            Body       = New-Object string($buffer, 0, $read)
            Headers    = $response.Headers
        }
    }
    finally { $response.Dispose() }
}

function Format-CgMbps {
    param($Value)
    if ($null -eq $Value) { return 'n/a' }
    return ('{0:N1} Mbps' -f [double]$Value)
}

function Resolve-CgIPv4 {
    param([Parameter(Mandatory)][string]$HostName)
    $ip = $null
    if ([System.Net.IPAddress]::TryParse($HostName, [ref]$ip)) { return $ip.ToString() }
    $addresses = @([System.Net.Dns]::GetHostAddresses($HostName) |
            Where-Object { $_.AddressFamily -eq [System.Net.Sockets.AddressFamily]::InterNetwork })
    if ($addresses.Count -eq 0) { return $null }
    return $addresses[0].ToString()
}

# ============================================================================
# Probes: host, active path, link ceiling, Wi-Fi, adapter tuning, TCP stack
# ============================================================================

function Invoke-CgHostIdentity {
    $os = Get-CimInstance -ClassName Win32_OperatingSystem
    $admin = Test-CgAdmin
    $script:CG.Facts['Host'] = [ordered]@{
        ComputerName = Protect-CgValue -Value $env:COMPUTERNAME -Kind Host
        OS           = [string]$os.Caption
        Version      = [string]$os.Version
        Build        = [string]$os.BuildNumber
        PowerShell   = $PSVersionTable.PSVersion.ToString()
        Edition      = [string]$PSVersionTable.PSEdition
        Elevated     = $admin
    }
    if ($admin) {
        Add-CgFinding -Id 'AUDIT.ELEVATION' -Category 'Audit integrity' -Check 'Elevation' -Status PASS `
            -Detail ('Running elevated on {0} build {1}, PowerShell {2}.' -f $os.Caption, $os.BuildNumber, $PSVersionTable.PSVersion)
    }
    else {
        Add-CgFinding -Id 'AUDIT.ELEVATION' -Category 'Audit integrity' -Check 'Elevation' -Status INFO -Severity Low `
            -Detail 'Not elevated: SMB configuration, Defender preferences and some firewall data may come back NOT_VERIFIED.' `
            -Recommendation 'Re-run from "Run as administrator" PowerShell for full coverage.'
    }
}

function Invoke-CgActivePath {
    $target = Resolve-CgIPv4 -HostName $TestHost
    if (-not $target) { $target = '1.1.1.1' }
    $route = $null
    if (Test-CgCommand -Name 'Find-NetRoute') {
        $candidates = @(Find-NetRoute -RemoteIPAddress $target -ErrorAction SilentlyContinue)
        $route = $candidates | Where-Object { $_.PSObject.Properties['NextHop'] } | Select-Object -First 1
    }
    if (-not $route) {
        $route = @(Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue) |
            Sort-Object -Property @{ Expression = { [int]$_.RouteMetric + [int](Get-CgProp -Object $_ -Name 'InterfaceMetric' -Default 0) } } |
            Select-Object -First 1
    }
    if (-not $route) {
        Add-CgFinding -Id 'NET.PATH' -Category 'Network path' -Check 'Active route' -Status FAIL `
            -Detail 'No IPv4 route to the internet exists on this host.' `
            -Recommendation 'Check that an adapter is connected and has received an address (ipconfig /all).'
        return
    }
    $ifIndex = [int]$route.InterfaceIndex
    $adapter = Get-NetAdapter -InterfaceIndex $ifIndex -IncludeHidden -ErrorAction SilentlyContinue
    $ipcfg = Get-NetIPConfiguration -InterfaceIndex $ifIndex -ErrorAction SilentlyContinue
    $ipif = Get-NetIPInterface -InterfaceIndex $ifIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue

    $description = [string](Get-CgProp -Object $adapter -Name 'InterfaceDescription' -Default '')
    $physical = [string](Get-CgProp -Object $adapter -Name 'PhysicalMediaType' -Default '')
    $isVirtual = [bool](Get-CgProp -Object $adapter -Name 'Virtual' -Default $false) -or
    ($description -match 'VPN|TAP-|WireGuard|Wintun|Tunnel|Hyper-V|Virtual|VMware|VirtualBox|Tailscale|ZeroTier')
    $kind = 'Other'
    if ($isVirtual) { $kind = 'Virtual' }
    elseif ($physical -match '802\.11' -or $description -match 'Wi-?Fi|Wireless|WLAN|802\.11') { $kind = 'Wi-Fi' }
    elseif ($physical -match '802\.3' -or $description -match 'Ethernet|GbE|Gigabit|Realtek PCIe|Intel\(R\) Ethernet') { $kind = 'Ethernet' }

    $gateway = [string]$route.NextHop
    $gwObject = Get-CgProp -Object $ipcfg -Name 'IPv4DefaultGateway'
    if ($gwObject) { $gateway = [string](@($gwObject)[0].NextHop) }
    if ($RouterIP) { $routerAddress = $RouterIP } else { $routerAddress = $gateway }
    $ipv4 = @(Get-CgProp -Object $ipcfg -Name 'IPv4Address' -Default @()) | Select-Object -First 1
    $ipv6 = @(Get-CgProp -Object $ipcfg -Name 'IPv6Address' -Default @())
    $dns = @(@(Get-CgProp -Object $ipcfg -Name 'DNSServer' -Default @()) | ForEach-Object { @($_.ServerAddresses) } |
            Where-Object { $_ } | Select-Object -Unique)
    $rxBps = [double](Get-CgProp -Object $adapter -Name 'ReceiveLinkSpeed' -Default 0)
    $txBps = [double](Get-CgProp -Object $adapter -Name 'TransmitLinkSpeed' -Default 0)

    $path = [ordered]@{
        Target         = $target
        InterfaceIndex = $ifIndex
        Alias          = [string](Get-CgProp -Object $adapter -Name 'Name' -Default ([string]$route.InterfaceAlias))
        Description    = $description
        Kind           = $kind
        LinkRxMbps     = [math]::Round($rxBps / 1e6, 1)
        LinkTxMbps     = [math]::Round($txBps / 1e6, 1)
        FullDuplex     = Get-CgProp -Object $adapter -Name 'FullDuplex'
        Mac            = Protect-CgValue -Value ([string](Get-CgProp -Object $adapter -Name 'MacAddress' -Default '')) -Kind MAC
        Driver         = [string](Get-CgProp -Object $adapter -Name 'DriverVersionString' -Default (Get-CgProp -Object $adapter -Name 'DriverVersion' -Default ''))
        DriverDate     = [string](Get-CgProp -Object $adapter -Name 'DriverDate' -Default '')
        IPv4           = [string](Get-CgProp -Object $ipv4 -Name 'IPAddress' -Default '')
        PrefixLength   = Get-CgProp -Object $ipv4 -Name 'PrefixLength'
        Gateway        = $gateway
        Router         = $routerAddress
        DnsServers     = $dns
        IPv6Global     = [bool](@($ipv6 | Where-Object { [string]$_.IPAddress -match '^[23]' }).Count)
        MtuIPv4        = [int](Get-CgProp -Object $ipif -Name 'NlMtu' -Default 1500)
        Dhcp           = [string](Get-CgProp -Object $ipif -Name 'Dhcp' -Default '')
    }
    $script:CG.Facts['Path'] = $path

    $speedText = 'link speed unknown'
    if ($path.LinkRxMbps -gt 0) { $speedText = ('{0} Mbps receive / {1} Mbps transmit' -f $path.LinkRxMbps, $path.LinkTxMbps) }
    Add-CgFinding -Id 'NET.PATH' -Category 'Network path' -Check 'Active route' -Status INFO `
        -Detail ("Traffic to {0} leaves via '{1}' ({2}, {3}), {4}; gateway {5}." -f $target, $path.Alias, $kind, $description, $speedText, $gateway) `
        -Evidence $path
    if ($kind -eq 'Virtual') {
        Add-CgFinding -Id 'NET.PATH.VIRTUAL' -Category 'Network path' -Check 'Tunnel or virtual adapter' -Status INFO `
            -Detail 'The active route uses a VPN or virtual adapter, so latency and throughput below describe the tunnel, not the physical link.' `
            -Recommendation 'Disconnect the VPN and re-run to baseline the physical connection.'
    }
    if ((Get-CgIPv4Class -Address $path.IPv4) -eq 'LinkLocal') {
        Add-CgFinding -Id 'NET.PATH.APIPA' -Category 'Network path' -Check 'IPv4 address' -Status FAIL `
            -Detail ('Self-assigned address {0}: DHCP did not answer.' -f $path.IPv4) `
            -Recommendation 'Check the cable or Wi-Fi association and the router DHCP server.'
    }
    if ($kind -eq 'Ethernet' -and $null -ne $path.FullDuplex -and -not [bool]$path.FullDuplex) {
        Add-CgFinding -Id 'NET.PATH.DUPLEX' -Category 'Network path' -Check 'Ethernet duplex' -Status FAIL `
            -Detail 'The Ethernet link negotiated half duplex, which causes collisions and severe throughput loss.' `
            -Recommendation 'Set Speed and Duplex to Auto Negotiation on both ends and replace the cable if it persists.'
    }
    if ($kind -eq 'Ethernet' -and $path.LinkRxMbps -gt 0 -and $path.LinkRxMbps -lt 1000) {
        Add-CgFinding -Id 'NET.PATH.SPEED' -Category 'Network path' -Check 'Ethernet negotiated speed' -Status WARN `
            -Detail ('The link negotiated {0} Mbps. Gigabit needs all four wire pairs; 100 Mbps usually means a damaged cable, a two-pair cable, or a 100 Mbps port.' -f $path.LinkRxMbps) `
            -Recommendation 'Swap in a known-good Cat5e or better cable and try another switch or router port.'
    }
}

function ConvertFrom-CgNetshKeyValue {
    # Parses "Key : Value" lines from netsh into blocks; a new block starts at $BlockKey.
    param([string[]]$Lines, [string]$BlockKey = 'Name')
    $blocks = New-Object System.Collections.Generic.List[object]
    $current = $null
    foreach ($line in $Lines) {
        if ($line -match '^\s*([^:]+?)\s*:\s(.*)$') {
            $key = $Matches[1].Trim()
            $value = $Matches[2].Trim()
            if ($key -eq $BlockKey -or $null -eq $current) {
                $current = [ordered]@{}
                $blocks.Add($current)
            }
            if (-not $current.Contains($key)) { $current[$key] = $value }
        }
    }
    return $blocks.ToArray()
}

function Get-CgFirstValue {
    param([System.Collections.IDictionary]$Block, [string[]]$Keys)
    foreach ($k in $Keys) { if ($Block.Contains($k) -and $Block[$k]) { return [string]$Block[$k] } }
    return ''
}

function Invoke-CgWifi {
    if (-not (Test-CgCommand -Name 'netsh.exe')) {
        Add-CgFinding -Id 'WIFI.STATE' -Category 'Wi-Fi' -Check 'Wi-Fi status' -Status NOT_VERIFIED -Detail 'netsh is not available.'
        return
    }
    $path = $script:CG.Facts['Path']
    $isWifiPath = ($null -ne $path -and $path.Kind -eq 'Wi-Fi')
    if ($isWifiPath) {
        $raw = @(& netsh.exe wlan show interfaces 2>&1 | ForEach-Object { [string]$_ })
        $blocks = @(ConvertFrom-CgNetshKeyValue -Lines $raw -BlockKey 'Name')
        $block = $blocks | Where-Object { (Get-CgFirstValue -Block $_ -Keys 'State') -match '^connected$' -and (Get-CgFirstValue -Block $_ -Keys 'SSID') } | Select-Object -First 1
        if (-not $block) {
            $why = 'netsh returned no connected interface.'
            if (($raw -join ' ') -match '(?i)location') { $why = 'Windows withheld Wi-Fi details because location access is off for desktop apps (Windows 11 24H2 and later).' }
            Add-CgFinding -Id 'WIFI.STATE' -Category 'Wi-Fi' -Check 'Wi-Fi connection details' -Status NOT_VERIFIED -Detail $why `
                -Recommendation 'Settings > Privacy & security > Location: turn on Location services and "Let desktop apps access your location", then re-run.' `
                -Reference 'https://learn.microsoft.com/windows/win32/nativewifi/wi-fi-access-location-changes'
        }
        else {
            $auth = Get-CgFirstValue -Block $block -Keys 'Authentication'
            $cipher = Get-CgFirstValue -Block $block -Keys 'Cipher'
            $signalText = Get-CgFirstValue -Block $block -Keys 'Signal'
            $signal = $null
            if ($signalText -match '(\d+)') { $signal = [int]$Matches[1] }
            $rx = $null; $tx = $null
            $rxText = Get-CgFirstValue -Block $block -Keys 'Receive rate (Mbps)'
            $txText = Get-CgFirstValue -Block $block -Keys 'Transmit rate (Mbps)'
            if ($rxText -match '([\d\.]+)') { $rx = [double]$Matches[1] }
            if ($txText -match '([\d\.]+)') { $tx = [double]$Matches[1] }
            $wifi = [ordered]@{
                SSID      = Protect-CgValue -Value (Get-CgFirstValue -Block $block -Keys 'SSID') -Kind SSID
                BSSID     = Protect-CgValue -Value (Get-CgFirstValue -Block $block -Keys 'AP BSSID', 'BSSID') -Kind MAC
                RadioType = Get-CgFirstValue -Block $block -Keys 'Radio type'
                Band      = Get-CgFirstValue -Block $block -Keys 'Band'
                Channel   = Get-CgFirstValue -Block $block -Keys 'Channel'
                Auth      = $auth
                Cipher    = $cipher
                SignalPct = $signal
                Rssi      = Get-CgFirstValue -Block $block -Keys 'Rssi'
                RxMbps    = $rx
                TxMbps    = $tx
            }
            $script:CG.Facts['WiFi'] = $wifi
            $status = 'PASS'; $severity = 'Info'; $rec = ''
            if ($auth -match '(?i)^open' -or $cipher -match '(?i)wep') {
                $status = 'FAIL'; $severity = 'Critical'
                $rec = 'Configure the access point for WPA3-Personal (or WPA2/WPA3 transition) with a long random passphrase.'
            }
            elseif ($auth -match '(?i)^WPA-' -or $cipher -match '(?i)TKIP') {
                $status = 'FAIL'; $severity = 'High'
                $rec = 'WPA (version 1) and TKIP are deprecated. Switch the access point to WPA2-AES or WPA3.'
            }
            elseif ($auth -match '(?i)WPA2-Personal') {
                $status = 'INFO'; $severity = 'Low'
                $rec = 'Acceptable. WPA3-Personal (SAE) adds resistance to offline passphrase guessing; enable it, or WPA2/WPA3 transition, if all your devices support it.'
            }
            Add-CgFinding -Id 'WIFI.SECURITY' -Category 'Wi-Fi' -Check 'Wi-Fi encryption' -Status $status -Severity $severity `
                -Detail ('{0} with {1} cipher on {2} {3} channel {4}.' -f $auth, $cipher, $wifi.RadioType, $wifi.Band, $wifi.Channel) `
                -Recommendation $rec -Evidence $wifi
            if ($null -ne $signal) {
                $sStatus = 'PASS'; $sRec = ''
                if ($signal -lt 40) { $sStatus = 'WARN'; $sRec = 'Weak signal lowers the PHY rate and adds retries. Move closer, remove obstructions, or add a wired access point.' }
                elseif ($signal -lt 60) { $sStatus = 'INFO'; $sRec = 'Moderate signal. Expect a lower PHY rate than the access point maximum.' }
                Add-CgFinding -Id 'WIFI.SIGNAL' -Category 'Wi-Fi' -Check 'Wi-Fi signal' -Status $sStatus `
                    -Detail ('Signal {0}% (RSSI {1}); PHY rate {2} Mbps receive / {3} Mbps transmit.' -f $signal, $wifi.Rssi, $rx, $tx) -Recommendation $sRec
            }
        }
    }
    # Saved profiles: an open network set to connect automatically lets a look-alike
    # access point with the same name capture this device's traffic.
    $profilesRaw = @(& netsh.exe wlan show profiles 2>&1 | ForEach-Object { [string]$_ })
    $names = @($profilesRaw | Where-Object { $_ -match '^\s*.*Profile\s*:\s(.+)$' } | ForEach-Object { ($_ -split ':\s', 2)[1].Trim() } |
            Where-Object { $_ -and $_ -notmatch '"' } | Select-Object -First 40)
    if ($names.Count -eq 0) {
        if (-not $isWifiPath) {
            Add-CgFinding -Id 'WIFI.STATE' -Category 'Wi-Fi' -Check 'Wi-Fi status' -Status INFO -Detail 'Active path is not Wi-Fi and no saved Wi-Fi profiles were readable.'
        }
        return
    }
    $risky = New-Object System.Collections.Generic.List[string]
    foreach ($name in $names) {
        $detail = @(& netsh.exe wlan show profile name="$name" 2>&1 | ForEach-Object { [string]$_ })
        $auths = @($detail | Where-Object { $_ -match '^\s*Authentication\s*:\s(.+)$' } | ForEach-Object { ($_ -split ':\s', 2)[1].Trim() })
        $auto = [bool](@($detail | Where-Object { $_ -match '^\s*Connection mode\s*:\s.*(?i)automatic' }).Count)
        if ($auto -and $auths.Count -gt 0 -and @($auths | Where-Object { $_ -notmatch '(?i)^open$' }).Count -eq 0) {
            $risky.Add((Protect-CgValue -Value $name -Kind SSID))
        }
    }
    if ($risky.Count -gt 0) {
        Add-CgFinding -Id 'WIFI.PROFILES.OPEN' -Category 'Wi-Fi' -Check 'Saved open networks' -Status WARN `
            -Detail ('{0} saved open network(s) connect automatically: {1}.' -f $risky.Count, ($risky -join ', ')) `
            -Recommendation 'Set these profiles to connect manually or forget them (netsh wlan delete profile name="..."), and use a VPN on open networks.' `
            -Evidence @{ Profiles = $risky.ToArray() }
    }
    else {
        Add-CgFinding -Id 'WIFI.PROFILES.OPEN' -Category 'Wi-Fi' -Check 'Saved open networks' -Status PASS `
            -Detail ('{0} saved profile(s) checked; none is an open network set to connect automatically.' -f $names.Count)
    }
}

function Invoke-CgLinkCeiling {
    $path = $script:CG.Facts['Path']
    if ($null -eq $path) {
        Add-CgFinding -Id 'PERF.CEILING' -Category 'Performance' -Check 'Link ceiling' -Status NOT_VERIFIED -Detail 'Active path unknown.'
        return
    }
    $timestamps = [bool]$script:CgTcpTimestamps
    if ($path.Kind -eq 'Virtual') {
        Add-CgFinding -Id 'PERF.CEILING' -Category 'Performance' -Check 'Link ceiling' -Status NOT_VERIFIED `
            -Detail ('The active route uses a virtual adapter reporting {0} Mbps. That figure is nominal, not a physical limit, so no ceiling is computed.' -f $path.LinkRxMbps) `
            -Recommendation 'Run the audit on the physical connection (VPN off) to compare the link with your plan.'
        return
    }
    if ($path.Kind -eq 'Wi-Fi') {
        $wifi = $script:CG.Facts['WiFi']
        $phy = $null
        if ($wifi) { $phy = Get-CgProp -Object $wifi -Name 'RxMbps' }
        if ($null -eq $phy -and $path.LinkRxMbps -gt 0) { $phy = $path.LinkRxMbps }
        $script:CG.Measurements['LinkCeilingMbps'] = $phy
        $script:CG.Measurements['LinkCeilingBasis'] = 'Wi-Fi PHY rate (upper bound; TCP goodput is lower)'
        $detail = ('Wi-Fi PHY rate {0} Mbps. This is the radio signalling rate; TCP goodput is always lower because of 802.11 framing, acknowledgements and shared airtime.' -f $phy)
        if ($PlanMbps -gt 0 -and $null -ne $phy -and $phy -lt $PlanMbps) {
            Add-CgFinding -Id 'PERF.CEILING' -Category 'Performance' -Check 'Link ceiling vs plan' -Status WARN `
                -Detail ($detail + (' Your plan is {0} Mbps, so this device cannot reach plan speed over this Wi-Fi link.' -f $PlanMbps)) `
                -Recommendation 'Measure plan speed from a wired multi-gigabit device. Over Wi-Fi, a 6 GHz (Wi-Fi 6E/7) connection close to the access point gives the highest rates.'
        }
        else {
            Add-CgFinding -Id 'PERF.CEILING' -Category 'Performance' -Check 'Link ceiling' -Status INFO -Detail $detail
        }
        return
    }
    if ($path.LinkRxMbps -le 0) {
        Add-CgFinding -Id 'PERF.CEILING' -Category 'Performance' -Check 'Link ceiling' -Status NOT_VERIFIED -Detail 'The adapter did not report a link speed.'
        return
    }
    $ceiling = Get-CgTcpCeilingMbps -LinkMbps $path.LinkRxMbps -Mtu $path.MtuIPv4 -Timestamps $timestamps
    $script:CG.Measurements['LinkCeilingMbps'] = $ceiling
    $script:CG.Measurements['LinkCeilingBasis'] = ('Ethernet {0} Mbps, MTU {1}, TCP timestamps {2}' -f $path.LinkRxMbps, $path.MtuIPv4, $timestamps)
    $detail = ('A {0} Mbps link at MTU {1} carries at most {2} Mbps of TCP payload (frame overhead 38 bytes, IPv4 and TCP headers 40).' -f $path.LinkRxMbps, $path.MtuIPv4, $ceiling)
    if ($PlanMbps -gt 0 -and $ceiling -lt 0.95 * $PlanMbps) {
        Add-CgFinding -Id 'PERF.CEILING' -Category 'Performance' -Check 'Link ceiling vs plan' -Status WARN -Severity High `
            -Detail ($detail + (' Your plan is {0} Mbps, so results near {1} Mbps are this link''s limit, not the router or its security features.' -f $PlanMbps, [math]::Floor($ceiling))) `
            -Recommendation 'To use more than one gigabit on one device you need a multi-gigabit path end to end: a 2.5/5/10 GbE adapter, a multi-gigabit router or switch port, and cable rated for it (2.5GBASE-T and 5GBASE-T run on Cat5e up to 100 m; 10GBASE-T needs Cat6A for 100 m).' `
            -Reference 'IEEE 802.3bz-2016 (2.5G/5GBASE-T); IEEE 802.3an-2006 (10GBASE-T)'
    }
    else {
        Add-CgFinding -Id 'PERF.CEILING' -Category 'Performance' -Check 'Link ceiling' -Status INFO -Detail $detail
    }
}

function Invoke-CgAdapterTuning {
    $path = $script:CG.Facts['Path']
    if ($null -eq $path -or $path.Kind -eq 'Virtual') {
        Add-CgFinding -Id 'NIC.TUNING' -Category 'Adapter' -Check 'Adapter settings' -Status NOT_VERIFIED -Detail 'No physical adapter on the active path.'
        return
    }
    $alias = $path.Alias
    $advanced = @(Get-NetAdapterAdvancedProperty -Name $alias -ErrorAction SilentlyContinue)
    $relevant = @($advanced | Where-Object { $_.DisplayName -match '(?i)energy|eee|green|speed|duplex|flow control|interrupt moderation|jumbo|large send|receive side|wake on|roaming aggressiveness|preferred band' } |
            ForEach-Object { [ordered]@{ Name = [string]$_.DisplayName; Value = [string]$_.DisplayValue } })
    $eee = @($advanced | Where-Object { $_.DisplayName -match '(?i)energy.efficient|\beee\b|green ethernet' -and [string]$_.DisplayValue -match '(?i)^(on|enabled)$' })
    if ($eee.Count -gt 0) {
        Add-CgFinding -Id 'NIC.EEE' -Category 'Adapter' -Check 'Energy Efficient Ethernet' -Status INFO -Severity Low `
            -Detail ('{0} is on. It saves power by idling the link between packets (IEEE 802.3az), which adds a small wake-up delay.' -f $eee[0].DisplayName) `
            -Recommendation 'Leave it on unless you see unexplained latency spikes; then test with it off and compare.'
    }
    $forced = @($advanced | Where-Object { $_.DisplayName -match '(?i)speed\s*(&|and)\s*duplex|link speed' -and [string]$_.DisplayValue -notmatch '(?i)auto' })
    if ($forced.Count -gt 0) {
        Add-CgFinding -Id 'NIC.FORCED' -Category 'Adapter' -Check 'Forced speed and duplex' -Status WARN `
            -Detail ('{0} is forced to "{1}". If the other end auto-negotiates, a duplex mismatch follows.' -f $forced[0].DisplayName, $forced[0].DisplayValue) `
            -Recommendation 'Set Speed and Duplex to Auto Negotiation unless a documented reason requires forcing it on both ends.'
    }
    $rss = Get-NetAdapterRss -Name $alias -ErrorAction SilentlyContinue
    if ($null -ne $rss -and -not [bool]$rss.Enabled -and $path.LinkRxMbps -ge 1000) {
        Add-CgFinding -Id 'NIC.RSS' -Category 'Adapter' -Check 'Receive Side Scaling' -Status WARN -Severity Low `
            -Detail 'RSS is off for this adapter, so receive processing runs on one CPU core, which can limit gigabit and faster throughput.' `
            -Recommendation 'Enable Receive Side Scaling in the adapter advanced properties unless a driver issue required turning it off.'
    }
    $power = Get-NetAdapterPowerManagement -Name $alias -ErrorAction SilentlyContinue
    $allowOff = [string](Get-CgProp -Object $power -Name 'AllowComputerToTurnOffDevice' -Default '')
    Add-CgFinding -Id 'NIC.SETTINGS' -Category 'Adapter' -Check 'Adapter settings' -Status INFO `
        -Detail ('{0} relevant advanced properties recorded; RSS {1}; power saving may turn the device off: {2}.' -f $relevant.Count, $(if ($rss) { [string]$rss.Enabled } else { 'n/a' }), $(if ($allowOff) { $allowOff } else { 'n/a' })) `
        -Evidence @{ Advanced = $relevant; RssEnabled = $(if ($rss) { [bool]$rss.Enabled } else { $null }); AllowComputerToTurnOffDevice = $allowOff }
}

function Invoke-CgTcpStack {
    $settings = @(Get-NetTCPSetting -ErrorAction SilentlyContinue | Where-Object { @('Internet', 'InternetCustom') -contains [string]$_.SettingName })
    if ($settings.Count -eq 0) {
        Add-CgFinding -Id 'TCP.AUTOTUNING' -Category 'TCP stack' -Check 'Receive window auto-tuning' -Status NOT_VERIFIED -Detail 'Get-NetTCPSetting returned no Internet template.'
        return
    }
    $order = @{ 'Disabled' = 0; 'HighlyRestricted' = 1; 'Restricted' = 2; 'Normal' = 3; 'Experimental' = 4 }
    $levels = @($settings | ForEach-Object { [string]$_.AutoTuningLevelLocal } | Where-Object { $order.ContainsKey($_) })
    $worst = $levels | Sort-Object { $order[$_] } | Select-Object -First 1
    $internet = $settings | Where-Object { [string]$_.SettingName -eq 'Internet' } | Select-Object -First 1
    if (-not $internet) { $internet = $settings[0] }
    $script:CgTcpTimestamps = ([string](Get-CgProp -Object $internet -Name 'Timestamps' -Default '') -eq 'Enabled')
    $stack = [ordered]@{
        AutoTuning         = ($settings | ForEach-Object { '{0}={1}' -f $_.SettingName, $_.AutoTuningLevelLocal }) -join ', '
        CongestionProvider = [string](Get-CgProp -Object $internet -Name 'CongestionProvider' -Default '')
        EcnCapability      = [string](Get-CgProp -Object $internet -Name 'EcnCapability' -Default '')
        Timestamps         = [string](Get-CgProp -Object $internet -Name 'Timestamps' -Default '')
        InitialCongestionWindowMss = Get-CgProp -Object $internet -Name 'InitialCongestionWindowMss'
    }
    $offload = Get-NetOffloadGlobalSetting -ErrorAction SilentlyContinue
    if ($offload) {
        $stack['ReceiveSideScaling'] = [string]$offload.ReceiveSideScaling
        $stack['ReceiveSegmentCoalescing'] = [string]$offload.ReceiveSegmentCoalescing
    }
    $script:CG.Facts['TcpStack'] = $stack
    # With auto-tuning disabled the receive window stays at 65,535 bytes, so one
    # connection is capped at 65535 * 8 / RTT bits per second (about 26 Mbps at 20 ms).
    $capAt20 = [math]::Round(65535 * 8 / 0.020 / 1e6, 1)
    switch ($worst) {
        'Disabled' {
            Add-CgFinding -Id 'TCP.AUTOTUNING' -Category 'TCP stack' -Check 'Receive window auto-tuning' -Status FAIL -Severity High `
                -Detail ('Auto-tuning is Disabled ({0}). The receive window stays at 64 KB, capping each download connection at about {1} Mbps on a 20 ms path.' -f $stack.AutoTuning, $capAt20) `
                -Recommendation 'Restore the default from an elevated prompt: netsh interface tcp set global autotuninglevel=normal. "Optimizer" tools commonly disable it.' `
                -Reference 'https://learn.microsoft.com/windows-server/networking/technologies/network-subsystem/net-sub-performance-tuning-nics' -Evidence $stack
        }
        { $_ -in 'HighlyRestricted', 'Restricted' } {
            Add-CgFinding -Id 'TCP.AUTOTUNING' -Category 'TCP stack' -Check 'Receive window auto-tuning' -Status WARN `
                -Detail ('Auto-tuning is {0} ({1}); window growth is limited, which can cap single-connection throughput on fast or long paths.' -f $worst, $stack.AutoTuning) `
                -Recommendation 'Return it to Normal (the Windows default): netsh interface tcp set global autotuninglevel=normal.' `
                -Reference 'https://learn.microsoft.com/windows-server/networking/technologies/network-subsystem/net-sub-performance-tuning-nics' -Evidence $stack
        }
        default {
            Add-CgFinding -Id 'TCP.AUTOTUNING' -Category 'TCP stack' -Check 'Receive window auto-tuning' -Status PASS `
                -Detail ('Auto-tuning {0}; congestion provider {1}; ECN {2}; timestamps {3}.' -f $stack.AutoTuning, $stack.CongestionProvider, $stack.EcnCapability, $stack.Timestamps) -Evidence $stack
        }
    }
    if ($offload -and [string]$offload.ReceiveSideScaling -eq 'Disabled') {
        Add-CgFinding -Id 'TCP.RSS' -Category 'TCP stack' -Check 'Receive Side Scaling (global)' -Status WARN -Severity Low `
            -Detail 'RSS is disabled globally, so network receive work is confined to one CPU core.' `
            -Recommendation 'netsh interface tcp set global rss=enabled (the default), unless a documented driver issue requires otherwise.'
    }
}

# ============================================================================
# Probes: host security (firewall, exposure, listeners, legacy protocols,
# Defender, hosts file, neighbour table, IPv6 transition tunnels)
# ============================================================================

# Ports whose exposure matters. WindowsDefault marks services every Windows
# install runs; for those, exposure depends on the firewall, not the listener.
$script:CgRiskyPorts = @(
    @{ Port = 21; Proto = 'TCP'; Name = 'FTP (cleartext)'; Sev = 'High'; WindowsDefault = $false }
    @{ Port = 22; Proto = 'TCP'; Name = 'SSH server'; Sev = 'Low'; WindowsDefault = $false }
    @{ Port = 23; Proto = 'TCP'; Name = 'Telnet (cleartext)'; Sev = 'Critical'; WindowsDefault = $false }
    @{ Port = 135; Proto = 'TCP'; Name = 'RPC endpoint mapper'; Sev = 'Medium'; WindowsDefault = $true }
    @{ Port = 137; Proto = 'UDP'; Name = 'NetBIOS name service'; Sev = 'Medium'; WindowsDefault = $true }
    @{ Port = 138; Proto = 'UDP'; Name = 'NetBIOS datagram'; Sev = 'Medium'; WindowsDefault = $true }
    @{ Port = 139; Proto = 'TCP'; Name = 'NetBIOS session (SMB over NetBIOS)'; Sev = 'Medium'; WindowsDefault = $true }
    @{ Port = 445; Proto = 'TCP'; Name = 'SMB file sharing'; Sev = 'High'; WindowsDefault = $true }
    @{ Port = 1433; Proto = 'TCP'; Name = 'Microsoft SQL Server'; Sev = 'High'; WindowsDefault = $false }
    @{ Port = 1900; Proto = 'UDP'; Name = 'SSDP / UPnP discovery'; Sev = 'Low'; WindowsDefault = $true }
    @{ Port = 2375; Proto = 'TCP'; Name = 'Docker API without TLS'; Sev = 'Critical'; WindowsDefault = $false }
    @{ Port = 3306; Proto = 'TCP'; Name = 'MySQL'; Sev = 'High'; WindowsDefault = $false }
    @{ Port = 3389; Proto = 'TCP'; Name = 'Remote Desktop'; Sev = 'High'; WindowsDefault = $false }
    @{ Port = 5355; Proto = 'UDP'; Name = 'LLMNR'; Sev = 'Medium'; WindowsDefault = $true }
    @{ Port = 5432; Proto = 'TCP'; Name = 'PostgreSQL'; Sev = 'High'; WindowsDefault = $false }
    @{ Port = 5900; Proto = 'TCP'; Name = 'VNC remote control'; Sev = 'High'; WindowsDefault = $false }
    @{ Port = 5985; Proto = 'TCP'; Name = 'WinRM over HTTP'; Sev = 'Medium'; WindowsDefault = $false }
    @{ Port = 5986; Proto = 'TCP'; Name = 'WinRM over HTTPS'; Sev = 'Low'; WindowsDefault = $false }
    @{ Port = 6379; Proto = 'TCP'; Name = 'Redis'; Sev = 'High'; WindowsDefault = $false }
    @{ Port = 9200; Proto = 'TCP'; Name = 'Elasticsearch'; Sev = 'High'; WindowsDefault = $false }
    @{ Port = 11211; Proto = 'TCP'; Name = 'Memcached'; Sev = 'High'; WindowsDefault = $false }
    @{ Port = 27017; Proto = 'TCP'; Name = 'MongoDB'; Sev = 'High'; WindowsDefault = $false }
)

# A rule is unscoped only when no program, AppX package or service limits it.
# Built-in app rules (for example "Desktop App Web Viewer") leave Program at
# Any but are bound to their package SID, so they are not allow-everything rules.
function Test-CgUnscopedRule {
    param([string]$Program = 'Any', [string]$Package = '', [string]$Service = 'Any')
    $noPackage = (-not $Package) -or @('Any', '*') -contains $Package
    return ($Program -eq 'Any' -and $noPackage -and $Service -eq 'Any')
}

function Test-CgPortInSpec {
    # True when a firewall LocalPort list names the port explicitly or in a range.
    param([string[]]$Spec, [int]$Port)
    foreach ($item in @($Spec)) {
        $s = [string]$item
        if ($s -match '^\d+$' -and [int]$s -eq $Port) { return $true }
        if ($s -match '^(\d+)-(\d+)$' -and $Port -ge [int]$Matches[1] -and $Port -le [int]$Matches[2]) { return $true }
    }
    return $false
}

function Invoke-CgFirewall {
    $profiles = @(Get-NetFirewallProfile -PolicyStore ActiveStore)
    $evidence = New-Object System.Collections.Generic.List[object]
    $loggingOn = 0
    foreach ($p in $profiles) {
        $enabled = ([string]$p.Enabled -ne 'False')
        $inbound = [string]$p.DefaultInboundAction
        $row = [ordered]@{
            Profile = [string]$p.Name; Enabled = [string]$p.Enabled; DefaultInbound = $inbound
            DefaultOutbound = [string]$p.DefaultOutboundAction; LogBlocked = [string]$p.LogBlocked
            LogFile = [string]$p.LogFileName; AllowInboundRules = [string](Get-CgProp -Object $p -Name 'AllowInboundRules' -Default '')
        }
        $evidence.Add($row)
        if ([string]$p.LogBlocked -eq 'True') { $loggingOn++ }
        if (-not $enabled) {
            Add-CgFinding -Id ('FW.PROFILE.' + $row.Profile.ToUpperInvariant()) -Category 'Firewall' -Check ('Firewall ' + $row.Profile + ' profile') -Status FAIL -Severity High `
                -Detail ('The {0} profile is off in the effective (ActiveStore) policy.' -f $row.Profile) `
                -Recommendation 'Turn it back on: Windows Security > Firewall & network protection. Find what turned it off (third-party suite or policy) before re-enabling.' -Evidence $row
        }
        elseif ($inbound -eq 'Allow') {
            Add-CgFinding -Id ('FW.PROFILE.' + $row.Profile.ToUpperInvariant()) -Category 'Firewall' -Check ('Firewall ' + $row.Profile + ' profile') -Status FAIL -Severity High `
                -Detail ('The {0} profile allows unsolicited inbound traffic by default.' -f $row.Profile) `
                -Recommendation 'Set the default inbound action back to Block; allow only what you need with explicit rules.' -Evidence $row
        }
        else {
            Add-CgFinding -Id ('FW.PROFILE.' + $row.Profile.ToUpperInvariant()) -Category 'Firewall' -Check ('Firewall ' + $row.Profile + ' profile') -Status PASS `
                -Detail ('On; default inbound {0}, outbound {1}.' -f $inbound, $row.DefaultOutbound) -Evidence $row
        }
    }
    $script:CG.Facts['FirewallProfiles'] = $evidence.ToArray()
    if ($loggingOn -eq 0) {
        Add-CgFinding -Id 'FW.LOGGING' -Category 'Firewall' -Check 'Dropped-packet logging' -Status INFO -Severity Low `
            -Detail 'No profile logs dropped packets, so there is no local record of blocked connection attempts.' `
            -Recommendation 'To keep evidence: Set-NetFirewallProfile -All -LogBlocked True -LogMaxSizeKilobytes 16384 (elevated). This script does not change it.'
    }
}

function Invoke-CgFirewallRules {
    $rules = @(Get-NetFirewallRule -PolicyStore ActiveStore -Direction Inbound -Enabled True -Action Allow)
    $ports = @{}; foreach ($f in @(Get-NetFirewallPortFilter -PolicyStore ActiveStore -ErrorAction SilentlyContinue)) { $ports[[string]$f.InstanceID] = $f }
    $addresses = @{}; foreach ($f in @(Get-NetFirewallAddressFilter -PolicyStore ActiveStore -ErrorAction SilentlyContinue)) { $addresses[[string]$f.InstanceID] = $f }
    $apps = @{}; foreach ($f in @(Get-NetFirewallApplicationFilter -PolicyStore ActiveStore -ErrorAction SilentlyContinue)) { $apps[[string]$f.InstanceID] = $f }
    $services = @{}; foreach ($f in @(Get-NetFirewallServiceFilter -PolicyStore ActiveStore -ErrorAction SilentlyContinue)) { $services[[string]$f.InstanceID] = $f }
    $exposures = New-Object System.Collections.Generic.List[object]
    $broad = New-Object System.Collections.Generic.List[object]
    $publicRules = New-Object System.Collections.Generic.List[string]
    $joined = 0
    foreach ($rule in $rules) {
        $ruleProfile = [string]$rule.Profile
        if ($ruleProfile -notmatch 'Any|Public') { continue }
        $key = [string]$rule.InstanceID
        $publicRules.Add([string]$rule.DisplayName)
        $pf = $ports[$key]
        if ($null -eq $pf) { continue }
        $joined++
        $remote = 'Any'
        if ($addresses.ContainsKey($key)) { $remote = (@($addresses[$key].RemoteAddress) | ForEach-Object { [string]$_ }) -join ',' }
        $program = 'Any'; $package = ''; $service = 'Any'
        if ($apps.ContainsKey($key)) {
            $program = [string](Get-CgProp -Object $apps[$key] -Name 'Program' -Default 'Any')
            $package = [string](Get-CgProp -Object $apps[$key] -Name 'Package' -Default '')
        }
        if ($services.ContainsKey($key)) { $service = [string](Get-CgProp -Object $services[$key] -Name 'Service' -Default 'Any') }
        $localPorts = @($pf.LocalPort | ForEach-Object { [string]$_ })
        $proto = [string]$pf.Protocol
        if ($localPorts -contains 'Any' -and (Test-CgUnscopedRule -Program $program -Package $package -Service $service) -and @('Any', 'TCP', 'UDP') -contains $proto -and $remote -match 'Any') {
            $broad.Add([ordered]@{ Rule = [string]$rule.DisplayName; Profile = $ruleProfile; Protocol = $proto; Remote = $remote })
        }
        foreach ($entry in $script:CgRiskyPorts) {
            if (($proto -eq 'Any' -or $proto -eq $entry.Proto) -and (Test-CgPortInSpec -Spec $localPorts -Port $entry.Port)) {
                $exposures.Add([ordered]@{
                        Rule = [string]$rule.DisplayName; Profile = $ruleProfile; Protocol = $entry.Proto; Port = $entry.Port
                        Service = $entry.Name; Severity = $entry.Sev; Remote = $remote; Program = $program
                    })
            }
        }
    }
    $script:CG.Facts['PublicAllowRules'] = @($publicRules | Sort-Object -Unique)
    if ($publicRules.Count -gt 0 -and $joined -eq 0) {
        Add-CgFinding -Id 'FW.RULES' -Category 'Firewall' -Check 'Inbound allow rules' -Status NOT_VERIFIED `
            -Detail ('{0} inbound allow rules apply to Public or Any profiles, but their port filters could not be read.' -f $publicRules.Count)
        return
    }
    foreach ($e in $exposures) {
        $anywhere = ($e.Remote -match 'Any')
        $status = 'WARN'
        if ($anywhere -and @('Critical', 'High') -contains $e.Severity) { $status = 'FAIL' }
        Add-CgFinding -Id ('FW.EXPOSE.{0}.{1}' -f $e.Protocol, $e.Port) -Category 'Firewall' -Check ('Inbound {0} {1} allowed' -f $e.Protocol, $e.Port) `
            -Status $status -Severity $e.Severity `
            -Detail ("Rule '{0}' allows {1} ({2} {3}) from {4} on profile {5}." -f $e.Rule, $e.Service, $e.Protocol, $e.Port, $e.Remote, $e.Profile) `
            -Recommendation 'Disable the rule if you do not use the service, or limit it to the Private profile and to LocalSubnet or specific addresses.' -Evidence $e
    }
    foreach ($b in $broad) {
        Add-CgFinding -Id 'FW.BROAD' -Category 'Firewall' -Check 'Allow-everything inbound rule' -Status WARN -Severity High `
            -Detail ("Rule '{0}' allows {1} from {2} with no program, app-package or service restriction (profile {3})." -f $b.Rule, $(if ($b.Protocol -eq 'Any') { 'every port and protocol' } else { 'every ' + $b.Protocol + ' port' }), $b.Remote, $b.Profile) `
            -Recommendation 'Replace it with rules scoped to the program and ports that need them.' -Evidence $b
    }
    Add-CgFinding -Id 'FW.RULES' -Category 'Firewall' -Check 'Inbound allow rules' -Status INFO `
        -Detail ('{0} enabled inbound allow rules; {1} apply to Public or Any profiles; {2} name a sensitive port; {3} allow everything.' -f $rules.Count, $publicRules.Count, $exposures.Count, $broad.Count)
}

function Get-CgProcessName {
    param([int]$ProcessId, [hashtable]$Cache)
    if ($Cache.ContainsKey($ProcessId)) { return $Cache[$ProcessId] }
    $name = 'pid ' + $ProcessId
    if ($ProcessId -eq 4) { $name = 'System' }
    else {
        $p = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
        if ($p) { $name = [string]$p.ProcessName }
    }
    $Cache[$ProcessId] = $name
    return $name
}

function Invoke-CgListeners {
    $cache = @{}
    $entries = New-Object System.Collections.Generic.List[object]
    foreach ($c in @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue)) {
        $addr = [string]$c.LocalAddress
        if ($addr -match '^(127\.|::1$|::ffff:127\.)') { continue }
        $entries.Add([ordered]@{ Proto = 'TCP'; Address = $addr; Port = [int]$c.LocalPort; Process = Get-CgProcessName -ProcessId ([int]$c.OwningProcess) -Cache $cache })
    }
    $udpWatch = @($script:CgRiskyPorts | Where-Object { $_.Proto -eq 'UDP' } | ForEach-Object { $_.Port }) + @(161, 5353)
    foreach ($u in @(Get-NetUDPEndpoint -ErrorAction SilentlyContinue)) {
        $addr = [string]$u.LocalAddress
        if ($addr -match '^(127\.|::1$)' -or $udpWatch -notcontains [int]$u.LocalPort) { continue }
        $entries.Add([ordered]@{ Proto = 'UDP'; Address = $addr; Port = [int]$u.LocalPort; Process = Get-CgProcessName -ProcessId ([int]$u.OwningProcess) -Cache $cache })
    }
    $keys = @($entries | ForEach-Object { '{0}/{1} {2}' -f $_.Proto, $_.Port, $_.Process } | Sort-Object -Unique)
    $script:CG.Facts['Listeners'] = $keys
    $flagged = 0
    foreach ($entry in $script:CgRiskyPorts) {
        if ($entry.WindowsDefault) { continue }
        $hits = @($entries | Where-Object { $_.Proto -eq $entry.Proto -and $_.Port -eq $entry.Port })
        if ($hits.Count -eq 0) { continue }
        $flagged++
        $allIf = [bool](@($hits | Where-Object { $_.Address -in '0.0.0.0', '::' }).Count)
        $scope = 'specific addresses (' + ((@($hits | ForEach-Object { Protect-CgValue -Value $_.Address -Kind IP }) | Sort-Object -Unique) -join ', ') + ')'
        if ($allIf) { $scope = 'all interfaces' }
        $status = 'INFO'
        if (@('Critical', 'High') -contains $entry.Sev) { $status = 'WARN' }
        Add-CgFinding -Id ('HOST.LISTEN.{0}.{1}' -f $entry.Proto, $entry.Port) -Category 'Exposure' -Check ('{0} listening' -f $entry.Name) `
            -Status $status -Severity $entry.Sev `
            -Detail ('{0} ({1} {2}) is listening on {3}, process {4}.' -f $entry.Name, $entry.Proto, $entry.Port, $scope, (@($hits | ForEach-Object { $_.Process }) | Sort-Object -Unique) -join ', ') `
            -Recommendation 'Stop or uninstall the service if unused. If needed, bind it to localhost or restrict it with a firewall rule to the addresses that need it.' `
            -Evidence @{ Listeners = $hits }
    }
    Add-CgFinding -Id 'HOST.LISTEN' -Category 'Exposure' -Check 'Network listeners' -Status INFO `
        -Detail ('{0} non-loopback listeners recorded ({1} on watched non-default ports).' -f $entries.Count, $flagged) -Evidence @{ Listeners = $keys }
}

function Invoke-CgLegacyProtocols {
    # SMB server and client
    $smbServer = $null; $smbClient = $null
    try { $smbServer = Get-SmbServerConfiguration -ErrorAction Stop } catch { $smbServer = $null }
    try { $smbClient = Get-SmbClientConfiguration -ErrorAction Stop } catch { $smbClient = $null }
    $smb1Driver = $null
    try { $smb1Driver = Get-CimInstance -ClassName Win32_SystemDriver -Filter "Name='mrxsmb10'" -ErrorAction Stop } catch { $smb1Driver = $null }
    if ($null -eq $smbServer) {
        Add-CgFinding -Id 'SMB.V1' -Category 'Legacy protocols' -Check 'SMBv1' -Status NOT_VERIFIED -Detail 'SMB server configuration not readable (run elevated).'
    }
    else {
        $smb1Client = ($null -ne $smb1Driver -and [string]$smb1Driver.State -eq 'Running')
        if ([bool]$smbServer.EnableSMB1Protocol -or $smb1Client) {
            Add-CgFinding -Id 'SMB.V1' -Category 'Legacy protocols' -Check 'SMBv1' -Status FAIL -Severity High `
                -Detail ('SMBv1 is enabled (server {0}, client driver running {1}). SMBv1 lacks the protections of SMB 2/3 and was the vector for WannaCry.' -f [bool]$smbServer.EnableSMB1Protocol, $smb1Client) `
                -Recommendation 'Remove it: Disable-WindowsOptionalFeature -Online -FeatureName SMB1Protocol (elevated, then restart).' `
                -Reference 'https://learn.microsoft.com/windows-server/storage/file-server/troubleshoot/detect-enable-and-disable-smbv1-v2-v3'
        }
        else {
            Add-CgFinding -Id 'SMB.V1' -Category 'Legacy protocols' -Check 'SMBv1' -Status PASS -Detail 'SMBv1 server and client are off.'
        }
        if (-not [bool]$smbServer.RequireSecuritySignature) {
            Add-CgFinding -Id 'SMB.SIGNING' -Category 'Legacy protocols' -Check 'SMB server signing' -Status WARN `
                -Detail 'The SMB server does not require signing, so sessions to this PC can be relayed or tampered with on the local network.' `
                -Recommendation 'Require signing: Set-SmbServerConfiguration -RequireSecuritySignature $true (elevated). Windows 11 24H2 Pro, Enterprise and Education require it by default; Home and Windows Server 2025 do not require inbound signing.' `
                -Reference 'https://learn.microsoft.com/windows-server/storage/file-server/smb-signing'
        }
        else { Add-CgFinding -Id 'SMB.SIGNING' -Category 'Legacy protocols' -Check 'SMB server signing' -Status PASS -Detail 'SMB server requires signing.' }
    }
    if ($null -ne $smbClient -and [bool](Get-CgProp -Object $smbClient -Name 'EnableInsecureGuestLogons' -Default $false)) {
        Add-CgFinding -Id 'SMB.GUEST' -Category 'Legacy protocols' -Check 'SMB insecure guest logons' -Status FAIL -Severity High `
            -Detail 'The SMB client accepts unauthenticated guest sessions, which lets a rogue file server on the network serve this PC content without credentials.' `
            -Recommendation 'Set-SmbClientConfiguration -EnableInsecureGuestLogons $false (elevated); give NAS devices real accounts.'
    }
    # LLMNR and NetBIOS name resolution answer spoofable broadcasts (MITRE ATT&CK T1557.001).
    $llmnr = Get-CgRegValue -Path 'HKLM:\SOFTWARE\Policies\Microsoft\Windows NT\DNSClient' -Name 'EnableMulticast'
    if ($null -ne $llmnr -and [int]$llmnr -eq 0) {
        Add-CgFinding -Id 'NAME.LLMNR' -Category 'Legacy protocols' -Check 'LLMNR' -Status PASS -Detail 'LLMNR is turned off by policy.'
    }
    else {
        Add-CgFinding -Id 'NAME.LLMNR' -Category 'Legacy protocols' -Check 'LLMNR' -Status WARN `
            -Detail 'LLMNR is on (the default). Any device on the network can answer these lookups and capture authentication attempts.' `
            -Recommendation 'Group Policy: Computer Configuration > Administrative Templates > Network > DNS Client > Turn off multicast name resolution = Enabled.' `
            -Reference 'https://attack.mitre.org/techniques/T1557/001/'
    }
    $path = $script:CG.Facts['Path']
    if ($null -ne $path) {
        $cfg = Get-CimInstance -ClassName Win32_NetworkAdapterConfiguration -Filter ('InterfaceIndex={0}' -f [int]$path.InterfaceIndex) -ErrorAction SilentlyContinue
        $nb = Get-CgProp -Object $cfg -Name 'TcpipNetbiosOptions'
        if ($null -eq $nb) {
            Add-CgFinding -Id 'NAME.NETBIOS' -Category 'Legacy protocols' -Check 'NetBIOS over TCP/IP' -Status NOT_VERIFIED -Detail 'Not reported for the active adapter.'
        }
        elseif ([int]$nb -eq 2) {
            Add-CgFinding -Id 'NAME.NETBIOS' -Category 'Legacy protocols' -Check 'NetBIOS over TCP/IP' -Status PASS -Detail 'Disabled on the active adapter.'
        }
        else {
            $how = @{ 0 = 'set by DHCP (usually on)'; 1 = 'enabled' }[[int]$nb]
            Add-CgFinding -Id 'NAME.NETBIOS' -Category 'Legacy protocols' -Check 'NetBIOS over TCP/IP' -Status WARN -Severity Low `
                -Detail ('NetBIOS over TCP/IP is {0} on the active adapter; NBT-NS answers are spoofable like LLMNR.' -f $how) `
                -Recommendation 'Adapter > IPv4 > Advanced > WINS > Disable NetBIOS over TCP/IP, unless an old device still needs it.' `
                -Reference 'https://attack.mitre.org/techniques/T1557/001/'
        }
    }
    # Proxy and WPAD: a PAC file fetched over plain HTTP can be swapped in transit.
    $inet = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings'
    $proxyOn = Get-CgRegValue -Path $inet -Name 'ProxyEnable'
    $proxyServer = [string](Get-CgRegValue -Path $inet -Name 'ProxyServer')
    $pac = [string](Get-CgRegValue -Path $inet -Name 'AutoConfigURL')
    $winhttp = (@(& netsh.exe winhttp show proxy 2>&1 | ForEach-Object { [string]$_ }) -join ' ').Trim()
    $proxyFacts = [ordered]@{ UserProxyEnabled = ($null -ne $proxyOn -and [int]$proxyOn -eq 1); UserProxy = $proxyServer; PacUrl = $pac; WinHttp = $winhttp }
    $script:CG.Facts['Proxy'] = $proxyFacts
    if ($pac -match '^(?i)http://') {
        Add-CgFinding -Id 'NET.PROXY.PAC' -Category 'Network path' -Check 'Proxy auto-config' -Status WARN `
            -Detail ('A proxy auto-config script is fetched over plain HTTP ({0}); whoever can alter that traffic can route your browsing.' -f $pac) `
            -Recommendation 'Serve the PAC file over HTTPS or remove it if no proxy is intended.' -Evidence $proxyFacts
    }
    elseif ($proxyFacts.UserProxyEnabled -or $pac) {
        Add-CgFinding -Id 'NET.PROXY' -Category 'Network path' -Check 'Proxy settings' -Status INFO `
            -Detail ('A proxy is configured (server "{0}", PAC "{1}"). Web traffic and speed tests pass through it.' -f $proxyServer, $pac) -Evidence $proxyFacts
    }
    # Remote Desktop
    $ts = 'HKLM:\SYSTEM\CurrentControlSet\Control\Terminal Server'
    $deny = Get-CgRegValue -Path $ts -Name 'fDenyTSConnections'
    if ($null -ne $deny -and [int]$deny -eq 0) {
        $nla = Get-CgRegValue -Path ($ts + '\WinStations\RDP-Tcp') -Name 'UserAuthentication'
        $port = Get-CgRegValue -Path ($ts + '\WinStations\RDP-Tcp') -Name 'PortNumber'
        if ($null -ne $nla -and [int]$nla -eq 1) {
            Add-CgFinding -Id 'HOST.RDP' -Category 'Exposure' -Check 'Remote Desktop' -Status WARN -Severity Low `
                -Detail ('Remote Desktop is on (port {0}) with Network Level Authentication.' -f $port) `
                -Recommendation 'Never forward it on the router; reach it through a VPN. Turn it off if unused.'
        }
        else {
            Add-CgFinding -Id 'HOST.RDP' -Category 'Exposure' -Check 'Remote Desktop' -Status FAIL -Severity High `
                -Detail ('Remote Desktop is on (port {0}) without Network Level Authentication, so the login screen is reachable before authentication.' -f $port) `
                -Recommendation 'Turn on "Require computers to use Network Level Authentication", or turn Remote Desktop off.'
        }
    }
    else { Add-CgFinding -Id 'HOST.RDP' -Category 'Exposure' -Check 'Remote Desktop' -Status PASS -Detail 'Remote Desktop is off.' }
    # Remote-access services
    $watch = [ordered]@{
        'RemoteRegistry' = @('WARN', 'Medium', 'Remote Registry lets other machines read this registry over the network.')
        'TlntSvr'        = @('FAIL', 'Critical', 'Telnet server sends credentials in cleartext.')
        'SNMP'           = @('WARN', 'Medium', 'The Windows SNMP service uses community strings sent in cleartext.')
        'WinRM'          = @('INFO', 'Low', 'Windows Remote Management is running.')
        'sshd'           = @('INFO', 'Low', 'OpenSSH server is running.')
    }
    foreach ($name in $watch.Keys) {
        $svc = Get-Service -Name $name -ErrorAction SilentlyContinue
        if ($null -ne $svc -and [string]$svc.Status -eq 'Running') {
            $w = $watch[$name]
            Add-CgFinding -Id ('HOST.SVC.' + $name.ToUpperInvariant()) -Category 'Exposure' -Check ('Service ' + $name) -Status $w[0] -Severity $w[1] `
                -Detail $w[2] -Recommendation 'Stop and disable it if you do not use it; otherwise restrict it with firewall rules.'
        }
    }
}

function Invoke-CgDefender {
    $products = @()
    try { $products = @(Get-CimInstance -Namespace 'root/SecurityCenter2' -ClassName AntiVirusProduct -ErrorAction Stop) } catch { $products = @() }
    $thirdParty = @($products | ForEach-Object { [string]$_.displayName } | Where-Object { $_ -and $_ -notmatch '(?i)(Windows|Microsoft) Defender' })
    $status = $null
    if (Test-CgCommand -Name 'Get-MpComputerStatus') { try { $status = Get-MpComputerStatus -ErrorAction Stop } catch { $status = $null } }
    if ($null -eq $status) {
        if ($thirdParty.Count -gt 0) {
            Add-CgFinding -Id 'AV.STATUS' -Category 'Endpoint protection' -Check 'Antivirus' -Status INFO `
                -Detail ('Defender status unavailable; registered antivirus: {0}.' -f ($thirdParty -join ', '))
        }
        else {
            Add-CgFinding -Id 'AV.STATUS' -Category 'Endpoint protection' -Check 'Antivirus' -Status NOT_VERIFIED -Detail 'Neither Defender status nor a registered antivirus product could be read.'
        }
        return
    }
    $facts = [ordered]@{
        RunningMode     = [string](Get-CgProp -Object $status -Name 'AMRunningMode' -Default '')
        Antivirus       = [bool](Get-CgProp -Object $status -Name 'AntivirusEnabled' -Default $false)
        RealTime        = [bool](Get-CgProp -Object $status -Name 'RealTimeProtectionEnabled' -Default $false)
        Behavior        = [bool](Get-CgProp -Object $status -Name 'BehaviorMonitorEnabled' -Default $false)
        NetworkInspect  = [bool](Get-CgProp -Object $status -Name 'NISEnabled' -Default $false)
        TamperProtected = Get-CgProp -Object $status -Name 'IsTamperProtected'
        SignatureAgeDays = [int](Get-CgProp -Object $status -Name 'AntivirusSignatureAge' -Default -1)
        ThirdParty      = $thirdParty
    }
    $pref = $null
    try { $pref = Get-MpPreference -ErrorAction Stop } catch { $pref = $null }
    if ($pref) {
        $facts['NetworkProtection'] = @{ 0 = 'Off'; 1 = 'Block'; 2 = 'Audit' }[[int](Get-CgProp -Object $pref -Name 'EnableNetworkProtection' -Default 0)]
        $facts['PUAProtection'] = @{ 0 = 'Off'; 1 = 'Block'; 2 = 'Audit' }[[int](Get-CgProp -Object $pref -Name 'PUAProtection' -Default 0)]
    }
    $script:CG.Facts['Defender'] = $facts
    if ($facts.RunningMode -match '(?i)passive' -and $thirdParty.Count -gt 0) {
        Add-CgFinding -Id 'AV.STATUS' -Category 'Endpoint protection' -Check 'Antivirus' -Status INFO `
            -Detail ('Defender is in passive mode; the active antivirus is {0}.' -f ($thirdParty -join ', ')) -Evidence $facts
    }
    elseif (-not $facts.Antivirus -or -not $facts.RealTime) {
        $st = 'FAIL'; if ($thirdParty.Count -gt 0) { $st = 'WARN' }
        Add-CgFinding -Id 'AV.STATUS' -Category 'Endpoint protection' -Check 'Antivirus' -Status $st -Severity High `
            -Detail ('Defender antivirus {0}, real-time protection {1}; other registered products: {2}.' -f $facts.Antivirus, $facts.RealTime, $(if ($thirdParty.Count) { $thirdParty -join ', ' } else { 'none' })) `
            -Recommendation 'Turn real-time protection back on (Windows Security > Virus & threat protection) and find out what disabled it.' -Evidence $facts
    }
    else {
        Add-CgFinding -Id 'AV.STATUS' -Category 'Endpoint protection' -Check 'Antivirus' -Status PASS `
            -Detail ('Defender {0}: real-time, behaviour monitoring {1}, network inspection {2}.' -f $facts.RunningMode, $facts.Behavior, $facts.NetworkInspect) -Evidence $facts
        if ($null -ne $facts.TamperProtected -and -not [bool]$facts.TamperProtected) {
            Add-CgFinding -Id 'AV.TAMPER' -Category 'Endpoint protection' -Check 'Tamper protection' -Status WARN `
                -Detail 'Tamper protection is off, so malware with admin rights can switch Defender off.' `
                -Recommendation 'Windows Security > Virus & threat protection settings > Tamper Protection: On.'
        }
    }
    if ($facts.SignatureAgeDays -gt 7) {
        Add-CgFinding -Id 'AV.SIGNATURES' -Category 'Endpoint protection' -Check 'Security intelligence age' -Status WARN `
            -Detail ('Antivirus definitions are {0} days old; updates are failing or blocked.' -f $facts.SignatureAgeDays) `
            -Recommendation 'Run Update-MpSignature and check for a hosts-file or firewall block on update domains.'
    }
    if ($pref -and $facts['NetworkProtection'] -ne 'Block' -and -not ($facts.RunningMode -match '(?i)passive')) {
        Add-CgFinding -Id 'AV.NETPROTECT' -Category 'Endpoint protection' -Check 'Network protection' -Status INFO -Severity Low `
            -Detail ('Defender network protection is {0}; when on, it blocks connections to known malicious domains for every app, not only the browser.' -f $facts['NetworkProtection']) `
            -Recommendation 'Set-MpPreference -EnableNetworkProtection Enabled (elevated) if your other tools do not conflict.' `
            -Reference 'https://learn.microsoft.com/defender-endpoint/network-protection'
    }
}

function Invoke-CgHostsFile {
    $path = Join-Path -Path $env:SystemRoot -ChildPath 'System32\drivers\etc\hosts'
    if (-not (Test-Path -LiteralPath $path)) {
        Add-CgFinding -Id 'HOST.HOSTSFILE' -Category 'Name resolution' -Check 'Hosts file' -Status NOT_VERIFIED -Detail 'Hosts file not found.'
        return
    }
    $entries = New-Object System.Collections.Generic.List[string]
    $redirects = New-Object System.Collections.Generic.List[string]
    $blocksSecurity = New-Object System.Collections.Generic.List[string]
    $sensitive = '(?i)(microsoft|windowsupdate|windows\.com|live\.com|office|msftconnecttest|google|gstatic|apple|icloud|paypal|bank|coinbase|binance|kraken|crypto\.com|github|cloudflare)'
    $security = '(?i)(windowsupdate|update\.microsoft|delivery\.mp\.microsoft|defender|wdcp|smartscreen|wd\.microsoft)'
    foreach ($line in @(Get-Content -LiteralPath $path)) {
        $clean = ($line -replace '#.*$', '').Trim()
        if (-not $clean) { continue }
        $parts = @($clean -split '\s+')
        if ($parts.Count -lt 2) { continue }
        $ip = $parts[0]
        foreach ($name in $parts[1..($parts.Count - 1)]) {
            $entries.Add(('{0} {1}' -f $ip, $name))
            $sinkhole = ($ip -in '0.0.0.0', '127.0.0.1', '::1', '::')
            if ($name -match $security -and $sinkhole) { $blocksSecurity.Add($name) }
            elseif ($name -match $sensitive -and -not $sinkhole) { $redirects.Add(('{0} -> {1}' -f $name, $ip)) }
        }
    }
    $script:CG.Facts['HostsEntries'] = @($entries | Sort-Object -Unique)
    if ($redirects.Count -gt 0) {
        Add-CgFinding -Id 'HOST.HOSTSFILE.REDIRECT' -Category 'Name resolution' -Check 'Hosts file redirects' -Status FAIL -Severity High `
            -Detail ('The hosts file sends {0} well-known domain(s) to fixed addresses: {1}. Malware uses this to hijack logins and updates.' -f $redirects.Count, ($redirects -join '; ')) `
            -Recommendation 'Confirm you added these yourself; if not, remove them and run a full Defender offline scan.' -Evidence @{ Redirects = $redirects.ToArray() }
    }
    if ($blocksSecurity.Count -gt 0) {
        Add-CgFinding -Id 'HOST.HOSTSFILE.BLOCK' -Category 'Name resolution' -Check 'Hosts file blocks security services' -Status WARN `
            -Detail ('The hosts file sinkholes update or security domains: {0}.' -f ($blocksSecurity -join ', ')) `
            -Recommendation 'Remove these lines; blocking them stops security updates and definition downloads.'
    }
    if ($redirects.Count -eq 0 -and $blocksSecurity.Count -eq 0) {
        Add-CgFinding -Id 'HOST.HOSTSFILE' -Category 'Name resolution' -Check 'Hosts file' -Status PASS -Detail ('{0} active entries; none redirect or block sensitive domains.' -f $entries.Count)
    }
}

function Invoke-CgNeighbors {
    $path = $script:CG.Facts['Path']
    if ($null -eq $path) { Add-CgFinding -Id 'NET.ARP' -Category 'Network path' -Check 'Neighbour table' -Status NOT_VERIFIED -Detail 'Active path unknown.'; return }
    $rows = @(Get-NetNeighbor -InterfaceIndex $path.InterfaceIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object {
            @('Unreachable', 'Incomplete') -notcontains [string]$_.State -and [string]$_.LinkLayerAddress -and
            [string]$_.LinkLayerAddress -notmatch '^(00-00-00-00-00-00|FF-FF-FF-FF-FF-FF|01-00-5E)' -and
            (Get-CgIPv4Class -Address ([string]$_.IPAddress)) -notin 'Multicast', 'Invalid' -and [string]$_.IPAddress -notmatch '\.255$' })
    $gwRow = $rows | Where-Object { [string]$_.IPAddress -eq $path.Gateway } | Select-Object -First 1
    $gwMac = ''
    if ($gwRow) { $gwMac = [string]$gwRow.LinkLayerAddress }
    if ($gwMac) {
        $script:CG.Facts['GatewayMac'] = Protect-CgValue -Value $gwMac -Kind MAC
        $script:CG.Facts['GatewayMacSha256'] = Get-CgSha256Hex -Text $gwMac.ToUpperInvariant()
    }
    $dups = @($rows | Group-Object -Property LinkLayerAddress | Where-Object { $_.Count -gt 1 })
    $gwDup = @($dups | Where-Object { $_.Name -eq $gwMac })
    if ($gwDup.Count -gt 0) {
        $ips = @($gwDup[0].Group | ForEach-Object { [string]$_.IPAddress })
        Add-CgFinding -Id 'NET.ARP.GATEWAY' -Category 'Network path' -Check 'Gateway MAC uniqueness' -Status WARN -Severity High `
            -Detail ('The gateway MAC also answers for {0}. That pattern matches ARP spoofing; it also occurs when one router owns several addresses.' -f (($ips | Where-Object { $_ -ne $path.Gateway }) -join ', ')) `
            -Recommendation 'Compare with the MAC printed on the router label or admin page; if it differs or the extra address is a PC, isolate that device.' `
            -Evidence @{ Addresses = $ips; Mac = (Protect-CgValue -Value $gwMac -Kind MAC) }
    }
    elseif ($dups.Count -gt 0) {
        Add-CgFinding -Id 'NET.ARP.DUP' -Category 'Network path' -Check 'Duplicate MAC addresses' -Status INFO `
            -Detail ('{0} MAC address(es) answer for more than one IP. Wi-Fi extenders that translate MAC addresses cause this; so does ARP spoofing.' -f $dups.Count)
    }
    else {
        Add-CgFinding -Id 'NET.ARP' -Category 'Network path' -Check 'Neighbour table' -Status PASS -Detail ('{0} neighbours; no MAC answers for more than one address.' -f $rows.Count)
    }
}

function Invoke-CgIPv6Tunnels {
    $active = New-Object System.Collections.Generic.List[string]
    $teredo = Get-NetTeredoConfiguration -ErrorAction SilentlyContinue
    if ($teredo -and [string]$teredo.Type -notin 'Disabled', '') { $active.Add('Teredo (' + [string]$teredo.Type + ')') }
    $six = Get-Net6to4Configuration -ErrorAction SilentlyContinue
    if ($six -and [string]$six.State -eq 'Enabled') { $active.Add('6to4') }
    $isatap = Get-NetIsatapConfiguration -ErrorAction SilentlyContinue
    if ($isatap -and [string]$isatap.State -eq 'Enabled') { $active.Add('ISATAP') }
    if ($active.Count -gt 0) {
        Add-CgFinding -Id 'NET.IPV6TUNNEL' -Category 'Network path' -Check 'IPv6 transition tunnels' -Status INFO -Severity Low `
            -Detail ('Enabled: {0}. These tunnel IPv6 inside IPv4 and can bypass filters that only inspect IPv4.' -f ($active -join ', ')) `
            -Recommendation 'If you do not need them: netsh interface teredo set state disabled (and the 6to4/ISATAP equivalents).'
    }
    else { Add-CgFinding -Id 'NET.IPV6TUNNEL' -Category 'Network path' -Check 'IPv6 transition tunnels' -Status PASS -Detail 'Teredo, 6to4 and ISATAP are not enabled.' }
}

# ============================================================================
# Probes: latency, loss, jitter, TCP handshake, path MTU, hops, egress, DNS,
# interface counters
# ============================================================================

function Measure-CgTcpConnect {
    param([Parameter(Mandatory)][string]$Address, [int]$Port = 443, [int]$Count = 5, [int]$TimeoutMs = 2000)
    $times = New-Object System.Collections.Generic.List[double]
    $failures = 0
    for ($i = 0; $i -lt $Count; $i++) {
        $client = New-Object System.Net.Sockets.TcpClient
        try {
            $sw = [System.Diagnostics.Stopwatch]::StartNew()
            $ar = $client.BeginConnect($Address, $Port, $null, $null)
            $done = $ar.AsyncWaitHandle.WaitOne($TimeoutMs)
            $sw.Stop()
            if ($done) { $client.EndConnect($ar); $times.Add([math]::Round($sw.Elapsed.TotalMilliseconds, 2)) } else { $failures++ }
        }
        catch { $failures++ }
        finally { $client.Close() }
        if ($i -lt $Count - 1) { Start-Sleep -Milliseconds 100 }
    }
    return [pscustomobject]@{ Address = $Address; Port = $Port; Attempts = $Count; Failures = $failures; Stats = Get-CgStats -Values $times.ToArray() }
}

# Largest IPv4 packet that crosses the path without fragmentation, found by
# binary search with the Don't Fragment bit set. MTU = ICMP payload + 28.
function Find-CgPathMtu {
    param([Parameter(Mandatory)][string]$Target, [int]$Low = 1200, [int]$High = 1472, [int]$TimeoutMs = 1000)
    $ping = New-Object System.Net.NetworkInformation.Ping
    $options = New-Object System.Net.NetworkInformation.PingOptions(64, $true)
    try {
        $fits = {
            param([int]$Size)
            for ($attempt = 0; $attempt -lt 2; $attempt++) {
                try {
                    $reply = $ping.Send($Target, $TimeoutMs, (New-Object byte[] $Size), $options)
                    if ($reply.Status -eq [System.Net.NetworkInformation.IPStatus]::Success) { return $true }
                    if ($reply.Status -eq [System.Net.NetworkInformation.IPStatus]::PacketTooBig) { return $false }
                }
                catch { }
            }
            return $false
        }
        if (-not (& $fits $Low)) { return $null }
        if (& $fits $High) { return $High + 28 }
        $lo = $Low; $hi = $High
        while ($hi - $lo -gt 1) {
            $mid = [int][math]::Floor(($lo + $hi) / 2)
            if (& $fits $mid) { $lo = $mid } else { $hi = $mid }
        }
        return $lo + 28
    }
    finally { $ping.Dispose() }
}

function Invoke-CgGatewayLatency {
    $path = $script:CG.Facts['Path']
    if ($null -eq $path -or -not $path.Router -or $path.Router -eq '0.0.0.0') {
        Add-CgFinding -Id 'PERF.GATEWAY' -Category 'Performance' -Check 'Gateway latency' -Status NOT_VERIFIED -Detail 'No gateway address on the active path.'
        return
    }
    $r = Invoke-CgPing -Target $path.Router -Count $PingCount -IntervalMs 100
    $script:CG.Measurements['Gateway'] = $r
    if ($r.Received -eq 0) {
        Add-CgFinding -Id 'PERF.GATEWAY' -Category 'Performance' -Check 'Gateway latency' -Status NOT_VERIFIED `
            -Detail ('{0} did not answer {1} echo requests. Many routers ignore ping; LAN latency is unverified rather than failed.' -f $path.Router, $r.Sent) -Evidence $r
        return
    }
    $wired = ($path.Kind -eq 'Ethernet')
    $lossLimit = 1.0; $p95Limit = 30
    if ($wired) { $lossLimit = 0.0; $p95Limit = 5 }
    $status = 'PASS'; $rec = ''
    if ($r.LossPct -gt $lossLimit -or $r.Stats.P95 -gt $p95Limit) {
        $status = 'WARN'
        if ($wired) { $rec = 'Loss or spikes on a wired LAN point to the router (CPU busy with inspection features), the cable, or the switch port. Compare with another port and cable.' }
        else { $rec = 'Loss or spikes on Wi-Fi point to interference, distance or a busy channel. Compare from close to the access point, or on 5/6 GHz.' }
    }
    Add-CgFinding -Id 'PERF.GATEWAY' -Category 'Performance' -Check 'Gateway latency' -Status $status `
        -Detail ('{0}: median {1} ms, p95 {2} ms, jitter {3} ms, loss {4}% ({5} link; audit limits p95 {6} ms, loss {7}%).' -f $path.Router, $r.Stats.Median, $r.Stats.P95, $r.Stats.Jitter, $r.LossPct, $path.Kind, $p95Limit, $lossLimit) `
        -Recommendation $rec -Evidence $r
}

function Invoke-CgInternetLatency {
    $target = Resolve-CgIPv4 -HostName $TestHost
    if (-not $target) {
        Add-CgFinding -Id 'PERF.INTERNET' -Category 'Performance' -Check 'Internet latency' -Status FAIL -Detail ('Could not resolve {0}.' -f $TestHost)
        return
    }
    $r = Invoke-CgPing -Target $target -Count $PingCount -IntervalMs 200
    $tcp = Measure-CgTcpConnect -Address $target -Port 443 -Count 5
    $script:CG.Measurements['Internet'] = $r
    $script:CG.Measurements['TcpConnect'] = $tcp
    if ($r.Received -eq 0) {
        if ($tcp.Failures -lt $tcp.Attempts) {
            Add-CgFinding -Id 'PERF.INTERNET' -Category 'Performance' -Check 'Internet latency' -Status INFO -Severity Low `
                -Detail ('ICMP to {0} is blocked, but TCP 443 connects in a median {1} ms, so the path works.' -f $target, $tcp.Stats.Median) `
                -Recommendation 'Something on the path filters ping. Latency below comes from TCP handshakes instead.' -Evidence @{ Ping = $r; Tcp = $tcp }
        }
        else {
            Add-CgFinding -Id 'PERF.INTERNET' -Category 'Performance' -Check 'Internet reachability' -Status FAIL `
                -Detail ('Neither ICMP nor TCP 443 reached {0}.' -f $target) `
                -Recommendation 'Check the router WAN status, a proxy, or outbound firewall rules.' -Evidence @{ Ping = $r; Tcp = $tcp }
        }
        return
    }
    $status = 'PASS'; $severity = 'Info'; $rec = ''
    if ($r.LossPct -gt 2) { $status = 'FAIL'; $severity = 'Medium'; $rec = 'Sustained loss above 2% hurts every TCP transfer. Compare with the gateway result: loss only beyond the gateway is an ISP or modem issue to report to your provider with this evidence.' }
    elseif ($r.LossPct -gt 0) { $status = 'WARN'; $rec = 'Occasional loss. Re-run at another time of day; persistent loss beyond the gateway is an ISP matter.' }
    elseif ($r.Stats.Jitter -gt 30) { $status = 'WARN'; $rec = 'High jitter: calls and games stutter. Check for bufferbloat with -ActiveThroughput.' }
    $gw = $script:CG.Measurements['Gateway']
    $beyond = ''
    if ($gw -and $gw.Stats) { $beyond = (' Beyond the gateway: about {0} ms.' -f [math]::Round($r.Stats.Median - $gw.Stats.Median, 1)) }
    Add-CgFinding -Id 'PERF.INTERNET' -Category 'Performance' -Check 'Internet latency and loss' -Status $status -Severity $severity `
        -Detail ('{0}: median {1} ms, p95 {2} ms, jitter {3} ms, loss {4}%; TCP 443 handshake median {5} ms.{6}' -f $target, $r.Stats.Median, $r.Stats.P95, $r.Stats.Jitter, $r.LossPct, $(if ($tcp.Stats) { $tcp.Stats.Median } else { 'n/a' }), $beyond) `
        -Recommendation $rec -Evidence @{ Ping = $r; Tcp = $tcp }
}

function Invoke-CgPathMtu {
    $target = Resolve-CgIPv4 -HostName $TestHost
    if (-not $target) { Add-CgFinding -Id 'PERF.PMTU' -Category 'Performance' -Check 'Path MTU' -Status NOT_VERIFIED -Detail 'Test host did not resolve.'; return }
    $mtu = Find-CgPathMtu -Target $target
    $script:CG.Measurements['PathMtu'] = $mtu
    if ($null -eq $mtu) {
        Add-CgFinding -Id 'PERF.PMTU' -Category 'Performance' -Check 'Path MTU' -Status NOT_VERIFIED -Detail ('{0} did not answer Don''t-Fragment echo requests; path MTU unmeasured.' -f $target)
    }
    elseif ($mtu -ge 1500) {
        Add-CgFinding -Id 'PERF.PMTU' -Category 'Performance' -Check 'Path MTU' -Status PASS -Detail ('Full 1500-byte packets reach {0} unfragmented.' -f $target)
    }
    elseif ($mtu -eq 1492) {
        Add-CgFinding -Id 'PERF.PMTU' -Category 'Performance' -Check 'Path MTU' -Status INFO `
            -Detail 'Path MTU is 1492, the size left by PPPoE encapsulation (8 bytes). Normal for PPPoE services when the router clamps TCP MSS, which most do.'
    }
    else {
        Add-CgFinding -Id 'PERF.PMTU' -Category 'Performance' -Check 'Path MTU' -Status WARN `
            -Detail ('Path MTU is {0}. A VPN or tunnel reduces it; if none is in use, a misconfigured WAN MTU can stall large transfers.' -f $mtu) `
            -Recommendation 'Check the router WAN MTU and MSS clamping; with a VPN this value is expected.'
    }
}

function Test-CgHopReply {
    param([string]$Status, [string]$Address)
    return (@('Success', 'TtlExpired', 'TimeExceeded') -contains $Status -and $Address -and $Address -ne '0.0.0.0')
}

function Invoke-CgHops {
    $target = Resolve-CgIPv4 -HostName $TestHost
    if (-not $target) { return }
    $ping = New-Object System.Net.NetworkInformation.Ping
    $buffer = New-Object byte[] 32
    $hops = New-Object System.Collections.Generic.List[object]
    try {
        for ($ttl = 1; $ttl -le 6; $ttl++) {
            $options = New-Object System.Net.NetworkInformation.PingOptions($ttl, $true)
            $address = ''; $rtt = $null; $status = 'TimedOut'
            for ($attempt = 0; $attempt -lt 2 -and -not $address; $attempt++) {
                try {
                    $sw = [System.Diagnostics.Stopwatch]::StartNew()
                    $reply = $ping.Send($target, 1000, $buffer, $options)
                    $sw.Stop()
                    $status = [string]$reply.Status
                    if (Test-CgHopReply -Status $status -Address ([string]$reply.Address)) { $address = [string]$reply.Address; $rtt = [math]::Round($sw.Elapsed.TotalMilliseconds, 1) }
                }
                catch { $status = 'Exception' }
            }
            $class = ''
            if ($address) { $class = Get-CgIPv4Class -Address $address }
            $hops.Add([ordered]@{ Ttl = $ttl; Address = Protect-CgValue -Value $address -Kind IP; Class = $class; RttMs = $rtt; Status = $status })
            if ($status -eq 'Success') { break }
        }
    }
    finally { $ping.Dispose() }
    $script:CG.Facts['Hops'] = $hops.ToArray()
    if (@($hops | Where-Object { $_.Address }).Count -eq 0) {
        Add-CgFinding -Id 'NET.HOPS' -Category 'Network path' -Check 'First hops' -Status NOT_VERIFIED `
            -Detail 'No hop returned ICMP time-exceeded (filtered on this path), so double NAT could not be checked.'
        return
    }
    $beforePublic = New-Object System.Collections.Generic.List[object]
    foreach ($h in $hops) { if ($h.Class -eq 'Public') { break }; if ($h.Class) { $beforePublic.Add($h) } }
    $privateHops = @($beforePublic | Where-Object { $_.Class -eq 'Private' })
    $cgnatHops = @($beforePublic | Where-Object { $_.Class -eq 'CGNAT' })
    if ($privateHops.Count -ge 2) {
        Add-CgFinding -Id 'NET.DOUBLENAT' -Category 'Network path' -Check 'Double NAT' -Status WARN -Severity Low `
            -Detail ('The first {0} hops are private addresses ({1}): two routers are probably translating addresses (double NAT).' -f $privateHops.Count, (($privateHops | ForEach-Object { $_.Address }) -join ' > ')) `
            -Recommendation 'Put the ISP modem/router in bridge mode, or your own router in access-point mode, so only one device does NAT. Double NAT breaks UPnP and inbound connections and adds a second state table.' `
            -Evidence @{ Hops = $hops.ToArray() }
    }
    elseif ($cgnatHops.Count -gt 0) {
        Add-CgFinding -Id 'NET.CGNAT' -Category 'Network path' -Check 'Carrier-grade NAT range' -Status INFO `
            -Detail ('A hop before the public internet uses the RFC 6598 shared range ({0}); your ISP may place you behind carrier-grade NAT.' -f (($cgnatHops | ForEach-Object { $_.Address }) -join ', ')) `
            -Evidence @{ Hops = $hops.ToArray() }
    }
    else {
        Add-CgFinding -Id 'NET.HOPS' -Category 'Network path' -Check 'First hops' -Status PASS `
            -Detail ('Single NAT: {0}.' -f (($hops | ForEach-Object { if ($_.Address) { '{0} ({1}, {2} ms)' -f $_.Address, $_.Class, $_.RttMs } else { '*' } }) -join ' > ')) `
            -Evidence @{ Hops = $hops.ToArray() }
    }
}

function Invoke-CgPublicIdentity {
    $resp = $null
    $why = ''
    foreach ($uri in 'https://1.1.1.1/cdn-cgi/trace', 'https://www.cloudflare.com/cdn-cgi/trace/') {
        try {
            $resp = Invoke-CgHttp -Uri $uri -TimeoutMs 6000 -FollowRedirects
            if ($resp.StatusCode -eq 200 -and $resp.Body -match '(?m)^ip=') { break }
            $why = ('{0} returned HTTP {1}' -f $uri, $resp.StatusCode)
        }
        catch { $why = ('{0}: {1}' -f $uri, $_.Exception.Message) }
        $resp = $null
    }
    if ($null -eq $resp) {
        Add-CgFinding -Id 'NET.EGRESS' -Category 'Network path' -Check 'Public egress' -Status NOT_VERIFIED -Detail ('Cloudflare trace endpoints unreachable ({0}).' -f $why)
        return
    }
    $kv = [ordered]@{}
    foreach ($line in ($resp.Body -split "`n")) { if ($line -match '^([a-z_]+)=(.*)$') { $kv[$Matches[1]] = $Matches[2].Trim() } }
    $ip = [string](Get-CgProp -Object $kv -Name 'ip' -Default '')
    $script:CG.Facts['PublicIP'] = Protect-CgValue -Value $ip -Kind IP
    $script:CG.Facts['PublicIPClass'] = Get-CgIPv4Class -Address $ip
    $egress = [ordered]@{
        PublicIP = Protect-CgValue -Value $ip -Kind IP; EdgeColo = [string](Get-CgProp -Object $kv -Name 'colo' -Default '')
        Country = [string](Get-CgProp -Object $kv -Name 'loc' -Default ''); Tls = [string](Get-CgProp -Object $kv -Name 'tls' -Default '')
        Warp = [string](Get-CgProp -Object $kv -Name 'warp' -Default ''); Gateway = [string](Get-CgProp -Object $kv -Name 'gateway' -Default '')
    }
    $script:CG.Facts['Egress'] = $egress
    $script:CgPublicIPRaw = $ip
    Add-CgFinding -Id 'NET.EGRESS' -Category 'Network path' -Check 'Public egress' -Status INFO `
        -Detail ('Public address {0}; served by Cloudflare edge {1} ({2}); TLS {3}; WARP {4}.' -f $egress.PublicIP, $egress.EdgeColo, $egress.Country, $egress.Tls, $egress.Warp) -Evidence $egress
}

function Get-CgResolverLabel {
    param([string]$Address)
    $known = @{
        '1.1.1.1' = 'Cloudflare'; '1.0.0.1' = 'Cloudflare'; '8.8.8.8' = 'Google'; '8.8.4.4' = 'Google'
        '9.9.9.9' = 'Quad9'; '149.112.112.112' = 'Quad9'; '208.67.222.222' = 'OpenDNS'; '208.67.220.220' = 'OpenDNS'
        '2606:4700:4700::1111' = 'Cloudflare'; '2606:4700:4700::1001' = 'Cloudflare'; '2001:4860:4860::8888' = 'Google'
        '2001:4860:4860::8844' = 'Google'; '2620:fe::fe' = 'Quad9'; '2620:fe::9' = 'Quad9'
    }
    if ($known.ContainsKey($Address)) { return $known[$Address] }
    switch (Get-CgIPv4Class -Address $Address) {
        'Private' { return 'local (router or LAN resolver)' }
        'Public' { return 'ISP or other provider' }
        default { if ($Address -match '^fe80|^fd|^fc') { return 'local (IPv6)' } return 'other' }
    }
}

function Invoke-CgDnsConfig {
    $path = $script:CG.Facts['Path']
    $servers = @()
    if ($path) { $servers = @($path.DnsServers) }
    if ($servers.Count -eq 0) {
        Add-CgFinding -Id 'DNS.CONFIG' -Category 'DNS' -Check 'DNS servers' -Status FAIL -Detail 'The active adapter has no DNS servers.' `
            -Recommendation 'Set DNS servers on the adapter or fix DHCP on the router.'
        return
    }
    $labels = @($servers | ForEach-Object { '{0} ({1})' -f $_, (Get-CgResolverLabel -Address $_) })
    $doh = @()
    if (Test-CgCommand -Name 'Get-DnsClientDohServerAddress') {
        $doh = @(Get-DnsClientDohServerAddress -ErrorAction SilentlyContinue | ForEach-Object {
                [ordered]@{ Server = [string]$_.ServerAddress; Template = [string]$_.DohTemplate; AutoUpgrade = [bool]$_.AutoUpgrade; FallbackToUdp = [bool]$_.AllowFallbackToUdp } })
    }
    $script:CG.Facts['DnsServers'] = $servers
    $dohMatch = @($doh | Where-Object { $servers -contains $_.Server -and $_.AutoUpgrade })
    $encrypted = 'not configured for these servers'
    if ($dohMatch.Count -gt 0) { $encrypted = 'auto-upgrade to DNS over HTTPS configured for ' + (($dohMatch | ForEach-Object { $_.Server }) -join ', ') }
    Add-CgFinding -Id 'DNS.CONFIG' -Category 'DNS' -Check 'DNS servers' -Status INFO `
        -Detail ('Resolvers: {0}. Encrypted DNS: {1}.' -f ($labels -join ', '), $encrypted) `
        -Recommendation $(if ($dohMatch.Count -eq 0) { 'Plain DNS is readable and alterable on the path. Windows 11 can encrypt it: Settings > Network > adapter > DNS server assignment > Edit > DNS over HTTPS (with a resolver that supports it).' } else { '' }) `
        -Evidence @{ Servers = $servers; DohKnownServers = $doh }
}

function Measure-CgDnsServer {
    param([Parameter(Mandatory)][string]$Server, [string[]]$Names = @('www.microsoft.com', 'www.wikipedia.org', 'www.cloudflare.com'))
    $times = New-Object System.Collections.Generic.List[double]
    $failures = 0
    foreach ($name in $Names) {
        $sw = [System.Diagnostics.Stopwatch]::StartNew()
        try {
            $null = Resolve-DnsName -Name $name -Server $Server -Type A -DnsOnly -NoHostsFile -QuickTimeout -ErrorAction Stop
            $sw.Stop(); $times.Add([math]::Round($sw.Elapsed.TotalMilliseconds, 1))
        }
        catch { $sw.Stop(); $failures++ }
    }
    return [pscustomobject]@{ Server = $Server; Label = Get-CgResolverLabel -Address $Server; Failures = $failures; Stats = Get-CgStats -Values $times.ToArray() }
}

function Invoke-CgDnsTiming {
    if (-not (Test-CgCommand -Name 'Resolve-DnsName')) { Add-CgFinding -Id 'DNS.TIMING' -Category 'DNS' -Check 'DNS response time' -Status NOT_VERIFIED -Detail 'Resolve-DnsName is unavailable.'; return }
    $configured = @(@($script:CG.Facts['DnsServers']) | Where-Object { (Get-CgIPv4Class -Address $_) -ne 'Invalid' } | Select-Object -First 3)
    $results = New-Object System.Collections.Generic.List[object]
    foreach ($s in $configured) { $results.Add((Measure-CgDnsServer -Server $s)) }
    $benchmark = New-Object System.Collections.Generic.List[object]
    if ($script:CG.Mode -eq 'Deep') { foreach ($s in '1.1.1.1', '8.8.8.8', '9.9.9.9') { if ($configured -notcontains $s) { $benchmark.Add((Measure-CgDnsServer -Server $s)) } } }
    $script:CG.Measurements['Dns'] = @{ Configured = $results.ToArray(); Benchmark = $benchmark.ToArray() }
    foreach ($r in $results) {
        if ($null -eq $r.Stats) {
            Add-CgFinding -Id 'DNS.TIMING' -Category 'DNS' -Check ('DNS server ' + $r.Server) -Status FAIL `
                -Detail ('{0} ({1}) answered none of {2} test queries.' -f $r.Server, $r.Label, $r.Failures) `
                -Recommendation 'Remove the dead resolver or fix the router DNS forwarder; Windows waits on it before falling back.' -Evidence $r
            continue
        }
        $status = 'PASS'; $rec = ''
        if ($r.Failures -gt 0 -or $r.Stats.Median -gt 100) { $status = 'WARN'; $rec = 'Slow or failing DNS delays every new connection. Compare with the benchmark (-Mode Deep) and consider a faster resolver.' }
        Add-CgFinding -Id 'DNS.TIMING' -Category 'DNS' -Check ('DNS server ' + $r.Server) -Status $status `
            -Detail ('{0} ({1}): median {2} ms over {3} queries, {4} failed.' -f $r.Server, $r.Label, $r.Stats.Median, $r.Stats.Count, $r.Failures) -Recommendation $rec -Evidence $r
    }
    if ($benchmark.Count -gt 0) {
        $best = @($benchmark | Where-Object { $_.Stats } | Sort-Object { $_.Stats.Median }) | Select-Object -First 1
        $current = @($results | Where-Object { $_.Stats } | Sort-Object { $_.Stats.Median }) | Select-Object -First 1
        if ($best -and $current -and $best.Stats.Median -lt 0.7 * $current.Stats.Median) {
            Add-CgFinding -Id 'DNS.BENCHMARK' -Category 'DNS' -Check 'Resolver benchmark' -Status INFO `
                -Detail ('{0} ({1}) answered in a median {2} ms versus {3} ms for your fastest configured resolver.' -f $best.Server, $best.Label, $best.Stats.Median, $current.Stats.Median) `
                -Evidence @{ Benchmark = $benchmark.ToArray() }
        }
    }
}

function Invoke-CgDnsSecurity {
    if (-not (Test-CgCommand -Name 'Resolve-DnsName')) { return }
    # DNSSEC: a validating resolver returns SERVFAIL for a deliberately mis-signed
    # zone. The control name must resolve, or the test is inconclusive.
    $controlOk = $true
    try { $null = Resolve-DnsName -Name 'cloudflare.com' -Type A -DnsOnly -NoHostsFile -QuickTimeout -ErrorAction Stop } catch { $controlOk = $false }
    $outcome = 'inconclusive'
    if ($controlOk) {
        try { $null = Resolve-DnsName -Name 'dnssec-failed.org' -Type A -DnsOnly -NoHostsFile -QuickTimeout -ErrorAction Stop; $outcome = 'resolved' }
        catch { if ([string]$_.FullyQualifiedErrorId -match 'SERVER_FAILURE') { $outcome = 'servfail' } }
    }
    switch ($outcome) {
        'servfail' { Add-CgFinding -Id 'DNS.DNSSEC' -Category 'DNS' -Check 'DNSSEC validation' -Status PASS -Detail 'Your resolver rejected a deliberately mis-signed domain, so it validates DNSSEC.' }
        'resolved' {
            Add-CgFinding -Id 'DNS.DNSSEC' -Category 'DNS' -Check 'DNSSEC validation' -Status WARN -Severity Low `
                -Detail 'Your resolver returned an answer for a deliberately mis-signed domain, so it does not validate DNSSEC and forged answers for signed domains would be accepted.' `
                -Recommendation 'Use a validating resolver (Cloudflare 1.1.1.1, Google 8.8.8.8 and Quad9 9.9.9.9 validate) in the router or on the adapter.'
        }
        default { Add-CgFinding -Id 'DNS.DNSSEC' -Category 'DNS' -Check 'DNSSEC validation' -Status NOT_VERIFIED -Detail 'Test inconclusive (control or test domain did not respond as expected).' }
    }
    # Interception: whoami.akamai.net returns the address of the resolver that
    # asked Akamai. Two different providers should leave through different
    # resolvers; the same answer from both suggests something on the path is
    # redirecting port 53.
    $egress = [ordered]@{}
    foreach ($server in '1.1.1.1', '8.8.8.8') {
        try {
            $answer = @(Resolve-DnsName -Name 'whoami.akamai.net' -Type A -Server $server -DnsOnly -NoHostsFile -QuickTimeout -ErrorAction Stop |
                    Where-Object { $_.PSObject.Properties['IPAddress'] } | ForEach-Object { [string]$_.IPAddress }) | Select-Object -First 1
            if ($answer) { $egress[$server] = $answer }
        }
        catch { }
    }
    if ($egress.Count -lt 2) {
        Add-CgFinding -Id 'DNS.INTERCEPT' -Category 'DNS' -Check 'DNS interception' -Status NOT_VERIFIED -Detail 'Direct queries to 1.1.1.1 and 8.8.8.8 did not both answer (port 53 to public resolvers may be blocked).'
    }
    elseif ($egress['1.1.1.1'] -eq $egress['8.8.8.8']) {
        Add-CgFinding -Id 'DNS.INTERCEPT' -Category 'DNS' -Check 'DNS interception' -Status WARN `
            -Detail ('Queries sent to Cloudflare and to Google both left through the same resolver ({0}). A router or ISP may be intercepting DNS.' -f (Protect-CgValue -Value $egress['1.1.1.1'] -Kind IP)) `
            -Recommendation 'Check the router for DNS redirection or a "DNS proxy" feature; encrypted DNS (DoH) avoids port-53 interception.' -Evidence $egress
    }
    else {
        Add-CgFinding -Id 'DNS.INTERCEPT' -Category 'DNS' -Check 'DNS interception' -Status PASS -Detail 'Queries to different providers left through different resolvers; no port-53 interception seen.'
    }
}

function Invoke-CgCounters {
    $path = $script:CG.Facts['Path']
    if ($null -eq $path) { return }
    $before = Get-NetAdapterStatistics -Name $path.Alias -ErrorAction SilentlyContinue
    if ($null -eq $before) { Add-CgFinding -Id 'PERF.COUNTERS' -Category 'Performance' -Check 'Interface counters' -Status NOT_VERIFIED -Detail 'Adapter statistics unavailable.'; return }
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    Start-Sleep -Seconds $CounterSeconds
    $after = Get-NetAdapterStatistics -Name $path.Alias
    $sw.Stop()
    $secs = $sw.Elapsed.TotalSeconds
    $delta = {
        param($Name)
        [double](Get-CgProp -Object $after -Name $Name -Default 0) - [double](Get-CgProp -Object $before -Name $Name -Default 0)
    }
    $rxMbps = [math]::Round((& $delta 'ReceivedBytes') * 8 / $secs / 1e6, 2)
    $txMbps = [math]::Round((& $delta 'SentBytes') * 8 / $secs / 1e6, 2)
    $windowErrors = (& $delta 'ReceivedPacketErrors') + (& $delta 'OutboundPacketErrors')
    $windowDiscards = (& $delta 'ReceivedDiscardedPackets') + (& $delta 'OutboundDiscardedPackets')
    $totalPackets = 0.0
    foreach ($n in 'ReceivedUnicastPackets', 'ReceivedMulticastPackets', 'ReceivedBroadcastPackets', 'SentUnicastPackets', 'SentMulticastPackets', 'SentBroadcastPackets') {
        $totalPackets += [double](Get-CgProp -Object $after -Name $n -Default 0)
    }
    $lifetimeErrors = [double](Get-CgProp -Object $after -Name 'ReceivedPacketErrors' -Default 0) + [double](Get-CgProp -Object $after -Name 'OutboundPacketErrors' -Default 0)
    $errorRate = 0.0
    if ($totalPackets -gt 0) { $errorRate = [math]::Round(100.0 * $lifetimeErrors / $totalPackets, 4) }
    $m = [ordered]@{ WindowSeconds = [math]::Round($secs, 1); RxMbps = $rxMbps; TxMbps = $txMbps; WindowErrors = $windowErrors; WindowDiscards = $windowDiscards; LifetimeErrorPct = $errorRate }
    $script:CG.Measurements['Counters'] = $m
    $status = 'PASS'; $rec = ''
    if ($windowErrors -gt 0 -or $errorRate -gt 0.1) {
        $status = 'WARN'
        $rec = 'Packet errors are physical-layer problems: cable, connector, port, driver or Wi-Fi interference. Replace the cable first, then update the adapter driver.'
    }
    Add-CgFinding -Id 'PERF.COUNTERS' -Category 'Performance' -Check 'Interface counters' -Status $status `
        -Detail ('Observed traffic over {0} s: {1} Mbps in, {2} Mbps out (existing traffic, not capacity). Errors in window {3}, discards {4}; lifetime error rate {5}%.' -f $m.WindowSeconds, $rxMbps, $txMbps, $windowErrors, $windowDiscards, $errorRate) `
        -Recommendation $rec -Evidence $m
}

# ============================================================================
# Active throughput and loaded latency (opt-in). Compiled once with Add-Type.
# The C# is limited to C# 5 so Windows PowerShell 5.1's built-in compiler
# accepts it. Rates are decimal megabits per second (1 Mbps = 1,000,000 bit/s).
# ============================================================================

$script:CgThroughputSource = @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Net.NetworkInformation;
using System.Threading;
using System.Threading.Tasks;

namespace ClearGlassNetAudit
{
    public sealed class ThroughputResult
    {
        public string Direction;
        public double Mbps;
        public double PeakMbps;
        public long Bytes;
        public double Seconds;
        public int Streams;
        public int Requests;
        public int Errors;
        public string LastError;
        public bool CapReached;
        public double[] IntervalMbps;
        public double[] LoadedRttMs;
        public int LoadedSent;
        public int LoadedLost;
    }

    public static class Throughput
    {
        public static ThroughputResult Run(string direction, string url, int streams, int seconds,
                                           long maxBytes, int uploadChunkBytes, string pingTarget)
        {
            bool upload = string.Equals(direction, "upload", StringComparison.OrdinalIgnoreCase);
            ThroughputResult result = new ThroughputResult();
            result.Direction = upload ? "upload" : "download";
            result.Streams = streams;

            long total = 0;
            int requests = 0;
            int errors = 0;
            string lastError = null;
            object gate = new object();
            long deadlineMs = seconds * 1000L;

            HttpClientHandler handler = new HttpClientHandler();
            handler.AutomaticDecompression = DecompressionMethods.None;
            HttpClient client = new HttpClient(handler);
            client.Timeout = TimeSpan.FromSeconds(seconds + 30);
            client.DefaultRequestHeaders.UserAgent.ParseAdd("ClearGlass-NetAudit/2.0");
            CancellationTokenSource cts = new CancellationTokenSource();
            Stopwatch sw = Stopwatch.StartNew();

            byte[] payload = null;
            if (upload)
            {
                payload = new byte[Math.Max(65536, uploadChunkBytes)];
                new Random(7).NextBytes(payload);
            }

            List<Task> workers = new List<Task>();
            for (int i = 0; i < streams; i++)
            {
                workers.Add(Task.Run(delegate
                {
                    byte[] buffer = new byte[256 * 1024];
                    while (!cts.IsCancellationRequested && sw.ElapsedMilliseconds < deadlineMs
                           && Interlocked.Read(ref total) < maxBytes && Volatile.Read(ref errors) < 25)
                    {
                        try
                        {
                            Interlocked.Increment(ref requests);
                            if (upload)
                            {
                                using (ByteArrayContent content = new ByteArrayContent(payload))
                                {
                                    content.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");
                                    using (HttpResponseMessage resp = client.PostAsync(url, content, cts.Token).Result)
                                    {
                                        resp.EnsureSuccessStatusCode();
                                        Interlocked.Add(ref total, payload.Length);
                                    }
                                }
                            }
                            else
                            {
                                using (HttpResponseMessage resp = client.GetAsync(url, HttpCompletionOption.ResponseHeadersRead, cts.Token).Result)
                                {
                                    resp.EnsureSuccessStatusCode();
                                    using (Stream body = resp.Content.ReadAsStreamAsync().Result)
                                    {
                                        int n;
                                        while ((n = body.Read(buffer, 0, buffer.Length)) > 0)
                                        {
                                            long sofar = Interlocked.Add(ref total, n);
                                            if (sofar >= maxBytes || cts.IsCancellationRequested || sw.ElapsedMilliseconds >= deadlineMs) { break; }
                                        }
                                    }
                                }
                            }
                        }
                        catch (Exception ex)
                        {
                            if (cts.IsCancellationRequested || sw.ElapsedMilliseconds >= deadlineMs) { break; }
                            Interlocked.Increment(ref errors);
                            lock (gate) { lastError = Describe(ex); }
                            Thread.Sleep(250);
                        }
                    }
                }));
            }

            List<double> rtts = new List<double>();
            int pingSent = 0;
            int pingLost = 0;
            Task pinger = null;
            if (!string.IsNullOrEmpty(pingTarget))
            {
                pinger = Task.Run(delegate
                {
                    using (Ping ping = new Ping())
                    {
                        while (!cts.IsCancellationRequested && sw.ElapsedMilliseconds < deadlineMs)
                        {
                            if (sw.ElapsedMilliseconds >= 1000)
                            {
                                pingSent++;
                                try
                                {
                                    PingReply reply = ping.Send(pingTarget, 1000);
                                    if (reply.Status == IPStatus.Success) { lock (rtts) { rtts.Add(reply.RoundtripTime); } }
                                    else { pingLost++; }
                                }
                                catch { pingLost++; }
                            }
                            Thread.Sleep(200);
                        }
                    }
                });
            }

            List<double> times = new List<double>();
            List<double> bytes = new List<double>();
            times.Add(0.0);
            bytes.Add(0.0);
            while (sw.ElapsedMilliseconds < deadlineMs && Interlocked.Read(ref total) < maxBytes)
            {
                Thread.Sleep(250);
                times.Add(sw.Elapsed.TotalSeconds);
                bytes.Add(Interlocked.Read(ref total));
                bool allDone = true;
                foreach (Task t in workers) { if (!t.IsCompleted) { allDone = false; break; } }
                if (allDone) { break; }
            }
            result.CapReached = Interlocked.Read(ref total) >= maxBytes;
            cts.Cancel();
            try { client.CancelPendingRequests(); } catch { }
            try { Task.WaitAll(workers.ToArray(), 10000); } catch { }
            if (pinger != null) { try { pinger.Wait(3000); } catch { } }
            client.Dispose();
            sw.Stop();

            int last = times.Count - 1;
            double elapsed = times[last];
            double warmup = Math.Min(2.0, elapsed * 0.25);
            int w = 0;
            while (w < last && times[w] < warmup) { w++; }
            double steady = elapsed - times[w];
            result.Mbps = steady > 0.2 ? Math.Round((bytes[last] - bytes[w]) * 8.0 / steady / 1e6, 1) : 0.0;
            double peak = 0.0;
            List<double> intervals = new List<double>();
            for (int k = 1; k <= last; k++)
            {
                double dt = times[k] - times[k - 1];
                if (dt > 0) { intervals.Add(Math.Round((bytes[k] - bytes[k - 1]) * 8.0 / dt / 1e6, 1)); }
                for (int j = k - 1; j >= 0; j--)
                {
                    double span = times[k] - times[j];
                    if (span >= 1.0)
                    {
                        double rate = (bytes[k] - bytes[j]) * 8.0 / span / 1e6;
                        if (rate > peak) { peak = rate; }
                        break;
                    }
                }
            }
            result.PeakMbps = Math.Round(peak, 1);
            result.Bytes = Interlocked.Read(ref total);
            result.Seconds = Math.Round(elapsed, 2);
            result.Requests = requests;
            result.Errors = errors;
            result.LastError = lastError;
            result.IntervalMbps = intervals.ToArray();
            lock (rtts) { result.LoadedRttMs = rtts.ToArray(); }
            result.LoadedSent = pingSent;
            result.LoadedLost = pingLost;
            return result;
        }

        private static string Describe(Exception ex)
        {
            AggregateException agg = ex as AggregateException;
            if (agg != null && agg.InnerExceptions.Count > 0) { ex = agg.Flatten().InnerExceptions[0]; }
            string message = ex.GetType().Name + ": " + ex.Message;
            if (ex.InnerException != null) { message += " | " + ex.InnerException.Message; }
            return message.Length > 300 ? message.Substring(0, 300) : message;
        }
    }
}
'@

function Initialize-CgThroughputType {
    if ('ClearGlassNetAudit.Throughput' -as [type]) { return }
    if ($PSVersionTable.PSEdition -eq 'Desktop') {
        Add-Type -AssemblyName System.Net.Http
        $httpAssembly = [System.Net.Http.HttpClient].Assembly.Location
        Add-Type -TypeDefinition $script:CgThroughputSource -Language CSharp -ReferencedAssemblies @($httpAssembly, 'System.dll') -IgnoreWarnings
    }
    else {
        # Add-Type treats compiler warnings as errors; newer .NET releases add
        # obsoletion warnings, which must not stop the audit.
        Add-Type -TypeDefinition $script:CgThroughputSource -Language CSharp -IgnoreWarnings
    }
}

function Test-CgMeteredConnection {
    # Windows PowerShell 5.1 can reach the WinRT cost API; PowerShell 7 cannot.
    if ($PSVersionTable.PSEdition -ne 'Desktop') { return $null }
    try {
        $null = [Windows.Networking.Connectivity.NetworkInformation, Windows.Networking.Connectivity, ContentType = WindowsRuntime]
        $connection = [Windows.Networking.Connectivity.NetworkInformation]::GetInternetConnectionProfile()
        if ($null -eq $connection) { return $null }
        $cost = [string]$connection.GetConnectionCost().NetworkCostType
        return @('Fixed', 'Variable') -contains $cost
    }
    catch { return $null }
}

# Latency increase under load, graded by this audit's own thresholds (ms):
# under 5 A+, under 30 A, under 60 B, under 200 C, under 400 D, else F.
function Get-CgBufferbloatGrade {
    param([double]$IncreaseMs)
    if ($IncreaseMs -lt 5) { return 'A+' }
    if ($IncreaseMs -lt 30) { return 'A' }
    if ($IncreaseMs -lt 60) { return 'B' }
    if ($IncreaseMs -lt 200) { return 'C' }
    if ($IncreaseMs -lt 400) { return 'D' }
    return 'F'
}

function Invoke-CgThroughput {
    $metered = Test-CgMeteredConnection
    if ($metered -eq $true -and -not $AllowMetered) {
        Add-CgFinding -Id 'PERF.THROUGHPUT' -Category 'Performance' -Check 'Active throughput' -Status NOT_VERIFIED `
            -Detail 'Skipped: Windows marks this connection as metered. Add -AllowMetered to run it anyway.'
        return
    }
    Initialize-CgThroughputType
    if ($PSVersionTable.PSEdition -eq 'Desktop') {
        # .NET Framework's HttpClient runs on ServicePointManager, which allows 2
        # connections per host by default and sends Expect: 100-continue on POST.
        # On PowerShell 7 these settings no longer affect HttpClient.
        [System.Net.ServicePointManager]::DefaultConnectionLimit = [math]::Max([System.Net.ServicePointManager]::DefaultConnectionLimit, $ThroughputStreams * 4)
        [System.Net.ServicePointManager]::Expect100Continue = $false
    }
    $maxBytes = [int64]$ThroughputMaxMB * 1000000
    $pingTarget = Resolve-CgIPv4 -HostName $TestHost
    # Download may use 60% of the byte budget so the upload test always runs.
    $downBudget = [int64][math]::Floor($maxBytes * 0.6)
    Write-Host ('   download: {0} streams for {1} s (budget {2} MB of {3} MB)...' -f $ThroughputStreams, $ThroughputSeconds, [math]::Floor($downBudget / 1e6), $ThroughputMaxMB) -ForegroundColor DarkGray
    $down = [ClearGlassNetAudit.Throughput]::Run('download', $DownloadUrl, $ThroughputStreams, $ThroughputSeconds, $downBudget, 0, $pingTarget)
    $up = $null
    $remaining = $maxBytes - $down.Bytes
    if ($remaining -ge 20000000) {
        Write-Host ('   upload: {0} streams for {1} s...' -f $ThroughputStreams, $ThroughputSeconds) -ForegroundColor DarkGray
        $up = [ClearGlassNetAudit.Throughput]::Run('upload', $UploadUrl, $ThroughputStreams, $ThroughputSeconds, $remaining, 4000000, $pingTarget)
    }
    $script:CG.Measurements['Throughput'] = [ordered]@{ Download = $down; Upload = $up }
    if ($down.Mbps -le 0) {
        Add-CgFinding -Id 'PERF.THROUGHPUT' -Category 'Performance' -Check 'Active throughput' -Status NOT_VERIFIED `
            -Detail ('The download test moved no data ({0} errors; last: {1}).' -f $down.Errors, $down.LastError) `
            -Recommendation 'Check that the test URL is reachable from this network, or pass -DownloadUrl with your own large file.'
        return
    }
    $ceiling = $script:CG.Measurements['LinkCeilingMbps']
    $expected = $null
    if ($PlanMbps -gt 0) { $expected = [double]$PlanMbps }
    if ($null -ne $ceiling -and ($null -eq $expected -or [double]$ceiling -lt $expected)) { $expected = [double]$ceiling }
    $notes = New-Object System.Collections.Generic.List[string]
    if ($down.Errors -gt 0) { $notes.Add(('{0} download request error(s), last: {1}' -f $down.Errors, $down.LastError)) }
    if ($up -and $up.Errors -gt 0) { $notes.Add(('{0} upload request error(s), last: {1}' -f $up.Errors, $up.LastError)) }
    if ($down.CapReached) { $notes.Add(('the download byte budget ran out after {0} s, so the steady figure covers a short window' -f $down.Seconds)) }
    if ($down.PeakMbps -gt 0 -and $down.Mbps -lt 0.25 * $down.PeakMbps) { $notes.Add('the steady rate is under a quarter of the peak, so the transfer stalled (server throttling or a dropped connection)') }
    $status = 'INFO'; $rec = ''
    if ($notes.Count -gt 0) {
        $rec = 'Re-run later or with a larger -ThroughputMaxMB and -ThroughputSeconds before drawing conclusions from this result.'
    }
    elseif ($null -ne $expected -and $down.Mbps -lt 0.8 * $expected) {
        $status = 'WARN'
        $rec = 'Below 80% of what the link and plan allow. Test again wired, with other traffic stopped. If wired results stay low, compare with router inspection features (IPS, DPI, QoS) temporarily changed in a controlled test, and check the router CPU (-SnmpCommunity, or its status page).'
    }
    $upText = 'not run (byte budget used)'
    if ($up) { $upText = ('{0} (peak {1})' -f (Format-CgMbps $up.Mbps), (Format-CgMbps $up.PeakMbps)) }
    Add-CgFinding -Id 'PERF.THROUGHPUT' -Category 'Performance' -Check 'Active throughput' -Status $status `
        -Detail ('Download {0} steady (peak {1}) over {2} streams, {3:N0} MB moved; upload {4}.{5}{6}' -f (Format-CgMbps $down.Mbps), (Format-CgMbps $down.PeakMbps), $down.Streams, ($down.Bytes / 1e6), $upText, $(if ($null -ne $expected) { ' Expected ceiling: ' + (Format-CgMbps $expected) + '.' } else { '' }), $(if ($notes.Count -gt 0) { ' Notes: ' + ($notes -join '; ') + '.' } else { '' })) `
        -Recommendation $rec -Reference 'Endpoints: https://github.com/cloudflare/speedtest (downloadApiUrl/uploadApiUrl defaults)' `
        -Evidence @{ Download = $down; Upload = $up }
    $idle = $script:CG.Measurements['Internet']
    $loaded = @($down.LoadedRttMs)
    if ($up) { $loaded += @($up.LoadedRttMs) }
    if ($idle -and $idle.Stats -and $loaded.Count -ge 5) {
        $loadedStats = Get-CgStats -Values $loaded
        $increase = [math]::Round($loadedStats.Median - $idle.Stats.Median, 1)
        if ($increase -lt 0) { $increase = 0 }
        $grade = Get-CgBufferbloatGrade -IncreaseMs $increase
        $script:CG.Measurements['Bufferbloat'] = [ordered]@{ IdleMedianMs = $idle.Stats.Median; LoadedMedianMs = $loadedStats.Median; LoadedP95Ms = $loadedStats.P95; IncreaseMs = $increase; Grade = $grade }
        $bStatus = 'PASS'
        if ($increase -ge 200) { $bStatus = 'FAIL' } elseif ($increase -ge 60) { $bStatus = 'WARN' } elseif ($increase -ge 30) { $bStatus = 'INFO' }
        Add-CgFinding -Id 'PERF.BUFFERBLOAT' -Category 'Performance' -Check 'Latency under load (bufferbloat)' -Status $bStatus -Severity $(if ($bStatus -eq 'FAIL') { 'Medium' } else { '' }) `
            -Detail ('Idle median {0} ms; under load median {1} ms, p95 {2} ms: +{3} ms, grade {4} (audit thresholds).' -f $idle.Stats.Median, $loadedStats.Median, $loadedStats.P95, $increase, $grade) `
            -Recommendation $(if ($bStatus -in 'WARN', 'FAIL') { 'Queues fill under load. Enable Smart Queue Management (FQ-CoDel or CAKE) on the router, or set its QoS limits about 5-10% below the measured speeds.' } else { '' }) `
            -Reference $(if ($bStatus -in 'WARN', 'FAIL') { 'RFC 8290 (FQ-CoDel)' } else { '' })
    }
}

# ============================================================================
# Router probes: UPnP IGD (discovery, external address, port mappings),
# management-port check (Deep), SNMPv2c telemetry (opt-in)
# ============================================================================

function ConvertFrom-CgSsdpResponse {
    param([string]$Text)
    $headers = [ordered]@{}
    foreach ($line in ($Text -split "`r?`n")) {
        if ($line -match '^([A-Za-z0-9\-\.]+)\s*:\s*(.*)$') { $headers[$Matches[1].ToUpperInvariant()] = $Matches[2].Trim() }
    }
    return $headers
}

function Find-CgUpnpGateway {
    param([string]$LocalAddress, [int]$WaitMs = 3000)
    $endpoint = New-Object System.Net.IPEndPoint([System.Net.IPAddress]::Any, 0)
    if ($LocalAddress) { $endpoint = New-Object System.Net.IPEndPoint([System.Net.IPAddress]::Parse($LocalAddress), 0) }
    $udp = New-Object System.Net.Sockets.UdpClient($endpoint)
    $found = New-Object System.Collections.Generic.List[object]
    try {
        $udp.Client.ReceiveTimeout = 500
        $search = "M-SEARCH * HTTP/1.1`r`nHOST: 239.255.255.250:1900`r`nMAN: `"ssdp:discover`"`r`nMX: 2`r`nST: urn:schemas-upnp-org:device:InternetGatewayDevice:1`r`n`r`n"
        $bytes = [System.Text.Encoding]::ASCII.GetBytes($search)
        $group = New-Object System.Net.IPEndPoint([System.Net.IPAddress]::Parse('239.255.255.250'), 1900)
        [void]$udp.Send($bytes, $bytes.Length, $group)
        [void]$udp.Send($bytes, $bytes.Length, $group)
        $sw = [System.Diagnostics.Stopwatch]::StartNew()
        while ($sw.ElapsedMilliseconds -lt $WaitMs) {
            if ($udp.Available -le 0) { Start-Sleep -Milliseconds 50; continue }
            $remote = New-Object System.Net.IPEndPoint([System.Net.IPAddress]::Any, 0)
            $data = $udp.Receive([ref]$remote)
            $h = ConvertFrom-CgSsdpResponse -Text ([System.Text.Encoding]::ASCII.GetString($data))
            if ($h.Contains('LOCATION') -and -not @($found | Where-Object { $_.Location -eq $h['LOCATION'] }).Count) {
                $found.Add([pscustomobject]@{ From = $remote.Address.ToString(); Location = [string]$h['LOCATION']; Server = [string](Get-CgProp -Object $h -Name 'SERVER' -Default '') })
            }
        }
    }
    finally { $udp.Close() }
    return $found.ToArray()
}

function Invoke-CgUpnpSoap {
    param([string]$ControlUrl, [string]$ServiceType, [string]$Action, [hashtable]$Arguments = @{})
    $argXml = ''
    foreach ($k in $Arguments.Keys) { $argXml += ('<{0}>{1}</{0}>' -f $k, [System.Security.SecurityElement]::Escape([string]$Arguments[$k])) }
    $body = '<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body>' +
    ('<u:{0} xmlns:u="{1}">{2}</u:{0}>' -f $Action, $ServiceType, $argXml) + '</s:Body></s:Envelope>'
    $resp = Invoke-CgHttp -Uri $ControlUrl -Method POST -Body $body -ContentType 'text/xml; charset="utf-8"' `
        -Headers @{ SOAPAction = ('"{0}#{1}"' -f $ServiceType, $Action) } -TimeoutMs 4000 -NoProxy
    if ($resp.StatusCode -ne 200) { return $null }
    $xml = New-Object System.Xml.XmlDocument
    $xml.XmlResolver = $null
    $xml.LoadXml($resp.Body)
    $out = [ordered]@{}
    foreach ($node in $xml.GetElementsByTagName('*')) {
        if ($node.LocalName -like 'New*') { $out[$node.LocalName] = [string]$node.InnerText }
    }
    return $out
}

function Invoke-CgUpnp {
    $path = $script:CG.Facts['Path']
    $local = ''
    if ($path) { $local = $path.IPv4 }
    $devices = @(Find-CgUpnpGateway -LocalAddress $local)
    if ($devices.Count -eq 0) {
        $script:CG.Facts['UPnP'] = @{ Enabled = $false }
        Add-CgFinding -Id 'ROUTER.UPNP' -Category 'Router' -Check 'UPnP port forwarding' -Status PASS `
            -Detail 'No UPnP Internet Gateway Device answered discovery, so applications on the network cannot open router ports on their own.'
        return
    }
    $device = $devices[0]
    $locationUri = [System.Uri]$device.Location
    $class = Get-CgIPv4Class -Address $locationUri.Host
    if (@('Private', 'LinkLocal') -notcontains $class) {
        Add-CgFinding -Id 'ROUTER.UPNP' -Category 'Router' -Check 'UPnP port forwarding' -Status WARN `
            -Detail ('A UPnP gateway answered but advertised a non-local description URL ({0}); not fetched.' -f $locationUri.Host) -Evidence @{ Devices = $devices }
        return
    }
    $desc = Invoke-CgHttp -Uri $device.Location -TimeoutMs 4000 -NoProxy
    $xml = New-Object System.Xml.XmlDocument
    $xml.XmlResolver = $null
    $xml.LoadXml($desc.Body)
    $text = { param($Name) $n = @($xml.GetElementsByTagName($Name)); if ($n.Count) { [string]$n[0].InnerText } else { '' } }
    $info = [ordered]@{
        FriendlyName = & $text 'friendlyName'; Manufacturer = & $text 'manufacturer'; Model = & $text 'modelName'
        ModelNumber = & $text 'modelNumber'; Server = $device.Server; Responders = $devices.Count
    }
    $service = $null
    foreach ($svc in @($xml.GetElementsByTagName('service'))) {
        $type = [string]$svc['serviceType'].InnerText
        if ($type -match 'WAN(IP|PPP)Connection') { $service = $svc; break }
    }
    $mappings = New-Object System.Collections.Generic.List[object]
    $external = ''
    if ($service) {
        $serviceType = [string]$service['serviceType'].InnerText
        $baseUri = $locationUri
        $urlBase = & $text 'URLBase'
        if ($urlBase) { $baseUri = [System.Uri]$urlBase }
        $controlUrl = (New-Object System.Uri($baseUri, [string]$service['controlURL'].InnerText)).AbsoluteUri
        $ext = Invoke-CgUpnpSoap -ControlUrl $controlUrl -ServiceType $serviceType -Action 'GetExternalIPAddress'
        if ($ext) { $external = [string](Get-CgProp -Object $ext -Name 'NewExternalIPAddress' -Default '') }
        for ($i = 0; $i -lt 128; $i++) {
            $entry = $null
            try { $entry = Invoke-CgUpnpSoap -ControlUrl $controlUrl -ServiceType $serviceType -Action 'GetGenericPortMappingEntry' -Arguments @{ NewPortMappingIndex = $i } } catch { $entry = $null }
            if ($null -eq $entry -or -not $entry.Contains('NewExternalPort')) { break }
            $mappings.Add([ordered]@{
                    Protocol = [string]$entry['NewProtocol']; ExternalPort = [string]$entry['NewExternalPort']
                    InternalClient = [string](Get-CgProp -Object $entry -Name 'NewInternalClient' -Default ''); InternalPort = [string](Get-CgProp -Object $entry -Name 'NewInternalPort' -Default '')
                    Description = [string](Get-CgProp -Object $entry -Name 'NewPortMappingDescription' -Default ''); Enabled = [string](Get-CgProp -Object $entry -Name 'NewEnabled' -Default '')
                    LeaseSeconds = [string](Get-CgProp -Object $entry -Name 'NewLeaseDuration' -Default '')
                })
        }
    }
    $info['ExternalAddress'] = Protect-CgValue -Value $external -Kind IP
    $info['Mappings'] = $mappings.ToArray()
    $script:CG.Facts['UPnP'] = [ordered]@{ Enabled = $true; Mappings = @($mappings | ForEach-Object { '{0}/{1}->{2}:{3}' -f $_.Protocol, $_.ExternalPort, $_.InternalClient, $_.InternalPort }) }
    Add-CgFinding -Id 'ROUTER.UPNP' -Category 'Router' -Check 'UPnP port forwarding' -Status WARN `
        -Detail ('UPnP is on at {0} {1} ({2}): any program on the network can open inbound ports without a password. {3} mapping(s) active.' -f $info.Manufacturer, $info.Model, $info.FriendlyName, $mappings.Count) `
        -Recommendation 'Turn UPnP off in the router unless a console or app needs it; forward the specific ports it needs manually instead.' -Evidence $info
    foreach ($m in $mappings) {
        Add-CgFinding -Id ('ROUTER.UPNP.MAP.{0}.{1}' -f $m.Protocol, $m.ExternalPort) -Category 'Router' -Check ('Router port {0} {1} forwarded' -f $m.Protocol, $m.ExternalPort) -Status WARN `
            -Detail ('Internet port {0} {1} forwards to {2}:{3} ("{4}", lease {5} s).' -f $m.Protocol, $m.ExternalPort, $m.InternalClient, $m.InternalPort, $m.Description, $m.LeaseSeconds) `
            -Recommendation 'Confirm which program created it. Remove unknown mappings in the router and investigate the internal host.' -Evidence $m
    }
    $extClass = Get-CgIPv4Class -Address $external
    if (@('Private', 'CGNAT') -contains $extClass) {
        Add-CgFinding -Id 'ROUTER.WANADDR' -Category 'Network path' -Check 'Router WAN address' -Status WARN -Severity Low `
            -Detail ('The router reports a {0} WAN address ({1}): it sits behind another NAT (double NAT or carrier-grade NAT), so inbound forwarding cannot work end to end.' -f $extClass, (Protect-CgValue -Value $external -Kind IP)) `
            -Recommendation 'Bridge the upstream modem, or ask the ISP for a public IPv4 address if CGNAT applies.'
    }
}

function Invoke-CgGatewayPorts {
    $path = $script:CG.Facts['Path']
    if ($null -eq $path -or -not $path.Router) { return }
    $ports = [ordered]@{ 21 = 'FTP'; 22 = 'SSH'; 23 = 'Telnet'; 53 = 'DNS'; 80 = 'HTTP admin'; 139 = 'NetBIOS/SMB'; 443 = 'HTTPS admin'; 445 = 'SMB'; 5000 = 'UPnP/alt'; 7547 = 'TR-069 (CWMP)'; 8080 = 'HTTP alt'; 8443 = 'HTTPS alt' }
    $open = New-Object System.Collections.Generic.List[object]
    foreach ($port in $ports.Keys) {
        $client = New-Object System.Net.Sockets.TcpClient
        try {
            $ar = $client.BeginConnect($path.Router, [int]$port, $null, $null)
            if ($ar.AsyncWaitHandle.WaitOne(700)) { try { $client.EndConnect($ar); $open.Add([ordered]@{ Port = [int]$port; Service = $ports[$port] }) } catch { } }
        }
        catch { }
        finally { $client.Close() }
    }
    $script:CG.Facts['GatewayOpenPorts'] = @($open | ForEach-Object { $_.Port })
    $openPorts = @($open | ForEach-Object { $_.Port })
    foreach ($o in $open) {
        $status = 'INFO'; $sev = 'Info'; $rec = ''
        if (@(21, 23) -contains $o.Port) { $status = 'FAIL'; $sev = 'High'; $rec = 'Disable cleartext management services on the router.' }
        elseif (@(139, 445) -contains $o.Port) { $status = 'WARN'; $sev = 'Medium'; $rec = 'The router shares files over SMB; disable it if unused and make sure it requires a password.' }
        elseif ($o.Port -eq 80 -and $openPorts -notcontains 443) { $status = 'WARN'; $sev = 'Low'; $rec = 'The admin page is only offered over plain HTTP; the admin password crosses the LAN unencrypted.' }
        Add-CgFinding -Id ('ROUTER.PORT.{0}' -f $o.Port) -Category 'Router' -Check ('Router TCP {0} ({1})' -f $o.Port, $o.Service) -Status $status -Severity $sev `
            -Detail ('The gateway accepts connections on TCP {0} from the LAN.' -f $o.Port) -Recommendation $rec
    }
    if ($open.Count -eq 0) { Add-CgFinding -Id 'ROUTER.PORTS' -Category 'Router' -Check 'Router management ports' -Status PASS -Detail ('None of {0} checked ports accepted a connection.' -f $ports.Count) }
}

# --- Minimal SNMPv2c client (BER encoding per ITU-T X.690) -------------------

function ConvertTo-CgBerLength {
    param([int]$Length)
    if ($Length -lt 128) { return , [byte[]]@($Length) }
    $bytes = New-Object System.Collections.Generic.List[byte]
    $v = $Length
    while ($v -gt 0) { $bytes.Insert(0, [byte]($v -band 0xFF)); $v = $v -shr 8 }
    $bytes.Insert(0, [byte](0x80 -bor $bytes.Count))
    return , $bytes.ToArray()
}

function New-CgBerTlv {
    param([byte]$Tag, [byte[]]$Value)
    if ($null -eq $Value) { $Value = [byte[]]@() }
    $out = New-Object System.Collections.Generic.List[byte]
    $out.Add($Tag)
    $out.AddRange([byte[]](ConvertTo-CgBerLength -Length $Value.Length))
    $out.AddRange($Value)
    return , $out.ToArray()
}

function ConvertTo-CgBerInteger {
    param([long]$Value)
    $bytes = [System.BitConverter]::GetBytes($Value)
    [array]::Reverse($bytes)
    $i = 0
    while ($i -lt 7 -and (($bytes[$i] -eq 0 -and ($bytes[$i + 1] -band 0x80) -eq 0) -or ($bytes[$i] -eq 0xFF -and ($bytes[$i + 1] -band 0x80) -ne 0))) { $i++ }
    return , [byte[]]$bytes[$i..7]
}

function ConvertTo-CgBerOid {
    param([string]$Oid)
    $arcs = @($Oid.Trim('.').Split('.') | ForEach-Object { [long]$_ })
    $out = New-Object System.Collections.Generic.List[byte]
    $out.Add([byte](40 * $arcs[0] + $arcs[1]))
    for ($i = 2; $i -lt $arcs.Count; $i++) {
        $v = $arcs[$i]
        $chunk = New-Object System.Collections.Generic.List[byte]
        $chunk.Add([byte]($v -band 0x7F))
        $v = $v -shr 7
        while ($v -gt 0) { $chunk.Insert(0, [byte](($v -band 0x7F) -bor 0x80)); $v = $v -shr 7 }
        $out.AddRange($chunk)
    }
    return , $out.ToArray()
}

function New-CgSnmpRequest {
    param([string]$Community, [ValidateSet('Get', 'GetNext')][string]$Type, [string[]]$Oids, [int]$RequestId)
    $binds = New-Object System.Collections.Generic.List[byte]
    foreach ($oid in $Oids) {
        $vb = [byte[]](New-CgBerTlv -Tag 0x06 -Value (ConvertTo-CgBerOid -Oid $oid)) + [byte[]](New-CgBerTlv -Tag 0x05 -Value @())
        $binds.AddRange([byte[]](New-CgBerTlv -Tag 0x30 -Value $vb))
    }
    $pduTag = if ($Type -eq 'Get') { 0xA0 } else { 0xA1 }
    $pduBody = [byte[]](New-CgBerTlv -Tag 0x02 -Value (ConvertTo-CgBerInteger -Value $RequestId)) +
    [byte[]](New-CgBerTlv -Tag 0x02 -Value @([byte]0)) + [byte[]](New-CgBerTlv -Tag 0x02 -Value @([byte]0)) +
    [byte[]](New-CgBerTlv -Tag 0x30 -Value $binds.ToArray())
    $message = [byte[]](New-CgBerTlv -Tag 0x02 -Value @([byte]1)) +
    [byte[]](New-CgBerTlv -Tag 0x04 -Value ([System.Text.Encoding]::ASCII.GetBytes($Community))) +
    [byte[]](New-CgBerTlv -Tag ([byte]$pduTag) -Value $pduBody)
    return , [byte[]](New-CgBerTlv -Tag 0x30 -Value $message)
}

function Read-CgBerTlv {
    # Returns @{ Tag; Value (byte[]); Next (offset after this TLV) }
    param([byte[]]$Data, [int]$Offset)
    $tag = $Data[$Offset]
    $len = [int]$Data[$Offset + 1]
    $pos = $Offset + 2
    if ($len -band 0x80) {
        $count = $len -band 0x7F
        $len = 0
        for ($i = 0; $i -lt $count; $i++) { $len = ($len -shl 8) -bor $Data[$pos + $i] }
        $pos += $count
    }
    if ($pos + $len -gt $Data.Length) { throw 'Truncated BER element.' }
    $value = [byte[]]@()
    if ($len -gt 0) { $value = [byte[]]$Data[$pos..($pos + $len - 1)] }
    return @{ Tag = $tag; Value = $value; Next = $pos + $len }
}

function ConvertFrom-CgBerOid {
    param([byte[]]$Bytes)
    $arcs = New-Object System.Collections.Generic.List[string]
    $arcs.Add([string][math]::Floor($Bytes[0] / 40)); $arcs.Add([string]($Bytes[0] % 40))
    $v = [long]0
    for ($i = 1; $i -lt $Bytes.Length; $i++) {
        $v = ($v -shl 7) -bor ($Bytes[$i] -band 0x7F)
        if (($Bytes[$i] -band 0x80) -eq 0) { $arcs.Add([string]$v); $v = 0 }
    }
    return ($arcs -join '.')
}

function ConvertFrom-CgSnmpResponse {
    param([byte[]]$Data)
    $msg = Read-CgBerTlv -Data $Data -Offset 0
    $inner = $msg.Value
    $version = Read-CgBerTlv -Data $inner -Offset 0
    $community = Read-CgBerTlv -Data $inner -Offset $version.Next
    $pdu = Read-CgBerTlv -Data $inner -Offset $community.Next
    if ($pdu.Tag -ne 0xA2) { throw ('Unexpected SNMP PDU type 0x{0:X2}.' -f $pdu.Tag) }
    $p = $pdu.Value
    $reqId = Read-CgBerTlv -Data $p -Offset 0
    $errStatus = Read-CgBerTlv -Data $p -Offset $reqId.Next
    $errIndex = Read-CgBerTlv -Data $p -Offset $errStatus.Next
    $list = Read-CgBerTlv -Data $p -Offset $errIndex.Next
    $results = New-Object System.Collections.Generic.List[object]
    $off = 0
    while ($off -lt $list.Value.Length) {
        $vb = Read-CgBerTlv -Data $list.Value -Offset $off
        $oid = Read-CgBerTlv -Data $vb.Value -Offset 0
        $val = Read-CgBerTlv -Data $vb.Value -Offset $oid.Next
        $decoded = $null
        switch ([int]$val.Tag) {
            0x04 { $decoded = [System.Text.Encoding]::UTF8.GetString($val.Value) }
            0x06 { $decoded = ConvertFrom-CgBerOid -Bytes $val.Value }
            0x40 { $decoded = ($val.Value | ForEach-Object { [string]$_ }) -join '.' }
            { $_ -in 0x02, 0x41, 0x42, 0x43, 0x46 } {
                $n = [decimal]0
                foreach ($b in $val.Value) { $n = $n * 256 + $b }
                if ([int]$val.Tag -eq 0x02 -and $val.Value.Length -gt 0 -and ($val.Value[0] -band 0x80)) { $n -= [decimal][math]::Pow(2, 8 * $val.Value.Length) }
                $decoded = $n
            }
            default { $decoded = $null }
        }
        $results.Add([pscustomobject]@{ Oid = ConvertFrom-CgBerOid -Bytes $oid.Value; Tag = [int]$val.Tag; Value = $decoded })
        $off = $vb.Next
    }
    return [pscustomobject]@{ ErrorStatus = [int](ConvertTo-CgUnsigned -Bytes $errStatus.Value); Bindings = $results.ToArray() }
}

function ConvertTo-CgUnsigned {
    param([byte[]]$Bytes)
    $n = [long]0
    foreach ($b in $Bytes) { $n = ($n -shl 8) -bor $b }
    return $n
}

function Invoke-CgSnmp {
    param([string]$Address, [int]$Port, [string]$Community, [ValidateSet('Get', 'GetNext')][string]$Type, [string[]]$Oids, [int]$TimeoutMs = 2000)
    $udp = New-Object System.Net.Sockets.UdpClient
    try {
        $udp.Client.ReceiveTimeout = $TimeoutMs
        $id = Get-Random -Minimum 1 -Maximum 2147483647
        $packet = New-CgSnmpRequest -Community $Community -Type $Type -Oids $Oids -RequestId $id
        [void]$udp.Send($packet, $packet.Length, $Address, $Port)
        $remote = New-Object System.Net.IPEndPoint([System.Net.IPAddress]::Any, 0)
        $data = $udp.Receive([ref]$remote)
        return ConvertFrom-CgSnmpResponse -Data $data
    }
    finally { $udp.Close() }
}

function Invoke-CgSnmpWalk {
    param([string]$Address, [int]$Port, [string]$Community, [string]$RootOid, [int]$Max = 64)
    $rows = New-Object System.Collections.Generic.List[object]
    $current = $RootOid
    for ($i = 0; $i -lt $Max; $i++) {
        $r = Invoke-CgSnmp -Address $Address -Port $Port -Community $Community -Type GetNext -Oids @($current)
        if ($r.ErrorStatus -ne 0 -or $r.Bindings.Count -eq 0) { break }
        $b = $r.Bindings[0]
        if (-not $b.Oid.StartsWith($RootOid + '.') -or $b.Tag -in 0x80, 0x81, 0x82) { break }
        $rows.Add($b)
        $current = $b.Oid
    }
    return $rows.ToArray()
}

function Invoke-CgRouterSnmp {
    $path = $script:CG.Facts['Path']
    $address = $RouterIP
    if (-not $address -and $path) { $address = $path.Router }
    if (-not $address) { Add-CgFinding -Id 'ROUTER.SNMP' -Category 'Router' -Check 'SNMP telemetry' -Status NOT_VERIFIED -Detail 'No router address.'; return }
    $bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($SnmpCommunity)
    try { $community = [System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) }
    finally { [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
    try {
        $sys = Invoke-CgSnmp -Address $address -Port $SnmpPort -Community $community -Type Get -Oids @('1.3.6.1.2.1.1.1.0', '1.3.6.1.2.1.1.3.0', '1.3.6.1.2.1.1.5.0')
    }
    catch {
        Add-CgFinding -Id 'ROUTER.SNMP' -Category 'Router' -Check 'SNMP telemetry' -Status NOT_VERIFIED `
            -Detail ('No SNMPv2c answer from {0}:{1} with that community (most consumer routers do not run SNMP).' -f $address, $SnmpPort)
        return
    }
    $descr = [string]$sys.Bindings[0].Value
    $uptimeDays = $null
    if ($null -ne $sys.Bindings[1].Value) { $uptimeDays = [math]::Round([double]$sys.Bindings[1].Value / 100 / 86400, 1) }
    $cpu = @(Invoke-CgSnmpWalk -Address $address -Port $SnmpPort -Community $community -RootOid '1.3.6.1.2.1.25.3.3.1.2' | ForEach-Object { [double]$_.Value })
    $names = @(Invoke-CgSnmpWalk -Address $address -Port $SnmpPort -Community $community -RootOid '1.3.6.1.2.1.2.2.1.2')
    $inA = @(Invoke-CgSnmpWalk -Address $address -Port $SnmpPort -Community $community -RootOid '1.3.6.1.2.1.31.1.1.1.6')
    $outA = @(Invoke-CgSnmpWalk -Address $address -Port $SnmpPort -Community $community -RootOid '1.3.6.1.2.1.31.1.1.1.10')
    $t0 = [System.Diagnostics.Stopwatch]::StartNew()
    Start-Sleep -Seconds 5
    $inB = @(Invoke-CgSnmpWalk -Address $address -Port $SnmpPort -Community $community -RootOid '1.3.6.1.2.1.31.1.1.1.6')
    $outB = @(Invoke-CgSnmpWalk -Address $address -Port $SnmpPort -Community $community -RootOid '1.3.6.1.2.1.31.1.1.1.10')
    $secs = $t0.Elapsed.TotalSeconds
    $interfaces = New-Object System.Collections.Generic.List[object]
    foreach ($n in $names) {
        $idx = $n.Oid.Substring($n.Oid.LastIndexOf('.') + 1)
        $ia = $inA | Where-Object { $_.Oid.EndsWith('.' + $idx) } | Select-Object -First 1
        $ib = $inB | Where-Object { $_.Oid.EndsWith('.' + $idx) } | Select-Object -First 1
        $oa = $outA | Where-Object { $_.Oid.EndsWith('.' + $idx) } | Select-Object -First 1
        $ob = $outB | Where-Object { $_.Oid.EndsWith('.' + $idx) } | Select-Object -First 1
        if ($ia -and $ib -and $oa -and $ob) {
            $interfaces.Add([ordered]@{
                    Interface = [string]$n.Value
                    InMbps    = [math]::Round(([double]$ib.Value - [double]$ia.Value) * 8 / $secs / 1e6, 2)
                    OutMbps   = [math]::Round(([double]$ob.Value - [double]$oa.Value) * 8 / $secs / 1e6, 2)
                })
        }
    }
    $cpuAvg = $null
    if ($cpu.Count -gt 0) { $cpuAvg = [math]::Round(($cpu | Measure-Object -Average).Average, 1) }
    $snmp = [ordered]@{ Description = $descr; UptimeDays = $uptimeDays; CpuLoadPct = $cpuAvg; CpuCores = $cpu.Count; Interfaces = $interfaces.ToArray() }
    $script:CG.Measurements['RouterSnmp'] = $snmp
    Add-CgFinding -Id 'ROUTER.SNMP' -Category 'Router' -Check 'SNMP v2c enabled' -Status WARN -Severity Low `
        -Detail ('The router answers SNMPv2c ("{0}", up {1} days). v2c sends the community string in cleartext.' -f $descr, $uptimeDays) `
        -Recommendation 'Prefer SNMPv3 with authPriv, restrict SNMP to one management address, or turn it off when not monitoring.' -Evidence $snmp
    if ($null -ne $cpuAvg) {
        $st = 'PASS'; $rec = ''
        if ($cpuAvg -ge 80) { $st = 'WARN'; $rec = 'The router CPU is near saturation. Inspection features (IPS, DPI, application control) run on this CPU; a busy CPU caps throughput and adds latency.' }
        Add-CgFinding -Id 'ROUTER.CPU' -Category 'Router' -Check 'Router CPU load' -Status $st `
            -Detail ('Average processor load {0}% across {1} core(s) (HOST-RESOURCES-MIB hrProcessorLoad).' -f $cpuAvg, $cpu.Count) -Recommendation $rec
    }
}

# ============================================================================
# Baseline drift, score, reports, verification, main
# ============================================================================

function Get-CgSnapshot {
    $upnp = $script:CG.Facts['UPnP']
    $wifi = $script:CG.Facts['WiFi']
    $defender = $script:CG.Facts['Defender']
    return [ordered]@{
        GatewayMacSha256 = [string](Get-CgProp -Object $script:CG.Facts -Name 'GatewayMacSha256' -Default '')
        DnsServers       = @(Get-CgProp -Object $script:CG.Facts -Name 'DnsServers' -Default @())
        Listeners        = @(Get-CgProp -Object $script:CG.Facts -Name 'Listeners' -Default @())
        PublicAllowRules = @(Get-CgProp -Object $script:CG.Facts -Name 'PublicAllowRules' -Default @())
        UpnpMappings     = @(Get-CgProp -Object $upnp -Name 'Mappings' -Default @())
        HostsEntries     = @(Get-CgProp -Object $script:CG.Facts -Name 'HostsEntries' -Default @())
        WiFiAuth         = [string](Get-CgProp -Object $wifi -Name 'Auth' -Default '')
        DefenderRealTime = Get-CgProp -Object $defender -Name 'RealTime'
    }
}

function Compare-CgBaseline {
    param([Parameter(Mandatory)][string]$Path)
    $old = Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json
    $before = Get-CgProp -Object $old -Name 'Snapshot'
    if ($null -eq $before) {
        Add-CgFinding -Id 'DRIFT' -Category 'Baseline drift' -Check 'Baseline comparison' -Status NOT_VERIFIED -Detail 'The baseline file has no Snapshot section (older or foreign report).'
        return
    }
    $now = Get-CgSnapshot
    $changes = 0
    foreach ($set in 'Listeners', 'PublicAllowRules', 'UpnpMappings', 'HostsEntries', 'DnsServers') {
        $a = @(@(Get-CgProp -Object $before -Name $set -Default @()) | ForEach-Object { [string]$_ })
        $b = @(@($now[$set]) | ForEach-Object { [string]$_ })
        $added = @($b | Where-Object { $a -notcontains $_ })
        $removed = @($a | Where-Object { $b -notcontains $_ })
        if ($added.Count -gt 0) {
            $changes++
            Add-CgFinding -Id ('DRIFT.' + $set.ToUpperInvariant()) -Category 'Baseline drift' -Check ('New ' + $set) -Status WARN `
                -Detail ('{0} new since the baseline: {1}' -f $set, (($added | Select-Object -First 15) -join '; ')) `
                -Recommendation 'Confirm each change was intended; unexplained new listeners, rules, port mappings, hosts entries or DNS servers are classic signs of compromise.' `
                -Evidence @{ Added = $added; Removed = $removed }
        }
        elseif ($removed.Count -gt 0) {
            Add-CgFinding -Id ('DRIFT.' + $set.ToUpperInvariant()) -Category 'Baseline drift' -Check ('Removed ' + $set) -Status INFO `
                -Detail ('{0} removed since the baseline: {1}' -f $set, (($removed | Select-Object -First 15) -join '; '))
        }
    }
    $oldMac = [string](Get-CgProp -Object $before -Name 'GatewayMacSha256' -Default '')
    if ($oldMac -and $now.GatewayMacSha256 -and $oldMac -ne $now.GatewayMacSha256) {
        $changes++
        Add-CgFinding -Id 'DRIFT.GATEWAYMAC' -Category 'Baseline drift' -Check 'Gateway MAC changed' -Status WARN -Severity High `
            -Detail 'The default gateway now answers from a different MAC address than in the baseline.' `
            -Recommendation 'Expected after replacing the router; otherwise treat it as possible ARP spoofing and compare with the MAC on the router label.'
    }
    $oldAuth = [string](Get-CgProp -Object $before -Name 'WiFiAuth' -Default '')
    if ($oldAuth -and $now.WiFiAuth -and $oldAuth -ne $now.WiFiAuth) {
        $changes++
        Add-CgFinding -Id 'DRIFT.WIFIAUTH' -Category 'Baseline drift' -Check 'Wi-Fi security changed' -Status WARN `
            -Detail ('Wi-Fi authentication changed from {0} to {1}.' -f $oldAuth, $now.WiFiAuth)
    }
    if ($changes -eq 0) {
        Add-CgFinding -Id 'DRIFT' -Category 'Baseline drift' -Check 'Baseline comparison' -Status PASS `
            -Detail ('No security-relevant additions since the baseline run {0}.' -f [string](Get-CgProp -Object $old -Name 'RunId' -Default '?'))
    }
}

function Get-CgScore {
    $weights = @{ Critical = 25.0; High = 15.0; Medium = 8.0; Low = 3.0; Info = 0.0 }
    $score = 100.0
    foreach ($f in $script:CG.Findings) {
        if ($f.Status -eq 'FAIL') { $score -= $weights[$f.Severity] }
        elseif ($f.Status -eq 'WARN') { $score -= $weights[$f.Severity] / 2 }
    }
    if ($score -lt 0) { $score = 0 }
    $score = [int][math]::Round($score)
    $grade = 'F'
    if ($score -ge 90) { $grade = 'A' } elseif ($score -ge 80) { $grade = 'B' } elseif ($score -ge 70) { $grade = 'C' } elseif ($score -ge 60) { $grade = 'D' }
    return [pscustomobject]@{ Score = $score; Grade = $grade; Method = 'Heuristic: 100 minus severity weights (FAIL full, WARN half; Critical 25, High 15, Medium 8, Low 3). Not a certification.' }
}

function Get-CgStatusRank {
    param([string]$Status)
    return @{ FAIL = 0; ERROR = 1; WARN = 2; NOT_VERIFIED = 3; INFO = 4; PASS = 5 }[$Status]
}

function Get-CgSeverityRank {
    param([string]$Severity)
    return @{ Critical = 0; High = 1; Medium = 2; Low = 3; Info = 4 }[$Severity]
}

function Get-CgSortedFindings {
    param([object[]]$Findings)
    return @($Findings | Sort-Object -Property @{ Expression = { Get-CgStatusRank -Status $_.Status } },
        @{ Expression = { Get-CgSeverityRank -Severity $_.Severity } }, @{ Expression = { [int]$_.Seq } })
}

function Get-CgKeyMetrics {
    param($Report)
    $m = $Report.Measurements
    $f = $Report.Facts
    $rows = New-Object System.Collections.Generic.List[object]
    $add = { param($Name, $Value) if ($null -ne $Value -and [string]$Value -ne '') { $rows.Add([pscustomobject]@{ Metric = $Name; Value = [string]$Value }) } }
    $path = Get-CgProp -Object $f -Name 'Path'
    if ($path) { & $add 'Active link' ('{0} {1}, {2} Mbps' -f $path.Kind, $path.Alias, $path.LinkRxMbps) }
    $ceiling = Get-CgProp -Object $m -Name 'LinkCeilingMbps'
    if ($null -ne $ceiling) { & $add 'Link ceiling' ('{0} ({1})' -f (Format-CgMbps $ceiling), (Get-CgProp -Object $m -Name 'LinkCeilingBasis' -Default '')) }
    foreach ($pair in @(@('Gateway', 'Gateway latency'), @('Internet', 'Internet latency'))) {
        $r = Get-CgProp -Object $m -Name $pair[0]
        if ($r -and $r.Stats) { & $add $pair[1] ('median {0} ms, p95 {1} ms, jitter {2} ms, loss {3}%' -f $r.Stats.Median, $r.Stats.P95, $r.Stats.Jitter, $r.LossPct) }
    }
    $tcp = Get-CgProp -Object $m -Name 'TcpConnect'
    if ($tcp -and $tcp.Stats) { & $add 'TCP 443 handshake' ('median {0} ms' -f $tcp.Stats.Median) }
    & $add 'Path MTU' (Get-CgProp -Object $m -Name 'PathMtu')
    $tp = Get-CgProp -Object $m -Name 'Throughput'
    if ($tp) {
        & $add 'Download' ('{0} (peak {1})' -f (Format-CgMbps $tp.Download.Mbps), (Format-CgMbps $tp.Download.PeakMbps))
        if ($tp.Upload) { & $add 'Upload' ('{0} (peak {1})' -f (Format-CgMbps $tp.Upload.Mbps), (Format-CgMbps $tp.Upload.PeakMbps)) }
    }
    $bb = Get-CgProp -Object $m -Name 'Bufferbloat'
    if ($bb) { & $add 'Latency under load' ('+{0} ms, grade {1}' -f $bb.IncreaseMs, $bb.Grade) }
    $eg = Get-CgProp -Object $f -Name 'Egress'
    if ($eg) { & $add 'Public egress' ('{0} via Cloudflare {1}' -f $eg.PublicIP, $eg.EdgeColo) }
    return $rows.ToArray()
}

function ConvertTo-CgHtml {
    param($Report)
    $e = { param($s) [System.Net.WebUtility]::HtmlEncode([string]$s) }
    $sb = New-Object System.Text.StringBuilder
    $counts = $Report.Counts
    $chips = foreach ($s in 'FAIL', 'WARN', 'ERROR', 'NOT_VERIFIED', 'INFO', 'PASS') {
        '<button class="chip s-{0}" data-filter="{0}">{0} <b>{1}</b></button>' -f $s, [int](Get-CgProp -Object $counts -Name $s -Default 0)
    }
    $metrics = foreach ($r in (Get-CgKeyMetrics -Report $Report)) { '<tr><th>{0}</th><td>{1}</td></tr>' -f (& $e $r.Metric), (& $e $r.Value) }
    $rows = foreach ($f in (Get-CgSortedFindings -Findings $Report.Findings)) {
        $extra = ''
        if ($f.Recommendation) { $extra += '<div class="rec"><span>Action</span> ' + (& $e $f.Recommendation) + '</div>' }
        if ($f.Reference) { $extra += '<div class="ref">Source: ' + (& $e $f.Reference) + '</div>' }
        if ($f.EvidenceJson) { $extra += '<details><summary>Evidence</summary><pre>' + (& $e $f.EvidenceJson) + '</pre></details>' }
        '<tr data-status="{0}"><td><span class="badge s-{0}">{1}</span><div class="sev">{2}</div></td><td class="cat">{3}</td><td><div class="check">{4}</div><div class="detail">{5}</div>{6}</td></tr>' -f
        $f.Status, ($f.Status -replace '_', ' '), (& $e $f.Severity), (& $e $f.Category), (& $e $f.Check), (& $e $f.Detail), $extra
    }
    [void]$sb.Append(@"
<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>ClearGlass Network Audit</title>
<style>
:root{--bg:#eef2f7;--fg:#0f172a;--muted:#526077;--card:rgba(255,255,255,.78);--line:rgba(15,23,42,.10);--accent:#0284c7;
--pass:#15803d;--info:#475569;--warn:#b45309;--fail:#b91c1c;--nv:#9a3412;--err:#a21caf}
@media (prefers-color-scheme:dark){:root{--bg:#070d18;--fg:#e2e8f0;--muted:#94a3b8;--card:rgba(15,23,42,.72);--line:rgba(148,163,184,.18);--accent:#38bdf8;
--pass:#4ade80;--info:#94a3b8;--warn:#fbbf24;--fail:#f87171;--nv:#fb923c;--err:#e879f9}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
.wrap{max-width:1180px;margin:0 auto;padding:28px 16px 48px}
header h1{margin:0;font-size:26px;letter-spacing:.06em}header p{margin:4px 0;color:var(--muted)}
.tag{color:var(--accent);font-weight:600;letter-spacing:.12em;font-size:12px;text-transform:uppercase}
.grid{display:grid;grid-template-columns:minmax(0,260px) minmax(0,1fr);gap:16px;margin:20px 0}
@media (max-width:760px){.grid{grid-template-columns:minmax(0,1fr)}}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:18px;backdrop-filter:blur(10px)}
.score{font-size:56px;font-weight:700;line-height:1}.score small{font-size:18px;color:var(--muted)}
.metrics{width:100%;border-collapse:collapse}.metrics th{text-align:left;color:var(--muted);font-weight:500;padding:4px 12px 4px 0;white-space:nowrap;vertical-align:top}.metrics td{padding:4px 0;overflow-wrap:anywhere}
.chips{display:flex;flex-wrap:wrap;gap:8px;margin:8px 0 14px}.chip{border:1px solid var(--line);background:var(--card);color:var(--fg);border-radius:999px;padding:5px 12px;cursor:pointer;font:inherit;font-size:13px}
.chip.on{outline:2px solid var(--accent)}
.tablewrap{overflow-x:auto}table.f{width:100%;border-collapse:collapse}table.f td{border-top:1px solid var(--line);padding:12px 10px;vertical-align:top}
.cat{color:var(--muted);white-space:nowrap;font-size:13px}.check{font-weight:600}.detail{margin-top:2px;overflow-wrap:anywhere}
.rec{margin-top:6px}.rec span{font-weight:600;color:var(--accent)}.ref{margin-top:4px;color:var(--muted);font-size:13px;overflow-wrap:anywhere}
details{margin-top:6px}summary{cursor:pointer;color:var(--muted);font-size:13px}pre{white-space:pre-wrap;word-break:break-all;font-size:12px;background:rgba(127,127,127,.08);padding:8px;border-radius:8px}
.badge{display:inline-block;font-size:11px;font-weight:700;letter-spacing:.04em;padding:2px 8px;border-radius:6px;color:#fff;white-space:nowrap}
.sev{font-size:12px;color:var(--muted);margin-top:4px}
.s-PASS{--c:var(--pass)}.s-INFO{--c:var(--info)}.s-WARN{--c:var(--warn)}.s-FAIL{--c:var(--fail)}.s-NOT_VERIFIED{--c:var(--nv)}.s-ERROR{--c:var(--err)}
.badge.s-PASS,.badge.s-INFO,.badge.s-WARN,.badge.s-FAIL,.badge.s-NOT_VERIFIED,.badge.s-ERROR{background:var(--c)}
.chip b{color:var(--c)}footer{margin-top:28px;color:var(--muted);font-size:13px;overflow-wrap:anywhere}
</style></head><body><div class="wrap">
"@)
    [void]$sb.Append(('<header><div class="tag">CLEARGLASS: See Through Everything</div><h1>Network Security &amp; Performance Audit</h1><p>{0} &middot; {1} mode &middot; {2} &middot; run {3}{4}</p></header>' -f
            (& $e (Get-CgProp -Object (Get-CgProp -Object $Report.Facts -Name 'Host') -Name 'ComputerName' -Default '')), (& $e $Report.Mode), (& $e $Report.StartedUtc), (& $e $Report.RunId), $(if ($Report.Redacted) { ' &middot; redacted' } else { '' })))
    [void]$sb.Append(('<div class="grid"><div class="card"><div class="tag">Posture score</div><div class="score">{0}<small> / 100 &middot; {1}</small></div><p style="color:var(--muted);font-size:13px">{2}</p></div>' -f $Report.Score.Score, $Report.Score.Grade, (& $e $Report.Score.Method)))
    [void]$sb.Append(('<div class="card"><div class="tag">Key measurements</div><table class="metrics">{0}</table></div></div>' -f ($metrics -join '')))
    [void]$sb.Append(('<div class="card"><div class="tag">Findings</div><div class="chips"><button class="chip on" data-filter="ALL">ALL <b>{0}</b></button>{1}</div><div class="tablewrap"><table class="f"><tbody>{2}</tbody></table></div></div>' -f @($Report.Findings).Count, ($chips -join ''), ($rows -join '')))
    [void]$sb.Append(('<footer>Read-only audit by ClearGlass-NetworkAudit {0}. Findings are SHA-256 hash-chained (head {1}); verify with: .\ClearGlass-NetworkAudit.ps1 -VerifyReport .\report.json</footer>' -f (& $e $Report.Version), (& $e $Report.Chain.Head)))
    [void]$sb.Append(@'
</div><script>
document.querySelectorAll('.chip').forEach(function(b){b.addEventListener('click',function(){
var f=b.getAttribute('data-filter');document.querySelectorAll('.chip').forEach(function(x){x.classList.toggle('on',x===b)});
document.querySelectorAll('tr[data-status]').forEach(function(r){r.style.display=(f==='ALL'||r.getAttribute('data-status')===f)?'':'none'})})});
</script></body></html>
'@)
    return $sb.ToString()
}

function ConvertTo-CgText {
    param($Report)
    $lines = New-Object System.Collections.Generic.List[string]
    $lines.Add('CLEARGLASS NETWORK SECURITY & PERFORMANCE AUDIT')
    $lines.Add(('Run {0} | {1} mode | started {2} | score {3}/100 ({4})' -f $Report.RunId, $Report.Mode, $Report.StartedUtc, $Report.Score.Score, $Report.Score.Grade))
    $lines.Add('')
    foreach ($r in (Get-CgKeyMetrics -Report $Report)) { $lines.Add(('{0,-22} {1}' -f $r.Metric, $r.Value)) }
    $lines.Add('')
    foreach ($f in (Get-CgSortedFindings -Findings $Report.Findings)) {
        $lines.Add(('[{0}] ({1}) {2}: {3}' -f $f.Status, $f.Severity, $f.Check, $f.Detail))
        if ($f.Recommendation) { $lines.Add(('    Action: {0}' -f $f.Recommendation)) }
    }
    $lines.Add('')
    $lines.Add(('Hash chain head: {0}' -f $Report.Chain.Head))
    return ($lines -join [Environment]::NewLine)
}

function Write-CgUtf8 {
    param([string]$Path, [string]$Text)
    [System.IO.File]::WriteAllText($Path, $Text, (New-Object System.Text.UTF8Encoding($false)))
}

function New-CgReport {
    $score = Get-CgScore
    $counts = [ordered]@{}
    foreach ($s in 'PASS', 'INFO', 'WARN', 'FAIL', 'NOT_VERIFIED', 'ERROR') { $counts[$s] = @($script:CG.Findings | Where-Object { $_.Status -eq $s }).Count }
    return [ordered]@{
        Schema       = $script:CgSchema
        Tool         = 'ClearGlass-NetworkAudit'
        Version      = $script:CgVersion
        RunId        = $script:CG.RunId
        Mode         = $script:CG.Mode
        Redacted     = [bool]$script:CG.Redact
        StartedUtc   = $script:CG.StartedUtc.ToString('o')
        CompletedUtc = [DateTime]::UtcNow.ToString('o')
        Parameters   = [ordered]@{
            TestHost = $TestHost; PingCount = $PingCount; CounterSeconds = $CounterSeconds; PlanMbps = $PlanMbps
            ActiveThroughput = [bool]$ActiveThroughput; ThroughputSeconds = $ThroughputSeconds; ThroughputStreams = $ThroughputStreams
            ThroughputMaxMB = $ThroughputMaxMB; SnmpUsed = ($null -ne $SnmpCommunity); BaselineUsed = [bool]$BaselinePath; SkipInternetTests = [bool]$SkipInternetTests
        }
        Score        = $score
        Counts       = $counts
        Facts        = $script:CG.Facts
        Measurements = $script:CG.Measurements
        Snapshot     = Get-CgSnapshot
        Probes       = $script:CG.Probes.ToArray()
        Chain        = [ordered]@{ Algorithm = 'SHA-256'; Genesis = $script:CG.Genesis; Head = $script:CG.PrevHash; Count = $script:CG.Findings.Count }
        Findings     = $script:CG.Findings.ToArray()
    }
}

function Write-CgReports {
    param($Report, [string]$Directory)
    if (-not $Directory) { $Directory = Join-Path -Path (Get-Location) -ChildPath ('ClearGlass-NetworkAudit\' + $script:CG.StartedUtc.ToLocalTime().ToString('yyyyMMdd-HHmmss')) }
    $null = New-Item -ItemType Directory -Path $Directory -Force
    $files = New-Object System.Collections.Generic.List[string]
    Write-CgUtf8 -Path (Join-Path $Directory 'report.json') -Text (ConvertTo-Json -InputObject $Report -Depth 12)
    $files.Add('report.json')
    $csv = Get-CgSortedFindings -Findings $Report.Findings | Select-Object Seq, Status, Severity, Category, Check, Detail, Recommendation, Reference, Id, Hash |
        ConvertTo-Csv -NoTypeInformation
    Write-CgUtf8 -Path (Join-Path $Directory 'findings.csv') -Text ($csv -join [Environment]::NewLine)
    $files.Add('findings.csv')
    Write-CgUtf8 -Path (Join-Path $Directory 'summary.txt') -Text (ConvertTo-CgText -Report $Report)
    $files.Add('summary.txt')
    if (-not $NoHtml) {
        Write-CgUtf8 -Path (Join-Path $Directory 'report.html') -Text (ConvertTo-CgHtml -Report $Report)
        $files.Add('report.html')
    }
    $sums = foreach ($name in $files) { '{0}  {1}' -f (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $Directory $name)).Hash.ToLowerInvariant(), $name }
    Write-CgUtf8 -Path (Join-Path $Directory 'SHA256SUMS.txt') -Text (($sums -join "`n") + "`n")
    return (Resolve-Path -LiteralPath $Directory).Path
}

# Reads only what verification needs, keeping every string exactly as written.
# PowerShell 7's ConvertFrom-Json turns date-like strings into DateTime values,
# which would change the hashed text, so Core reads with System.Text.Json.
function ConvertFrom-CgReportJson {
    param([Parameter(Mandatory)][string]$Text)
    $fields = @('Seq', 'Id', 'Category', 'Check', 'Status', 'Severity', 'Detail', 'Recommendation', 'Reference', 'EvidenceJson', 'UnixMs', 'PrevHash', 'Hash')
    if ($PSVersionTable.PSEdition -eq 'Desktop') {
        $o = $Text | ConvertFrom-Json
        $chain = Get-CgProp -Object $o -Name 'Chain'
        $list = foreach ($f in @(Get-CgProp -Object $o -Name 'Findings' -Default @())) {
            $h = [ordered]@{}
            foreach ($n in $fields) { $h[$n] = Get-CgProp -Object $f -Name $n }
            [pscustomobject]$h
        }
        return [pscustomobject]@{ RunId = [string](Get-CgProp -Object $o -Name 'RunId' -Default ''); Genesis = [string](Get-CgProp -Object $chain -Name 'Genesis' -Default '')
            Head = [string](Get-CgProp -Object $chain -Name 'Head' -Default ''); Count = [int](Get-CgProp -Object $chain -Name 'Count' -Default -1); Findings = @($list) }
    }
    $doc = [System.Text.Json.JsonDocument]::Parse($Text)
    try {
        $read = {
            param($Element)
            switch ([string]$Element.ValueKind) { 'String' { $Element.GetString() } 'Null' { $null } 'Undefined' { $null } default { $Element.GetRawText() } }
        }
        $props = @{}
        foreach ($p in $doc.RootElement.EnumerateObject()) { $props[$p.Name] = $p.Value }
        foreach ($required in 'RunId', 'Chain', 'Findings') { if (-not $props.ContainsKey($required)) { throw ('Not a ClearGlass report: missing ' + $required) } }
        $chain = @{}
        foreach ($p in $props['Chain'].EnumerateObject()) { $chain[$p.Name] = & $read $p.Value }
        $list = New-Object System.Collections.Generic.List[object]
        foreach ($el in $props['Findings'].EnumerateArray()) {
            $h = [ordered]@{}
            foreach ($n in $fields) { $h[$n] = $null }
            foreach ($p in $el.EnumerateObject()) { if ($fields -contains $p.Name) { $h[$p.Name] = & $read $p.Value } }
            $list.Add([pscustomobject]$h)
        }
        return [pscustomobject]@{ RunId = [string](& $read $props['RunId']); Genesis = [string]$chain['Genesis']; Head = [string]$chain['Head']
            Count = [int]$chain['Count']; Findings = $list.ToArray() }
    }
    finally { $doc.Dispose() }
}

function Invoke-CgVerify {
    param([Parameter(Mandatory)][string]$Path)
    $problems = New-Object System.Collections.Generic.List[string]
    try { $report = ConvertFrom-CgReportJson -Text (Get-Content -LiteralPath $Path -Raw) }
    catch {
        Write-Host ('NOT VERIFIED: cannot read {0}: {1}' -f $Path, $_.Exception.Message) -ForegroundColor Red
        return 4
    }
    $genesis = Get-CgSha256Hex -Text ('ClearGlass-NetAudit|' + $report.RunId)
    if ($report.Genesis -ne $genesis) { $problems.Add('genesis hash does not match the run ID') }
    $findings = @($report.Findings)
    $broken = Test-CgFindingChain -Findings $findings -Genesis $genesis
    if ($broken) { $problems.Add($broken) }
    $head = $genesis
    if ($findings.Count -gt 0) { $head = [string]$findings[$findings.Count - 1].Hash }
    if ($report.Head -ne $head) { $problems.Add('chain head does not match the last finding') }
    if ($report.Count -ne $findings.Count) { $problems.Add('finding count does not match the chain record') }
    $sumsPath = Join-Path -Path (Split-Path -Parent (Resolve-Path -LiteralPath $Path)) -ChildPath 'SHA256SUMS.txt'
    if (Test-Path -LiteralPath $sumsPath) {
        foreach ($line in @(Get-Content -LiteralPath $sumsPath | Where-Object { $_ -match '^[0-9a-f]{64}  .+$' })) {
            $expected, $name = $line -split '  ', 2
            $file = Join-Path -Path (Split-Path -Parent $sumsPath) -ChildPath $name
            if (-not (Test-Path -LiteralPath $file)) { $problems.Add(('{0} is missing' -f $name)); continue }
            if ((Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash.ToLowerInvariant() -ne $expected) { $problems.Add(('{0} does not match SHA256SUMS.txt' -f $name)) }
        }
    }
    else { $problems.Add('SHA256SUMS.txt not found next to the report (chain checked only)') }
    if ($problems.Count -eq 0) {
        Write-Host ('VERIFIED: {0} findings, chain head {1}, all files match SHA256SUMS.txt.' -f $findings.Count, $head) -ForegroundColor Green
        return 0
    }
    foreach ($p in $problems) { Write-Host ('NOT VERIFIED: ' + $p) -ForegroundColor Red }
    return 4
}

function Invoke-CgMain {
    if ($VerifyReport) { return (Invoke-CgVerify -Path $VerifyReport) }
    if (-not (Test-CgIsWindows)) {
        Write-Host 'This audit reads Windows networking and security components and runs only on Windows.' -ForegroundColor Red
        return 4
    }
    Initialize-CgState -RunMode $Mode -RedactOutput $Redact.IsPresent
    $script:CgSkipInternet = $SkipInternetTests.IsPresent
    $script:CgTcpTimestamps = $false
    if ($PSVersionTable.PSEdition -eq 'Desktop') {
        try { [System.Net.ServicePointManager]::SecurityProtocol = [System.Net.ServicePointManager]::SecurityProtocol -bor [System.Net.SecurityProtocolType]::Tls12 } catch { }
    }
    Write-Host ''
    Write-Host 'CLEARGLASS: See Through Everything' -ForegroundColor Cyan
    Write-Host ('Network Security & Performance Audit {0} | mode {1} | run {2} | read-only' -f $script:CgVersion, $Mode, $script:CG.RunId) -ForegroundColor Cyan
    Write-Host ''
    $std = @('Standard', 'Deep')
    Invoke-CgProbe -Name 'Host identity' -Body { Invoke-CgHostIdentity }
    Invoke-CgProbe -Name 'Active path' -Body { Invoke-CgActivePath }
    Invoke-CgProbe -Name 'TCP stack' -Body { Invoke-CgTcpStack }
    Invoke-CgProbe -Name 'Wi-Fi' -Body { Invoke-CgWifi }
    Invoke-CgProbe -Name 'Link ceiling' -Body { Invoke-CgLinkCeiling }
    Invoke-CgProbe -Name 'Adapter tuning' -Body { Invoke-CgAdapterTuning }
    Invoke-CgProbe -Name 'Firewall profiles' -Body { Invoke-CgFirewall }
    Invoke-CgProbe -Name 'Firewall rules' -Body { Invoke-CgFirewallRules }
    Invoke-CgProbe -Name 'Listeners' -Body { Invoke-CgListeners }
    Invoke-CgProbe -Name 'Legacy protocols' -Body { Invoke-CgLegacyProtocols }
    Invoke-CgProbe -Name 'Endpoint protection' -Body { Invoke-CgDefender }
    Invoke-CgProbe -Name 'Hosts file' -Body { Invoke-CgHostsFile }
    Invoke-CgProbe -Name 'Neighbour table' -Body { Invoke-CgNeighbors }
    Invoke-CgProbe -Name 'IPv6 tunnels' -Body { Invoke-CgIPv6Tunnels }
    Invoke-CgProbe -Name 'DNS configuration' -Body { Invoke-CgDnsConfig }
    Invoke-CgProbe -Name 'Gateway latency' -Body { Invoke-CgGatewayLatency } -Modes $std
    Invoke-CgProbe -Name 'Internet latency' -Body { Invoke-CgInternetLatency } -Modes $std -NeedsInternet
    Invoke-CgProbe -Name 'Path MTU' -Body { Invoke-CgPathMtu } -Modes $std -NeedsInternet
    Invoke-CgProbe -Name 'First hops' -Body { Invoke-CgHops } -Modes $std -NeedsInternet
    Invoke-CgProbe -Name 'Public egress' -Body { Invoke-CgPublicIdentity } -Modes $std -NeedsInternet
    Invoke-CgProbe -Name 'DNS timing' -Body { Invoke-CgDnsTiming } -Modes $std -NeedsInternet
    Invoke-CgProbe -Name 'DNS security' -Body { Invoke-CgDnsSecurity } -Modes $std -NeedsInternet
    if (-not $SkipUPnP) { Invoke-CgProbe -Name 'UPnP gateway' -Body { Invoke-CgUpnp } -Modes $std }
    Invoke-CgProbe -Name 'Gateway ports' -Body { Invoke-CgGatewayPorts } -Modes @('Deep')
    if ($null -ne $SnmpCommunity) { Invoke-CgProbe -Name 'Router SNMP' -Body { Invoke-CgRouterSnmp } -Modes $std }
    Invoke-CgProbe -Name 'Interface counters' -Body { Invoke-CgCounters } -Modes $std
    if ($ActiveThroughput) { Invoke-CgProbe -Name 'Active throughput' -Body { Invoke-CgThroughput } -Modes $std -NeedsInternet }
    if ($BaselinePath) { Invoke-CgProbe -Name 'Baseline drift' -Body { Compare-CgBaseline -Path $BaselinePath } }

    $report = New-CgReport
    $dir = Write-CgReports -Report $report -Directory $OutputDirectory
    Write-Host ''
    Write-Host ('Posture score {0}/100 ({1}) | FAIL {2} | WARN {3} | NOT_VERIFIED {4} | ERROR {5} | PASS {6}' -f $report.Score.Score, $report.Score.Grade,
        $report.Counts.FAIL, $report.Counts.WARN, $report.Counts.NOT_VERIFIED, $report.Counts.ERROR, $report.Counts.PASS) -ForegroundColor Cyan
    foreach ($f in @(Get-CgSortedFindings -Findings $report.Findings | Where-Object { $_.Status -in 'FAIL', 'WARN', 'ERROR' } | Select-Object -First 10)) {
        Write-Host ('  {0,-5} {1}' -f $f.Status, $f.Check) -ForegroundColor $(if ($f.Status -eq 'WARN') { 'Yellow' } else { 'Red' })
    }
    Write-Host ('Reports: {0}' -f $dir) -ForegroundColor Cyan
    $script:CgLastReport = $report
    if ($report.Counts.ERROR -gt 0) { return 3 }
    if ($report.Counts.FAIL -gt 0) { return 2 }
    if ($report.Counts.WARN -gt 0) { return 1 }
    return 0
}

# Dot-sourcing (". .\ClearGlass-NetworkAudit.ps1") loads the functions for
# testing without running the audit.
if ($MyInvocation.InvocationName -eq '.') { return }
$exitCode = Invoke-CgMain
if ($PassThru -and $script:CgLastReport) { [pscustomobject]$script:CgLastReport }
exit $exitCode
