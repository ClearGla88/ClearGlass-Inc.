#Requires -Version 5.1
<#
    Unit and contract tests for ClearGlass-NetworkAudit.ps1. No test framework
    needed: runs on Windows PowerShell 5.1 and PowerShell 7 (Windows or Linux).
    Exit code 0 = all passed. Set CG_SNMP_PORT to also test the SNMP client
    against a local snmpd (community "cgtest").
#>
param([string]$ScriptPath = [System.IO.Path]::Combine($PSScriptRoot, '..', 'ClearGlass-NetworkAudit.ps1'))

$ErrorActionPreference = 'Stop'
$ScriptPath = (Resolve-Path -LiteralPath $ScriptPath).Path
$results = New-Object System.Collections.Generic.List[string]
$passed = 0

function Assert-Equal {
    param($Expected, $Actual, [string]$Name)
    if ([string]$Expected -ceq [string]$Actual) { $script:passed++ }
    else { $script:results.Add(('{0}: expected [{1}] got [{2}]' -f $Name, $Expected, $Actual)) }
}
function Assert-True {
    param([bool]$Condition, [string]$Name)
    if ($Condition) { $script:passed++ } else { $script:results.Add(('{0}: condition was false' -f $Name)) }
}
function ConvertTo-Hex { param([byte[]]$Bytes) return (($Bytes | ForEach-Object { '{0:X2}' -f $_ }) -join ' ') }

# --- Read-only contract (static, from the parser) ---------------------------
$tokens = $null; $parseErrors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($ScriptPath, [ref]$tokens, [ref]$parseErrors)
Assert-Equal 0 @($parseErrors).Count 'script parses without errors'
$commands = @($ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.CommandAst] }, $true))
$names = @($commands | ForEach-Object { $_.GetCommandName() } | Where-Object { $_ } | Sort-Object -Unique)
$mutating = '^(Set|Remove|Disable|Enable|Stop|Restart|Clear|Register|Unregister|Install|Uninstall|Update|Rename|Move|Copy|Reset|Suspend|Resume|Grant|Revoke|Block|Unblock|Mount|Dismount|Out|Add|Export)-'
$allowedVerbs = @('Set-StrictMode', 'Add-Type', 'Add-CgFinding')
$bad = @($names | Where-Object { $_ -match $mutating -and $allowedVerbs -notcontains $_ })
Assert-Equal '' ($bad -join ',') 'no state-changing cmdlets'
$bad = @($names | Where-Object { $_ -match '^(Invoke-(Expression|Command|WebRequest|RestMethod)|iex|Start-(Process|Job|Service)|New-(?!Object$|Item$|Cg)|Remove-|reg(\.exe)?$|sc(\.exe)?$|wmic|powercfg|bcdedit)' })
Assert-Equal '' ($bad -join ',') 'no process launch, dynamic code or system tools'
$newItem = @($commands | Where-Object { $_.GetCommandName() -eq 'New-Item' })
Assert-Equal 1 $newItem.Count 'New-Item used once (report directory)'
Assert-True ($newItem[0].Extent.Text -match '-ItemType Directory') 'New-Item only creates a directory'
$netsh = @($commands | Where-Object { $_.GetCommandName() -eq 'netsh.exe' })
Assert-True ($netsh.Count -ge 1) 'netsh calls found'
foreach ($c in $netsh) { Assert-True ($c.Extent.Text -match '\bshow\b') ('netsh call is read-only: ' + $c.Extent.Text) }
$addType = @($commands | Where-Object { $_.GetCommandName() -eq 'Add-Type' -and $_.Extent.Text -match '-TypeDefinition' })
Assert-True ($addType.Count -ge 1) 'Add-Type compile calls found'
foreach ($c in $addType) { Assert-True ($c.Extent.Text -match '-IgnoreWarnings') 'compiler warnings cannot abort the audit' }
$csharp = [regex]::Match((Get-Content -LiteralPath $ScriptPath -Raw), "(?s)CgThroughputSource = @'(.*?)'@").Groups[1].Value
Assert-True ($csharp.Length -gt 1000) 'C# engine source found'
Assert-True ($csharp -notmatch 'ServicePointManager|WebRequest|WebClient') 'C# engine avoids APIs obsolete on .NET 6+'
$writes = @($tokens | Where-Object { $_.Text -eq 'WriteAllText' })
Assert-Equal 1 $writes.Count 'one file-write primitive (Write-CgUtf8)'

# --- Load functions without running the audit --------------------------------
. $ScriptPath
Set-StrictMode -Version 2.0

# Link ceiling (frame overhead 38 bytes, IPv4+TCP 40, timestamps 12)
Assert-Equal 949.3 (Get-CgTcpCeilingMbps -LinkMbps 1000 -Mtu 1500) 'ceiling 1G'
Assert-Equal 941.5 (Get-CgTcpCeilingMbps -LinkMbps 1000 -Mtu 1500 -Timestamps $true) 'ceiling 1G timestamps'
Assert-Equal 2373.2 (Get-CgTcpCeilingMbps -LinkMbps 2500 -Mtu 1500) 'ceiling 2.5G'
Assert-Equal 9492.8 (Get-CgTcpCeilingMbps -LinkMbps 10000 -Mtu 1500) 'ceiling 10G'
Assert-True ($null -eq (Get-CgTcpCeilingMbps -LinkMbps 0)) 'ceiling unknown link'

# Address classes
$cases = [ordered]@{
    '192.168.2.1' = 'Private'; '10.1.2.3' = 'Private'; '172.16.0.1' = 'Private'; '172.31.255.255' = 'Private'
    '172.32.0.1' = 'Public'; '100.64.0.1' = 'CGNAT'; '100.127.255.254' = 'CGNAT'; '100.128.0.1' = 'Public'
    '169.254.10.1' = 'LinkLocal'; '127.0.0.1' = 'Loopback'; '8.8.8.8' = 'Public'; '224.0.0.251' = 'Multicast'
    '::1' = 'Invalid'; 'not-an-ip' = 'Invalid'; '' = 'Invalid'
}
foreach ($k in $cases.Keys) { Assert-Equal $cases[$k] (Get-CgIPv4Class -Address $k) ('class ' + $k) }

# Statistics: jitter is the mean absolute successive difference in arrival order
$s = Get-CgStats -Values @(10, 12, 11, 30, 10)
Assert-Equal 10 $s.Min 'stats min'; Assert-Equal 30 $s.Max 'stats max'; Assert-Equal 11 $s.Median 'stats median'
Assert-Equal 30 $s.P95 'stats p95'; Assert-Equal 14.6 $s.Mean 'stats mean'; Assert-Equal 10.5 $s.Jitter 'stats jitter'
Assert-True ($null -eq (Get-CgStats -Values @())) 'stats empty'
Assert-Equal 'A+' (Get-CgBufferbloatGrade -IncreaseMs 2) 'grade A+'
Assert-Equal 'C' (Get-CgBufferbloatGrade -IncreaseMs 150) 'grade C'
Assert-Equal 'F' (Get-CgBufferbloatGrade -IncreaseMs 450) 'grade F'

# Firewall port specs
Assert-True (Test-CgPortInSpec -Spec @('445') -Port 445) 'port exact'
Assert-True (Test-CgPortInSpec -Spec @('80', '5985-5986') -Port 5986) 'port range'
Assert-True (-not (Test-CgPortInSpec -Spec @('Any') -Port 445)) 'Any is not an explicit port'
Assert-True (-not (Test-CgPortInSpec -Spec @('RPC') -Port 135)) 'keyword is not a port'

# Firewall scoping: app-package and service rules are not allow-everything rules
Assert-True (Test-CgUnscopedRule -Program 'Any' -Package '' -Service 'Any') 'unscoped rule'
Assert-True (-not (Test-CgUnscopedRule -Program 'Any' -Package 'S-1-15-2-1239072475-3687740317' -Service 'Any')) 'AppX package rule is scoped'
Assert-True (-not (Test-CgUnscopedRule -Program 'C:\app\x.exe' -Package '' -Service 'Any')) 'program rule is scoped'
Assert-True (-not (Test-CgUnscopedRule -Program 'Any' -Package '' -Service 'winmgmt')) 'service rule is scoped'
Assert-True (Test-CgUnscopedRule -Program 'Any' -Package '*' -Service 'Any') 'wildcard package is unscoped'

# Hops: a timeout carrying the target address is not a hop (seen on Windows)
Assert-True (-not (Test-CgHopReply -Status 'TimedOut' -Address '1.1.1.1')) 'timeout is not a hop'
Assert-True (Test-CgHopReply -Status 'TtlExpired' -Address '192.168.2.1') 'time-exceeded names a hop'
Assert-True (Test-CgHopReply -Status 'Success' -Address '1.1.1.1') 'echo reply names the last hop'
Assert-True (-not (Test-CgHopReply -Status 'TtlExpired' -Address '0.0.0.0')) 'unspecified address is not a hop'

# netsh parsing (Windows 11 English output)
$sample = @(
    'There is 1 interface on the system:', '',
    '    Name                   : Wi-Fi', '    Description            : Intel(R) Wi-Fi 6E AX211 160MHz',
    '    Physical address       : a1:b2:c3:d4:e5:f6', '    State                  : connected',
    '    SSID                   : HomeNet', '    AP BSSID               : 11:22:33:44:55:66',
    '    Band                   : 5 GHz', '    Channel                : 44', '    Radio type             : 802.11ax',
    '    Authentication         : WPA2-Personal', '    Cipher                 : CCMP',
    '    Receive rate (Mbps)    : 1201', '    Transmit rate (Mbps)   : 960', '    Signal                 : 92%',
    '', '    Hosted network status  : Not available')
$blocks = @(ConvertFrom-CgNetshKeyValue -Lines $sample -BlockKey 'Name')
Assert-Equal 1 $blocks.Count 'netsh one block'
Assert-Equal 'HomeNet' (Get-CgFirstValue -Block $blocks[0] -Keys 'SSID') 'netsh SSID'
Assert-Equal '11:22:33:44:55:66' (Get-CgFirstValue -Block $blocks[0] -Keys 'AP BSSID', 'BSSID') 'netsh BSSID keeps colons'
Assert-Equal 'WPA2-Personal' (Get-CgFirstValue -Block $blocks[0] -Keys 'Authentication') 'netsh auth'
Assert-Equal '1201' (Get-CgFirstValue -Block $blocks[0] -Keys 'Receive rate (Mbps)') 'netsh rx rate'
Assert-True ('disconnected' -notmatch '^connected$') 'disconnected is not connected'

# Redaction
Initialize-CgState -RunMode 'Quick' -RedactOutput $true
Assert-Equal '[redacted-ip]' (Protect-CgValue -Value '203.0.113.7' -Kind IP) 'redact public IP'
Assert-Equal '192.168.2.10' (Protect-CgValue -Value '192.168.2.10' -Kind IP) 'keep private IP'
Assert-Equal 'AABBCC-xxxxxx' (Protect-CgValue -Value 'aa-bb-cc-dd-ee-ff' -Kind MAC) 'redact MAC keeps OUI'
Assert-Equal '[redacted-ssid]' (Protect-CgValue -Value 'HomeNet' -Kind SSID) 'redact SSID'

# Hash chain: survives a JSON round trip, detects tampering
Initialize-CgState -RunMode 'Quick' -RedactOutput $false
Add-CgFinding -Id 'T.1' -Category 'Test' -Check 'one' -Status PASS -Detail 'first' -Silent
Add-CgFinding -Id 'T.2' -Category 'Test' -Check 'two' -Status WARN -Detail 'second <img src=x onerror=alert(1)>' -Evidence @{ a = 1; b = @('x', 'y') } -Silent
Add-CgFinding -Id 'T.3' -Category 'Test' -Check 'three' -Status FAIL -Severity Critical -Detail '2026-11-30T10:15:00Z' -Silent
$list = $script:CG.Findings.ToArray()
Assert-True ($null -eq (Test-CgFindingChain -Findings $list -Genesis $script:CG.Genesis)) 'chain intact'
$jsonText = ConvertTo-Json -Depth 6 -InputObject ([ordered]@{ RunId = $script:CG.RunId; Chain = [ordered]@{ Genesis = $script:CG.Genesis; Head = $script:CG.PrevHash; Count = 3 }; Findings = $list })
$round = ConvertFrom-CgReportJson -Text $jsonText
Assert-Equal '2026-11-30T10:15:00Z' $round.Findings[2].Detail 'date-like text survives the round trip exactly'
Assert-True ($null -eq (Test-CgFindingChain -Findings $round.Findings -Genesis $script:CG.Genesis)) 'chain intact after JSON round trip'
$round.Findings[1].Detail = 'edited'
Assert-True ($null -ne (Test-CgFindingChain -Findings $round.Findings -Genesis $script:CG.Genesis)) 'chain detects edit'
Assert-Equal 'WARN' $list[1].Status 'finding status kept'
Assert-Equal 'Critical' $list[2].Severity 'explicit severity kept'
Assert-Equal 'Medium' $list[1].Severity 'default WARN severity'

# Score: 100 - 25 (Critical FAIL) - 4 (Medium WARN / 2) = 71
Assert-Equal 71 (Get-CgScore).Score 'score arithmetic'

# Reports and verification
$script:CG.Facts['Host'] = [ordered]@{ ComputerName = 'TESTPC' }
$report = New-CgReport
$dir = Join-Path -Path ([System.IO.Path]::GetTempPath()) -ChildPath ('cg-netaudit-test-' + [guid]::NewGuid().ToString('N'))
$out = Write-CgReports -Report $report -Directory $dir
foreach ($f in 'report.json', 'findings.csv', 'summary.txt', 'report.html', 'SHA256SUMS.txt') { Assert-True (Test-Path -LiteralPath (Join-Path $out $f)) ('report file ' + $f) }
$html = Get-Content -LiteralPath (Join-Path $out 'report.html') -Raw
Assert-True ($html -match '&lt;img src=x') 'HTML escapes finding text'
Assert-True ($html -notmatch '<img src=x') 'HTML has no injected markup'
Assert-True ($html -match 'CLEARGLASS: See Through Everything') 'HTML carries the tagline'
Assert-Equal 0 (Invoke-CgVerify -Path (Join-Path $out 'report.json')) 'verify untouched report'
$json = Get-Content -LiteralPath (Join-Path $out 'report.json') -Raw
[System.IO.File]::WriteAllText((Join-Path $out 'report.json'), $json.Replace('"second ', '"Second '))
Assert-Equal 4 (Invoke-CgVerify -Path (Join-Path $out 'report.json')) 'verify detects tampering'
Remove-Item -LiteralPath $out -Recurse -Force

# SNMP BER encoding: the canonical snmpget packet for sysDescr.0, community "public", request-id 1
Assert-Equal '2B 06 01 02 01 01 01 00' (ConvertTo-Hex (ConvertTo-CgBerOid -Oid '1.3.6.1.2.1.1.1.0')) 'BER OID'
Assert-Equal '2B 06 01 04 01 82 37' (ConvertTo-Hex (ConvertTo-CgBerOid -Oid '1.3.6.1.4.1.311')) 'BER OID multi-byte arc'
Assert-Equal '00' (ConvertTo-Hex (ConvertTo-CgBerInteger -Value 0)) 'BER int 0'
Assert-Equal '7F' (ConvertTo-Hex (ConvertTo-CgBerInteger -Value 127)) 'BER int 127'
Assert-Equal '00 80' (ConvertTo-Hex (ConvertTo-CgBerInteger -Value 128)) 'BER int 128'
Assert-Equal 'FF' (ConvertTo-Hex (ConvertTo-CgBerInteger -Value -1)) 'BER int -1'
Assert-Equal '7F FF FF FF' (ConvertTo-Hex (ConvertTo-CgBerInteger -Value 2147483647)) 'BER int max32'
Assert-Equal '81 C8' (ConvertTo-Hex (ConvertTo-CgBerLength -Length 200)) 'BER long length'
$expected = '30 26 02 01 01 04 06 70 75 62 6C 69 63 A0 19 02 01 01 02 01 00 02 01 00 30 0E 30 0C 06 08 2B 06 01 02 01 01 01 00 05 00'
Assert-Equal $expected (ConvertTo-Hex (New-CgSnmpRequest -Community 'public' -Type Get -Oids @('1.3.6.1.2.1.1.1.0') -RequestId 1)) 'SNMP GetRequest bytes'
$vb = [byte[]](0x30, 0x0F, 0x06, 0x08, 0x2B, 6, 1, 2, 1, 1, 1, 0, 0x04, 0x03) + [System.Text.Encoding]::ASCII.GetBytes('rtr')
$vb2 = [byte[]](0x30, 0x14, 0x06, 0x08, 0x2B, 6, 1, 2, 1, 1, 3, 0, 0x46, 0x08, 1, 0, 0, 0, 0, 0, 0, 0)
$list = [byte[]](0x30, ($vb.Length + $vb2.Length)) + $vb + $vb2
$pdu = [byte[]](0x02, 1, 1, 0x02, 1, 0, 0x02, 1, 0) + $list
$pdu = [byte[]](0xA2, $pdu.Length) + $pdu
$msg = [byte[]](0x02, 1, 1, 0x04, 6) + [System.Text.Encoding]::ASCII.GetBytes('public') + $pdu
$msg = [byte[]](0x30, $msg.Length) + $msg
$decoded = ConvertFrom-CgSnmpResponse -Data $msg
Assert-Equal 0 $decoded.ErrorStatus 'SNMP decode error-status'
Assert-Equal '1.3.6.1.2.1.1.1.0' $decoded.Bindings[0].Oid 'SNMP decode OID'
Assert-Equal 'rtr' $decoded.Bindings[0].Value 'SNMP decode string'
Assert-Equal '72057594037927936' ([string]$decoded.Bindings[1].Value) 'SNMP decode Counter64'

if ($env:CG_SNMP_PORT) {
    $r = Invoke-CgSnmp -Address '127.0.0.1' -Port ([int]$env:CG_SNMP_PORT) -Community 'cgtest' -Type Get -Oids @('1.3.6.1.2.1.1.5.0', '1.3.6.1.2.1.1.3.0')
    Assert-Equal 0 $r.ErrorStatus 'live SNMP get'
    Assert-True ([string]$r.Bindings[0].Value -ne '') 'live SNMP sysName'
    Assert-True ([decimal]$r.Bindings[1].Value -gt 0) 'live SNMP sysUpTime'
    $walk = @(Invoke-CgSnmpWalk -Address '127.0.0.1' -Port ([int]$env:CG_SNMP_PORT) -Community 'cgtest' -RootOid '1.3.6.1.2.1.2.2.1.2')
    Assert-True ($walk.Count -ge 1) 'live SNMP walk ifDescr'
}

# The C# throughput engine compiles on this edition (C# 5 on Windows PowerShell 5.1)
Initialize-CgThroughputType
Assert-True ([bool]('ClearGlassNetAudit.Throughput' -as [type])) 'throughput engine compiles'

Write-Host ('{0} assertions passed, {1} failed.' -f $passed, $results.Count)
foreach ($r in $results) { Write-Host ('FAIL ' + $r) -ForegroundColor Red }
if ($results.Count -gt 0) { exit 1 }
exit 0
