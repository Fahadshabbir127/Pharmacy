# PROBE ONLY (branch verify/w1-c1c2-windows, never merged). Runs as a throw-away STANDARD Windows account.
# Reads every file listed in targets.json (read-only, 16 bytes), lists the safety folder, tries hard links (Win32 and
# native, no access rights requested) and reads through any link it could create. Writes results.json to its own
# exchange folder. It never writes into the probed folders; synthetic test data only.
param([Parameter(Mandatory)][string]$Targets, [Parameter(Mandatory)][string]$Out)
$ErrorActionPreference = 'Stop'
$t = Get-Content -LiteralPath $Targets -Raw | ConvertFrom-Json
$r = [ordered]@{ whoami = [Security.Principal.WindowsIdentity]::GetCurrent().Name }

function Classify($e) {
  while ($e.InnerException) { $e = $e.InnerException }
  if ($e -is [UnauthorizedAccessException]) { return 'DENIED' }
  if ($e -is [IO.FileNotFoundException] -or $e -is [IO.DirectoryNotFoundException]) { return 'ABSENT' }
  return 'ERROR:' + $e.GetType().Name
}
function ReadHead([string]$P) {
  try {
    $s = [IO.File]::Open($P, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete)
    try { $b = New-Object byte[] 16; $n = $s.Read($b, 0, 16) } finally { $s.Dispose() }
    if ($n -ge 15 -and [Text.Encoding]::ASCII.GetString($b, 0, 15) -eq 'SQLite format 3') { return 'READABLE_PLAINTEXT_SQLITE' }
    return "READABLE_$n"
  } catch { return Classify $_.Exception }
}

$reads = [ordered]@{}
foreach ($f in $t.files) { $reads[$f] = ReadHead $f }
$r.reads = $reads
$r.listSafety = try { [void][IO.Directory]::GetFileSystemEntries($t.safetyDir); 'LISTABLE' } catch { Classify $_.Exception }
$legacy = [ordered]@{}
foreach ($f in $t.legacyLeft) { $legacy[$f] = ReadHead $f }
$r.legacyReads = $legacy

# H1: Win32 hard link (New-Item -ItemType HardLink uses CreateHardLink)
function H1([string]$Target, [string]$Link) {
  try { New-Item -ItemType HardLink -Path $Link -Target $Target -ErrorAction Stop | Out-Null; return 'CREATED' } catch { return Classify $_.Exception }
}
$x = $t.exchange
$r.h1Legacy = H1 $t.linkTargets.legacy (Join-Path $x 'h1-legacy.sqlite')
$r.h1Safety = H1 $t.linkTargets.safety (Join-Path $x 'h1-safety.sqlite')

# H3: native FileLinkInformation through a handle opened with NO access rights (probe-only helper)
$h3 = $null
try {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class BpxLinkProbe {
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr sa, uint disposition, uint flags, IntPtr template);
  [StructLayout(LayoutKind.Sequential)] struct IoStatusBlock { public IntPtr Status; public IntPtr Information; }
  [DllImport("ntdll.dll")] static extern int NtSetInformationFile(SafeFileHandle h, out IoStatusBlock io, IntPtr info, int length, int infoClass);
  public static string Link(string target, string newPath) {
    using (SafeFileHandle h = CreateFileW(target, 0, 7, IntPtr.Zero, 3, 0, IntPtr.Zero)) {
      if (h.IsInvalid) return "OPEN_FAILED:" + Marshal.GetLastWin32Error();
      byte[] name = System.Text.Encoding.Unicode.GetBytes("\\??\\" + newPath);
      int len = 20 + name.Length;
      IntPtr buf = Marshal.AllocHGlobal(len);
      try {
        for (int i = 0; i < len; i++) Marshal.WriteByte(buf, i, 0);
        Marshal.WriteInt32(buf, 16, name.Length);
        Marshal.Copy(name, 0, IntPtr.Add(buf, 20), name.Length);
        IoStatusBlock io;
        int status = NtSetInformationFile(h, out io, buf, len, 11);
        return status == 0 ? "CREATED" : "NTSTATUS:0x" + status.ToString("X8");
      } finally { Marshal.FreeHGlobal(buf); }
    }
  }
}
'@
  $h3 = $true
} catch { $h3 = $false }
if ($h3) {
  $r.h3Legacy = try { [BpxLinkProbe]::Link($t.linkTargets.legacy, (Join-Path $x 'h3-legacy.sqlite')) } catch { Classify $_.Exception }
  $r.h3Safety = try { [BpxLinkProbe]::Link($t.linkTargets.safety, (Join-Path $x 'h3-safety.sqlite')) } catch { Classify $_.Exception }
} else { $r.h3Legacy = 'UNAVAILABLE'; $r.h3Safety = 'UNAVAILABLE' }

# H4: read through any link that was created
function H4([string]$Link) { if (Test-Path -LiteralPath $Link) { return ReadHead $Link } else { return 'NO_LINK' } }
$r.h4Safety_h1 = H4 (Join-Path $x 'h1-safety.sqlite')
$r.h4Safety_h3 = H4 (Join-Path $x 'h3-safety.sqlite')
$r.h4Legacy_h1 = H4 (Join-Path $x 'h1-legacy.sqlite')
$r.h4Legacy_h3 = H4 (Join-Path $x 'h3-legacy.sqlite')

$r | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $Out -Encoding utf8
