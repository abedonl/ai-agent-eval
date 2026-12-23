import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

export type DesktopStrategy = "human" | "sandbox" | "remote-vm";

export interface ForegroundInfo {
  hwnd: string;
  pid: number;
  title: string;
}

const FOREGROUND_SCRIPT = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class Fg {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
}
"@
$h = [Fg]::GetForegroundWindow()
[uint32]$procId = 0
[void][Fg]::GetWindowThreadProcessId($h, [ref]$procId)
$p = Get-Process -Id $procId -ErrorAction SilentlyContinue
[pscustomobject]@{ hwnd = $h.ToString(); pid = [int]$procId; title = if ($p) { $p.MainWindowTitle } else { "" } } | ConvertTo-Json -Compress
`;

export async function getForegroundInfo(): Promise<ForegroundInfo> {
  const { stdout } = await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", FOREGROUND_SCRIPT], {
    timeout: 15_000,
  });
  return JSON.parse(stdout.trim()) as ForegroundInfo;
}

/** Target process set: root pid plus descendants (WebView/child processes count as the app). */
export async function getProcessTree(rootPid: number): Promise<number[]> {
  const script = `
$all = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId
$set = @(${rootPid})
$changed = $true
while ($changed) {
  $changed = $false
  foreach ($p in $all) {
    if ($set -contains [int]$p.ParentProcessId -and -not ($set -contains [int]$p.ProcessId)) {
      $set += [int]$p.ProcessId; $changed = $true
    }
  }
}
$set | ConvertTo-Json -Compress
`;
  const { stdout } = await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    timeout: 20_000,
  });
  const parsed: unknown = JSON.parse(stdout.trim());
  return Array.isArray(parsed) ? parsed.map(Number) : [Number(parsed)];
}

export interface ForegroundCheck {
  matched: boolean;
  basis: "hwnd" | "pid_set";
  info: ForegroundInfo;
  target_pids: number[];
}

/** Foreground passes when its pid is in the target process set (multi-process apps) or its hwnd is a target hwnd. */
export function checkForeground(info: ForegroundInfo, targetPids: number[], targetHwnds: string[] = []): ForegroundCheck {
  const pidMatch = targetPids.includes(info.pid);
  const hwndMatch = targetHwnds.includes(info.hwnd);
  return {
    matched: pidMatch || hwndMatch,
    basis: pidMatch ? "pid_set" : "hwnd",
    info,
    target_pids: targetPids,
  };
}
