import { execFile } from 'node:child_process'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const lockName = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.lock$/i

// Restart Manager reports processes with this file open. Only a single,
// identifiable holder of an already busy lock can establish ownership.
const probe = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
using FILETIME = System.Runtime.InteropServices.ComTypes.FILETIME;
public static class LockReader {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct ProcessInfo {
        public int pid;
        public FILETIME started;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst=256)] public string app;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst=64)] public string service;
        public int type, status, session, restartable;
    }
    [DllImport("rstrtmgr.dll", CharSet=CharSet.Unicode)]
    static extern int RmStartSession(out uint session, uint flags, StringBuilder key);
    [DllImport("rstrtmgr.dll", CharSet=CharSet.Unicode)]
    static extern int RmRegisterResources(uint session, uint nFiles, string[] files,
        uint nApps, IntPtr apps, uint nServices, IntPtr services);
    [DllImport("rstrtmgr.dll")]
    static extern int RmGetList(uint session, out uint needed, ref uint count,
        [Out] ProcessInfo[] items, out uint reasons);
    [DllImport("rstrtmgr.dll")]
    static extern int RmEndSession(uint session);

    public static int Holder(string path) {
        uint session, needed, reasons, count = 1;
        if (RmStartSession(out session, 0, new StringBuilder(33)) != 0) return 0;
        try {
            if (RmRegisterResources(session, 1, new[] {path}, 0, IntPtr.Zero, 0, IntPtr.Zero) != 0)
                return 0;
            var list = new ProcessInfo[1];
            if (RmGetList(session, out needed, ref count, list, out reasons) != 0 || count != 1)
                return 0;
            var item = list[0];
            long started = ((long)item.started.dwHighDateTime << 32) | (uint)item.started.dwLowDateTime;
            var process = System.Diagnostics.Process.GetProcessById(item.pid);
            return process.StartTime.ToFileTimeUtc() == started ? item.pid : 0;
        } finally {
            RmEndSession(session);
        }
    }
}
'@
$holder = [LockReader]::Holder($env:AGENT_INBOX_LOCK)
if (!$holder) { return }
$worker = Get-CimInstance Win32_Process -Filter "ProcessId=$holder" -Property Name,ParentProcessId,ExecutablePath,CreationDate
if (!$worker.ExecutablePath -or $worker.Name -ne 'codex.exe') { return }
$parent = Get-Process -Id $worker.ParentProcessId
if (!$parent.Path -or $parent.StartTime -gt $worker.CreationDate) { return }
$app = Split-Path (Split-Path $worker.ExecutablePath)
if ($parent.Path -eq (Join-Path $app 'ChatGPT.exe') -or $parent.Path -eq (Join-Path $app 'Codex.exe')) {
    'desktop'
} else {
    'other'
}
`

export async function identifyOwner(lockPath) {
  if (process.platform !== 'win32' || typeof lockPath !== 'string' || !isAbsolute(lockPath) ||
      basename(dirname(lockPath)) !== 'thread-writer-locks' || !lockName.test(basename(lockPath))) {
    return 'unknown'
  }
  const exe = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  try {
    const { stdout } = await run(exe, ['-NoProfile', '-NonInteractive', '-Command', probe], {
      windowsHide: true, timeout: 5000, maxBuffer: 32768,
      env: { ...process.env, AGENT_INBOX_LOCK: lockPath }
    })
    const result = stdout.trim()
    if (result === 'desktop' || result === 'other') return result
  } catch {
    // Restricted PowerShell, a vanished holder, and timeouts are inconclusive.
  }
  return 'unknown'
}
