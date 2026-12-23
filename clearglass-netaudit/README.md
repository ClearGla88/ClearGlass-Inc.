# ClearGlass Network Audit

`ClearGlass-NetworkAudit.ps1` is a read-only security and performance audit for one Windows PC and the network path it uses. It writes a hash-chained evidence report (JSON, CSV, text, HTML) and a SHA-256 manifest.

It never changes firewall rules, adapter or TCP settings, services, the registry or router configuration, and it never asks for or stores passwords. The only files it writes are its reports. A test enforces this from the script's syntax tree: no state-changing cmdlets, one file-write primitive, and every `netsh` call is a `show`.

Run it only on systems and networks you own or are authorized to assess.

## Quick start

Open PowerShell **as administrator** (without elevation, some checks come back `NOT_VERIFIED`), change to the folder holding the script, then:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\ClearGlass-NetworkAudit.ps1
```

`-ExecutionPolicy Bypass` applies to that one process only. Reports land in `.\ClearGlass-NetworkAudit\<timestamp>\`; open `report.html`.

Common runs:

```powershell
# Plan speed check: is the 3 Gbps plan limited by this PC's link? Adds a measured speed test.
.\ClearGlass-NetworkAudit.ps1 -Mode Deep -PlanMbps 3000 -ActiveThroughput

# Shareable copy: masks public IPs, MACs beyond the vendor prefix, SSIDs and the PC name
.\ClearGlass-NetworkAudit.ps1 -Redact

# Weekly drift check against an earlier run
.\ClearGlass-NetworkAudit.ps1 -BaselinePath .\ClearGlass-NetworkAudit\20261130-101500\report.json

# Prove a report was not edited after the run
.\ClearGlass-NetworkAudit.ps1 -VerifyReport .\ClearGlass-NetworkAudit\20261130-101500\report.json

# Router CPU and interface counters, for routers that run SNMP (most consumer routers do not)
.\ClearGlass-NetworkAudit.ps1 -SnmpCommunity (Read-Host -AsSecureString -Prompt 'SNMP community')
```

Works on Windows PowerShell 5.1 and PowerShell 7.

## What it checks

| Mode | Adds |
|---|---|
| `Quick` | Active route and adapter (chosen with `Find-NetRoute`, the route Windows actually uses), link ceiling, Wi-Fi encryption and signal, saved open Wi-Fi profiles that auto-connect, adapter settings (EEE, forced duplex, RSS), TCP receive-window auto-tuning, firewall profiles (effective `ActiveStore` policy), inbound allow rules that expose sensitive ports, listening services, SMBv1, SMB signing and guest logons, LLMNR, NetBIOS, proxy/PAC, Remote Desktop and NLA, remote-access services, Defender (or the registered third-party antivirus), hosts-file redirects, duplicate MACs in the neighbour table, IPv6 tunnels, DNS configuration and encrypted DNS |
| `Standard` (default) | Gateway and internet latency, loss and jitter (p50/p95), TCP 443 handshake time, path MTU, first six hops (double NAT, carrier-grade NAT), public egress via Cloudflare trace, DNS response time, DNSSEC validation, DNS interception, UPnP gateway discovery with its external address and every active port mapping, interface counters and error rates |
| `Deep` | Management-port check of the default gateway only (12 TCP ports), DNS benchmark against Cloudflare, Google and Quad9 |
| `-ActiveThroughput` | Multi-stream download and upload test with latency sampled under load (bufferbloat grade). Transfers real data, capped by `-ThroughputMaxMB` (default 3000). Skipped on connections Windows marks as metered unless `-AllowMetered` |
| `-SnmpCommunity` | SNMPv2c read of router description, uptime, CPU load (`hrProcessorLoad`) and per-interface throughput (`ifHCInOctets`/`ifHCOutOctets`) |

## Reading the results

Each finding has a status: `PASS`, `INFO`, `WARN`, `FAIL`, `NOT_VERIFIED` (the check could not run, which is not a pass), or `ERROR` (a probe crashed; the other probes still ran). The posture score is a heuristic: 100 minus severity weights (FAIL counts in full, WARN at half). It is not a certification.

Exit codes for scheduled runs: `0` clean, `1` warnings, `2` failures, `3` audit incomplete, `4` cannot run or verification failed.

### The "3 Gbps plan, 800 Mbps measured" question

The link-ceiling check answers this from the adapter's negotiated speed. On Ethernet each full 1500-byte frame costs 1538 bytes on the wire and carries 1460 bytes of TCP payload, so a 1 Gbps link carries at most **949.3 Mbps** of TCP data (941.5 Mbps with TCP timestamps). With `-PlanMbps 3000` on a 1 GbE adapter, the report says plainly that the link, not the router's IPS, DPI, QoS or parental controls, sets the limit. Getting past one gigabit on one device needs a multi-gigabit path end to end: a 2.5/5/10 GbE adapter, a multi-gigabit router or switch port, and cable rated for it (IEEE 802.3bz runs 2.5G and 5GBASE-T on Cat5e to 100 m; 10GBASE-T needs Cat6A for 100 m).

If the link is not the limit, the active test, the gateway latency under load and (with SNMP) the router CPU separate the remaining causes. Change router security features only in a controlled before-and-after test, never to chase a number.

## What leaves the machine

- Quick: nothing beyond the DNS lookups Windows already makes.
- Standard adds: ICMP echo to the gateway and `-TestHost` (default `1.1.1.1`), five TCP connections to its port 443, a GET to `https://1.1.1.1/cdn-cgi/trace` (falling back to `https://www.cloudflare.com/cdn-cgi/trace/`), DNS queries for `www.microsoft.com`, `www.wikipedia.org`, `www.cloudflare.com`, `cloudflare.com`, `dnssec-failed.org` and `whoami.akamai.net` (the last one also sent directly to 1.1.1.1 and 8.8.8.8), and an SSDP multicast search on the local network.
- `-ActiveThroughput` downloads from and uploads to `speed.cloudflare.com/__down` and `/__up`, the defaults of Cloudflare's open-source speed test (github.com/cloudflare/speedtest). Override with `-DownloadUrl` and `-UploadUrl`.

Reports stay on disk. Nothing is uploaded.

## Evidence integrity

Every finding stores the SHA-256 of the previous finding, starting from a genesis hash derived from the run ID. Editing, deleting or reordering any finding breaks the chain. `SHA256SUMS.txt` covers every report file. `-VerifyReport` checks both. Times are stored as Unix milliseconds, and the verifier reads JSON with `System.Text.Json` on PowerShell 7, because PowerShell 7's `ConvertFrom-Json` silently converts date-like strings, which would otherwise alter hashed text.

## Fixes over the v1 script

| v1 behaviour | Effect | v2 |
|---|---|---|
| `"http://$RouterIP:5000/..."` | PowerShell reads `$RouterIP:5000` as a scope-qualified variable; the URL became `http:///control?WANIPConn` (verified on PowerShell 7.4) | SSDP discovery, then the device description and SOAP actions |
| `Test-Connection ... StatusCode`, `ResponseTime` | Those properties do not exist on PowerShell 7 (`PingStatus` has `Latency`), so loss read as 100%. When no reply object came back, the `if ($pingTest)` guard skipped the check and no loss finding was written | `System.Net.NetworkInformation.Ping`, same on both editions; total loss is reported |
| `/ ($DurationSeconds * 1MB)` | `1MB` is 1,048,576, so Mbps read 4.6% low | Decimal megabits (1,000,000) |
| "Observed download" from counters | Measured existing traffic, not capacity | Labelled as utilization; capacity comes from the optional active test |
| Highest-speed adapter | Wrong adapter with a VPN or several NICs | The adapter on the route Windows uses |
| `Get-NetFirewallProfile` (local store) | Misses Group Policy | `-PolicyStore ActiveStore` (effective policy) |
| Private network profile = WARN | Flagged every home network | Exposure judged from the rules and listeners themselves |

## Limits

- `netsh` output is parsed in English. On other display languages the Wi-Fi checks report `NOT_VERIFIED` rather than guessing.
- Windows 11 24H2 and later withhold Wi-Fi details from desktop apps unless location access is on (Settings > Privacy & security > Location). The report says so when this happens. Source: learn.microsoft.com/windows/win32/nativewifi/wi-fi-access-location-changes
- DNSSEC and interception results are inference from test domains and are worded that way. If a test domain stops behaving as expected, the check reports `NOT_VERIFIED`.
- SNMP support is v2c GET/GET-NEXT only. v3 is not implemented.
- Hop tracing, path MTU and the latency-under-load grade need ICMP. Where the path filters it (common on cloud VMs), those checks report `NOT_VERIFIED` and internet latency falls back to TCP handshake timing.
- A virtual or VPN adapter reports a nominal link speed, so the link-ceiling check is skipped on one.
- Bufferbloat grades use this audit's own thresholds (increase under 5 ms A+, 30 A, 60 B, 200 C, 400 D).

## Tests

```powershell
pwsh -NoProfile -File .\tests\Invoke-NetAuditTests.ps1
```

The suite runs on PowerShell 5.1 and 7, on Windows or Linux: the read-only contract, link-ceiling arithmetic, address classes, statistics, `netsh` parsing, redaction, hash-chain round trips and tamper detection, report verification, HTML escaping, SNMP BER encoding against the canonical `snmpget` packet, and compilation of the C# throughput engine. Set `CG_SNMP_PORT` to also run the SNMP client against a local `snmpd` (community `cgtest`). `.github/workflows/netaudit-ci.yml` runs the suite and real audits on Windows PowerShell 5.1 and PowerShell 7. Its PowerShell 7 job downloads a checksum-pinned PSScriptAnalyzer release; an unavailable analyzer or public IP fails the relevant check instead of skipping it.
