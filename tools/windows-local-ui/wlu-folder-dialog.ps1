# wlu-folder-dialog.ps1 — controlled automation for the native Windows folder
# picker that Electron's dialog.showOpenDialog(openDirectory) raises.
#
# Strategy: find the #32770 dialog owned by a target process, WM_SETTEXT the
# file-name edit control (handles Chinese/space paths, unlike SendKeys), then
# invoke the accept button ("Select Folder"/"选择文件夹"/"Open"/"打开").
#
# Exit codes: 0 success, 2 timeout waiting for dialog, 3 automation failure,
# 4 dialog closed without selection being confirmed.
param(
    [Parameter(Mandatory = $true)][string]$Path,
    [string]$ProcessName = "YanhuoRemote",
    [int]$TimeoutSec = 30,
    [switch]$DumpOnly
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Runtime.InteropServices;
using System.Collections.Generic;
public class WluWin32 {
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr parent, EnumWindowsProc cb, IntPtr lParam);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder cls, int max);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int max);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr SendMessage(IntPtr hWnd, int msg, IntPtr wParam, StringBuilder lParam);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr SendMessage(IntPtr hWnd, int msg, IntPtr wParam, string lParam);
    [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr hWnd, int msg, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string cls, string title);
    public static string ClassOf(IntPtr hWnd) {
        var sb = new StringBuilder(256);
        GetClassName(hWnd, sb, 256);
        return sb.ToString();
    }
    public static string TextOf(IntPtr hWnd) {
        var sb = new StringBuilder(1024);
        GetWindowText(hWnd, sb, 1024);
        return sb.ToString();
    }
    public static List<IntPtr> TopWindows() {
        var list = new List<IntPtr>();
        EnumWindows((h, l) => { list.Add(h); return true; }, IntPtr.Zero);
        return list;
    }
    public static List<IntPtr> ChildWindows(IntPtr parent) {
        var list = new List<IntPtr>();
        EnumChildWindows(parent, (h, l) => { list.Add(h); return true; }, IntPtr.Zero);
        return list;
    }
}
"@

function Find-OpenDialog {
    param([string]$ProcName)
    $found = $null
    foreach ($hwnd in [WluWin32]::TopWindows()) {
        if ([WluWin32]::ClassOf($hwnd) -ne "#32770") { continue }
        if (-not [WluWin32]::IsWindowVisible($hwnd)) { continue }
        $procId = [uint32]0
        [void][WluWin32]::GetWindowThreadProcessId($hwnd, [ref]$procId)
        try {
            $proc = Get-Process -Id $procId -ErrorAction Stop
        } catch { continue }
        if ($proc.ProcessName -ne $ProcName) { continue }
        $title = [WluWin32]::TextOf($hwnd)
        # Native file dialogs expose the file name ComboBox/Edit; plain message
        # boxes do not. Require an Edit child so we never grab the wrong window.
        $hasEdit = $false
        foreach ($child in [WluWin32]::ChildWindows($hwnd)) {
            if ([WluWin32]::ClassOf($child) -match "^(Edit|ComboBoxEx32|ComboBox)$") { $hasEdit = $true; break }
            foreach ($grand in [WluWin32]::ChildWindows($child)) {
                if ([WluWin32]::ClassOf($grand) -match "^(Edit|ComboBoxEx32|ComboBox)$") { $hasEdit = $true; break }
            }
            if ($hasEdit) { break }
        }
        if (-not $hasEdit) { continue }
        $found = @{ Hwnd = $hwnd; Title = $title; Pid = $procId }
        break
    }
    return $found
}

function Dump-Tree {
    param([IntPtr]$Hwnd, [int]$Depth = 0)
    if ($Depth -gt 6) { return }
    $indent = "  " * $Depth
    $cls = [WluWin32]::ClassOf($Hwnd)
    $txt = ([WluWin32]::TextOf($Hwnd) -replace "`r?`n", " ").Trim()
    if ($txt.Length -gt 60) { $txt = $txt.Substring(0, 60) }
    $vis = [WluWin32]::IsWindowVisible($Hwnd)
    Write-Output ("{0}{1} cls={2} text='{3}' visible={4}" -f $indent, $Hwnd, $cls, $txt, $vis)
    foreach ($child in [WluWin32]::ChildWindows($Hwnd)) {
        Dump-Tree -Hwnd $child -Depth ($Depth + 1)
    }
}

# 1. Wait for the dialog
$deadline = (Get-Date).AddSeconds($TimeoutSec)
$dialog = $null
while ((Get-Date) -lt $deadline) {
    $dialog = Find-OpenDialog -ProcName $ProcessName
    if ($dialog) { break }
    Start-Sleep -Milliseconds 250
}
if (-not $dialog) {
    Write-Output "RESULT:TIMEOUT_NO_DIALOG"
    exit 2
}
Write-Output ("DIALOG: hwnd={0} title='{1}' pid={2}" -f $dialog.Hwnd, $dialog.Title, $dialog.Pid)

if ($DumpOnly) {
    Dump-Tree -Hwnd $dialog.Hwnd
    exit 0
}

# 2. Locate the file-name Edit control (ComboBoxEx32 -> ComboBox -> Edit chain,
#    or any Edit descendant as fallback)
$editHwnd = [IntPtr]::Zero
$candidates = New-Object System.Collections.Generic.List[IntPtr]
function Collect-Edits {
    param([IntPtr]$Parent, [int]$Depth)
    if ($Depth -gt 5) { return }
    foreach ($child in [WluWin32]::ChildWindows($Parent)) {
        if ([WluWin32]::ClassOf($child) -eq "Edit") { $script:candidates.Add($child) }
        Collect-Edits -Parent $child -Depth ($Depth + 1)
    }
}
Collect-Edits -Parent $dialog.Hwnd -Depth 0
if ($candidates.Count -gt 0) { $editHwnd = $candidates[0] }
if ($editHwnd -eq [IntPtr]::Zero) {
    Write-Output "RESULT:NO_EDIT_CONTROL"
    Dump-Tree -Hwnd $dialog.Hwnd
    exit 3
}
Write-Output "EDIT: hwnd=$editHwnd (candidates=$($candidates.Count))"

# 3. WM_SETTEXT the path into the file name box
$WM_SETTEXT = 0x000C
[void][WluWin32]::SendMessage($editHwnd, $WM_SETTEXT, [IntPtr]::Zero, $Path)
Start-Sleep -Milliseconds 200
$verify = New-Object System.Text.StringBuilder 2048
$WM_GETTEXT = 0x000D
[void][WluWin32]::SendMessage($editHwnd, $WM_GETTEXT, [IntPtr]2048, $verify)
Write-Output "EDIT_TEXT_AFTER_SET: '$($verify.ToString())'"
if ($verify.ToString() -ne $Path) {
    Write-Output "RESULT:SETTEXT_MISMATCH"
    exit 3
}

# 4. Bring dialog forward and activate the accept button
[void][WluWin32]::SetForegroundWindow($dialog.Hwnd)
Start-Sleep -Milliseconds 150

$acceptHwnd = [IntPtr]::Zero
$buttonDump = @()
foreach ($child in [WluWin32]::ChildWindows($dialog.Hwnd)) {
    if ([WluWin32]::ClassOf($child) -ne "Button") { continue }
    $btext = [WluWin32]::TextOf($child)
    $buttonDump += "btn $child text='$btext'"
    if ($btext -match "(Select Folder|选择文件夹|打开|Open|确定|OK)") {
        if ($acceptHwnd -eq [IntPtr]::Zero -or $btext -match "(Select Folder|选择文件夹)") {
            $acceptHwnd = $child
            if ($btext -match "(Select Folder|选择文件夹)") { break }
        }
    }
}
Write-Output ("BUTTONS: " + ($buttonDump -join " | "))
if ($acceptHwnd -eq [IntPtr]::Zero) {
    Write-Output "RESULT:NO_ACCEPT_BUTTON"
    exit 3
}

$BM_CLICK = 0x00F5
[void][WluWin32]::SendMessage($acceptHwnd, $BM_CLICK, [IntPtr]::Zero, [IntPtr]::Zero)
Write-Output "CLICKED_ACCEPT: hwnd=$acceptHwnd"

# 5. Wait for the dialog to close; if it stays open (path navigation needed a
#    second confirmation), click accept again.
$closed = $false
for ($i = 0; $i -lt 24; $i++) {
    Start-Sleep -Milliseconds 250
    if (-not [WluWin32]::IsWindow($dialog.Hwnd)) { $closed = $true; break }
    if ($i -eq 6 -or $i -eq 12) {
        # Still open: maybe Enter navigation consumed the first attempt.
        if ([WluWin32]::IsWindow($acceptHwnd)) {
            [void][WluWin32]::SendMessage($acceptHwnd, $BM_CLICK, [IntPtr]::Zero, [IntPtr]::Zero)
            Write-Output "CLICKED_ACCEPT_RETRY: i=$i"
        }
    }
}
if ($closed) {
    Write-Output "RESULT:OK"
    exit 0
}
Write-Output "RESULT:DIALOG_STILL_OPEN"
exit 4
