<#
 Diagnostic for #934: curl.exe (Schannel) fails inside the Windows authority mask
 (restricted token, SEC_E_NO_CREDENTIALS) while node's TLS works. Run it in a normal
 (unmasked) PowerShell 5.1 on the affected machine, once monomind has started a role
 so ~/.monomind/win-launch/launcher-*.ps1 exists:

   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\win-mask-schannel-probe.ps1

 It changes nothing and needs no administrator. Two parts:
  1. BISECT: runs `curl.exe -sS -o NUL -w %{http_code} <url>` through the real launcher
     with no extra restricting SID, with each candidate SID alone, and with all of them
     (the launcher takes them from the spec's `extraSids`, the field behind
     MONOMIND_WIN_MASK_EXTRA_RESTRICTING_SIDS). The first line that prints 200 names the SID.
  2. ACL SURVEY: for objects Schannel/CNG use, lists whether their DACL grants read to
     any of the mask's default restricting SIDs (user, Everyone, Users, Authenticated
     Users, logon session, Administrators). An object that grants read to none of
     them is refused by the second access check; that is the object to report.
  For the exact denied object, also record Process Monitor (Sysinternals) while the
  masked curl runs, filter `Result is ACCESS DENIED` and `Process Name is curl.exe`.
 Paste the whole output into the issue.
#>
param(
  [string]$Launcher,
  [string]$Url = 'https://example.com/',
  [string[]]$Candidates = @('S-1-5-12', 'S-1-15-2-1', 'S-1-5-18', 'S-1-5-4', 'S-1-5-113', 'S-1-5-64-10')
)
$ErrorActionPreference = 'Stop'
$marker = 'S-1-5-21-1297241933-1297241933-1297241933-1'
if (-not $Launcher) {
  $dir = Join-Path $env:USERPROFILE '.monomind\win-launch'
  $Launcher = (Get-ChildItem -LiteralPath $dir -Filter 'launcher-*.ps1' | Sort-Object LastWriteTime -Descending | Select-Object -First 1).FullName
}
Write-Output "launcher: $Launcher"
# Schannel curl is the one under test; Git's curl on PATH would make Get-Command return two paths.
$curl = Join-Path $env:SystemRoot 'System32\curl.exe'
function B64($o) { [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject $o -Compress))) }
function Masked($extra) {
  $spec = @{ markers = @($marker); deny = @() }
  if ($extra.Count -gt 0) { $spec.extraSids = @($extra) }
  $argv = @($curl, '-sS', '-o', 'NUL', '-w', '%{http_code}', '--max-time', '20', $Url)
  $ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  # PowerShell 5.1: 2>&1 on a native command turns its first stderr line into a terminating error under 'Stop'.
  $ErrorActionPreference = 'Continue'
  $out = & $ps -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $Launcher (B64 $spec) (B64 $argv) 2>&1
  $code = $LASTEXITCODE
  $ErrorActionPreference = 'Stop'
  "exit=$code  $($out -join ' ')"
}
Write-Output "`n== 1. BISECT (unmasked baseline, then masked) =="
$ErrorActionPreference = 'Continue'
$base = & $curl -sS -o NUL -w '%{http_code}' --max-time 20 $Url 2>&1
$ErrorActionPreference = 'Stop'
Write-Output ("unmasked              : " + $base)
Write-Output ("masked, no extra SID  : " + (Masked @()))
foreach ($c in $Candidates) { Write-Output ("masked + {0,-12}: {1}" -f $c, (Masked @($c))) }
Write-Output ("masked + all          : " + (Masked $Candidates))

Write-Output "`n== 2. ACL SURVEY (default restricting SIDs vs. objects Schannel/CNG use) =="
$id = [Security.Principal.WindowsIdentity]::GetCurrent()
$res = @($id.User.Value, 'S-1-1-0', 'S-1-5-32-545', 'S-1-5-11', 'S-1-5-32-544')
foreach ($g in $id.Groups) { if ($g.Value -like 'S-1-5-5-*') { $res += $g.Value } }
# WindowsIdentity.Groups omits the logon SID (#933); the launcher adds it, so count it here too.
foreach ($g in (whoami /groups /fo csv | ConvertFrom-Csv)) { if ($g.SID -like 'S-1-5-5-*') { $res += $g.SID } }
$targets = @(
  'HKLM:\SYSTEM\CurrentControlSet\Control\SecurityProviders\SCHANNEL',
  'HKLM:\SYSTEM\CurrentControlSet\Control\SecurityProviders',
  'HKLM:\SOFTWARE\Microsoft\Cryptography',
  'HKLM:\SOFTWARE\Microsoft\Cryptography\Defaults',
  'HKLM:\SOFTWARE\Microsoft\SystemCertificates',
  'HKLM:\SOFTWARE\Policies\Microsoft\SystemCertificates',
  'HKCU:\Software\Microsoft\SystemCertificates',
  'HKCU:\Software\Microsoft\Cryptography',
  (Join-Path $env:ProgramData 'Microsoft\Crypto'),
  (Join-Path $env:APPDATA 'Microsoft\Crypto'),
  (Join-Path $env:APPDATA 'Microsoft\SystemCertificates'),
  (Join-Path $env:SystemRoot 'System32\schannel.dll')
)
foreach ($t in $targets) {
  if (-not (Test-Path -LiteralPath $t)) { Write-Output ("{0,-70} missing" -f $t); continue }
  try {
    $acl = (Get-Item -LiteralPath $t -Force).GetAccessControl('Access')
    $granted = @()
    foreach ($r in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
      if ($r.AccessControlType -ne 'Allow') { continue }
      if ($res -contains $r.IdentityReference.Value) { $granted += $r.IdentityReference.Value }
    }
    $others = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | Where-Object { $_.AccessControlType -eq 'Allow' } | ForEach-Object { $_.IdentityReference.Value } | Sort-Object -Unique)
    $verdict = if ($granted.Count) { 'ok via ' + (($granted | Sort-Object -Unique) -join ',') } else { 'DENIED by the second check; allows only: ' + ($others -join ',') }
    Write-Output ("{0,-70} {1}" -f $t, $verdict)
  } catch { Write-Output ("{0,-70} unreadable: {1}" -f $t, $_.Exception.Message) }
}
