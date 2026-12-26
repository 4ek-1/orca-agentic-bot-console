# Item 283 H1 - repeatable local Tauri/WebView2 test host.
#
# What it does:
#   1. Takes an exclusive lock file inside the worktree, then creates a brand-new
#      runtime folder for this run (`.h1-runtime-<run-id>`), with the synthetic
#      JSON fixtures *inside* DATA_DIR so the server may legally read them.
#   2. Snapshots the owner's real console data folders (names/sizes/mtimes only),
#      the HKCU Run key and the existing console/node/WebView2 processes.
#   3. Checks both ports are free, then starts `cargo tauri dev` with the test-only
#      overlay config (src-tauri/tauri.h1test.conf.json: separate product name +
#      identifier, updater pointed at a closed loopback port) and a synthetic
#      USERPROFILE. The process is created *suspended*, assigned to a Windows Job
#      Object with kill-on-close, and only then resumed, so no process it creates
#      can exist outside the job.
#   4. Waits for /api/health, proves the CDP listener is this test host's WebView2 on
#      loopback, runs tools/h1-webview-evidence.mjs, then stops the job: WM_QUIT to
#      the window thread of a job member whose process and thread handles are held
#      and verified (IsProcessInJob / GetProcessIdOfThread), so the shell's
#      RunEvent::Exit runs, and TerminateJobObject if the job is still not empty.
#   5. In a `finally` block (also on failure): stops only job members, verifies the
#      job is empty and the ports are free, snapshots again, compares the real
#      folders, and always writes the summary and the log. Only this run's own
#      runtime folder is deleted, and only after its job is empty. Build output is
#      never deleted by this script; remove it by hand once no build uses it.
#
# Ownership is by construction, not by inspection: no code in this script looks up
# a process by executable path, parent chain, command line or start time in order to
# decide what it may stop. A process that is not a member of this run's job object
# is never signalled, whatever its path or ancestry.
#
# It never installs anything, never edits tauri.conf.json and never writes a
# profile: the evidence script only reads the page and sends input.
#
# Usage:
#   pwsh -File tools/h1-test-host.ps1 -EvidenceDir E:\path\to\H1-evidence
#   optional: -Port 4317 -CdpPort 9225
#   cleanup proof only: -FailAfterStart (throws on purpose; nothing may be left)
#   failure-path proof knobs: -HealthTimeoutSeconds <n> -HealthProbePort <closed port>
param(
  [Parameter(Mandatory = $true)][string]$EvidenceDir,
  [int]$Port = 4317,
  [int]$CdpPort = 9225,
  [switch]$FailAfterStart,
  [int]$HealthTimeoutSeconds = 900,
  [int]$HealthProbePort = 0,
  # H2: exercise the profile write flows (Save, Activate, Delete, conflict
  # recovery) in WebView2 and prove a restart against the same DATA_DIR.
  [switch]$WriteEvidence,
  # Proof knob: run only the orca-CLI reachability check against the caller's
  # real PATH and exit 1, exactly as a leaked run would. Never launches anything.
  [switch]$SelfTestOrcaCliProbe,
  # Proof knob: exercise every fail-closed guard (CLI gate, relative PATH, CDP
  # ownership, delete evidence, report completeness) without building or
  # launching the app. Exits 0 only when every guard rejects its broken input.
  [switch]$SelfTestGuards,
  # Optional evidence folder from a -WriteEvidence run; enables the report
  # completeness red/green control in -SelfTestGuards.
  [string]$SelfTestReportDir = '',
  # Item 283 H2 step 1 (diagnosis): repeat the quit -> restart cycle against
  # the built app on synthetic data and capture the app/backend stdout, stderr,
  # exit code, leftover server.lock state, job shutdown order and port release.
  # Diagnostic instrumentation only; it never changes product code.
  [switch]$DiagnoseRestart,
  [int]$DiagnoseCycles = 15,
  [int]$DiagnoseHealthSeconds = 90
)

$ErrorActionPreference = 'Stop'
$Repo = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$OrcaProbeScript = Join-Path $PSScriptRoot 'h1-orca-cli-probe.mjs'
$NodeExe = (Get-Command node -ErrorAction Stop).Source
$RunId = (Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssfff') + '-' + $PID
$RuntimeName = '.h1-runtime-' + $RunId
$Runtime = Join-Path $Repo $RuntimeName
$DataDir = Join-Path $Runtime 'data'
$Fixtures = Join-Path $DataDir 'fixtures'
$HomeDir = Join-Path $Runtime 'home'
$LockPath = Join-Path $Repo '.h1-test-host.lock'
$Logs = @()
$Checks = [ordered]@{}
$RunStart = Get-Date
$RealUserProfile = $env:USERPROFILE
$RealLocalAppData = $env:LOCALAPPDATA
$RealAppData = $env:APPDATA
$RealTemp = $env:TEMP
$RealTmp = $env:TMP
$SavedAllowedReadRoots = $env:ORCA_CONSOLE_ALLOWED_READ_ROOTS
$WebViewData = Join-Path $HomeDir 'AppData\Local\com.orca.console.h1test'
$Stdout = Join-Path $Runtime 'tauri-dev.log'
$Stderr = Join-Path $Runtime 'tauri-dev.err.log'
$ProbePort = if ($HealthProbePort -gt 0) { $HealthProbePort } else { $Port }
$BeforeFiles = $null
$BeforeProcesses = $null
$BeforeRunKey = $null
$AppPid = $null
$JobHandle = [IntPtr]::Zero
$cargoProcess = [IntPtr]::Zero
$JobActiveAtCleanup = $null
$JobPidsAtCleanup = @()
$CargoPid = $null
$LaunchReached = $false
$RuntimeCreated = $false
$HostStarted = $false
$EvidenceExit = $null
$RunError = $null
$ExitCode = 0
$RunKeyError = $null
$BeforeRunKeyOk = $false
$PreexistingRuntimes = @()
$SavedPath = $env:PATH
$OrcaCliDirsRemoved = @()
$OrcaProbe = $null
$RestartJobHandle = [IntPtr]::Zero
$RestartCargoProcess = [IntPtr]::Zero
$RestartAppPid = $null
$RestartEvidenceExit = $null
$FirstCycle = $null
$SanitizedPath = $null
$BackendStderrCopied = $null
# H2 env fix: WebView2 reads user-data, browser and argument overrides from
# WEBVIEW2_* environment variables. Every inherited one is saved here, removed
# from the host environment before any child can start, and restored in the
# finally block. The run then sets only the two values it needs.
$SavedWebView2Variables = [ordered]@{}
foreach ($webViewName in @([Environment]::GetEnvironmentVariables('Process').Keys)) {
  $webViewText = [string]$webViewName
  if ($webViewText.ToUpperInvariant().StartsWith('WEBVIEW2_')) {
    $SavedWebView2Variables[$webViewText] = [Environment]::GetEnvironmentVariable($webViewText, 'Process')
  }
}
$RemovedWebView2Variables = @()
# H1-DECOYS: the caller's own inherited values (presence and removed names only)
# are recorded separately from the built-in decoy control in a self-test run.
$SelfTestCallerDecoyTrace = $null
# H1-LISTS: every preflight keeps its own removal lists. The restart preflight
# used to overwrite the first run's lists in the summary, so a reader could not
# see what the first launch actually cleared. The history below is written to
# the summary as separate first/restart sets.
$PreflightHistory = @()
# H2 review follow-up: the shared preflight runs before the first child in every
# mode and again before the restart child. These track what it really did so the
# summary cannot claim a check that never ran.
$RegistryPolicyProbeRan = $false
$LastWebView2Policy = $null
$PreflightRuns = 0
$syntheticPathCheck = $null
# Path/home variables the app shell and backend read. They are saved so every
# exit path can restore exactly what the caller had, including a set-but-empty
# value (only the host's own DATA_DIR pair used to be cleared unconditionally).
$SyntheticPathVariableNames = @(
  'DATA_DIR', 'ORCA_CONSOLE_DATA_DIR', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA',
  'TEMP', 'TMP', 'TMPDIR', 'HOME', 'HOMEDRIVE', 'HOMEPATH',
  'XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME',
  'ORCA_CONSOLE_REMOTE_ACCESS', 'ORCA_CONSOLE_DESKTOP_DEV'
)
$SavedSyntheticPathVariables = [ordered]@{}
foreach ($pathName in $SyntheticPathVariableNames) {
  $SavedSyntheticPathVariables[$pathName] = [Environment]::GetEnvironmentVariable($pathName, 'Process')
}
# Node reads these before the entry module: NODE_OPTIONS can carry
# --require/--import/--loader, NODE_PATH changes module resolution and
# NODE_REPL_EXTERNAL_MODULE swaps the REPL module. A caller that sets any of
# them could run code before the probe's entry point, so the probe, the app and
# the backend must never inherit them.
$NodePreloadVariables = @('NODE_OPTIONS', 'NODE_PATH', 'NODE_REPL_EXTERNAL_MODULE')
$SavedNodePreload = [ordered]@{}
foreach ($preloadName in $NodePreloadVariables) {
  $SavedNodePreload[$preloadName] = [Environment]::GetEnvironmentVariable($preloadName, 'Process')
}
$RemovedNodePreloadVariables = @()
$SelfTestGuardFailures = @()
$SelfTestDone = $false
$H2WriteReport = $null
$H2RestartReport = $null
$DiagnoseRuns = @()
$DiagnoseScenarios = @()
$DiagnoseDone = $false
$FirstWebViewProfileProof = $null
$RestartWebViewProfileProof = $null
$TestWebViewProfileProven = $false

# ---------------------------------------------------------------------------
# 0. Exclusive worktree lock. A file opened with FileShare.None excludes other
#    invocations across Windows sessions (a Local\ named mutex does not), and the
#    handle is released by the OS if this process dies, so it can never go stale.
#    Nothing in the worktree is touched before the lock is held.
# ---------------------------------------------------------------------------
$Lock = $null
try {
  $Lock = [System.IO.File]::Open($LockPath, [System.IO.FileMode]::OpenOrCreate, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
} catch [System.IO.IOException] {
  [Console]::Error.WriteLine('another H1 test host holds the worktree lock; nothing was changed')
  exit 2
} catch {
  [Console]::Error.WriteLine(('the worktree lock could not be opened; nothing was changed: ' + $_.Exception.Message))
  exit 3
}

$PreexistingRuntimes = @(Get-ChildItem -LiteralPath $Repo -Directory -Force -ErrorAction SilentlyContinue |
  Where-Object { $_.Name -like '.h1-runtime*' } | ForEach-Object { $_.FullName })

Add-Type -ErrorAction Stop -TypeDefinition @"
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

public static class H1JobApi
{
    private const uint CREATE_SUSPENDED = 0x00000004;
    private const uint CREATE_NEW_PROCESS_GROUP = 0x00000200;
    private const uint CREATE_NO_WINDOW = 0x08000000;
    private const uint STARTF_USESTDHANDLES = 0x00000100;
    private const uint GENERIC_READ = 0x80000000;
    private const uint GENERIC_WRITE = 0x40000000;
    private const uint FILE_SHARE_READ = 0x00000001;
    private const uint FILE_SHARE_WRITE = 0x00000002;
    private const uint CREATE_ALWAYS = 2;
    private const uint OPEN_EXISTING = 3;
    private const uint FILE_ATTRIBUTE_NORMAL = 0x80;
    private const int JobObjectBasicAccountingInformation = 1;
    private const int JobObjectBasicProcessIdList = 3;
    private const int JobObjectExtendedLimitInformation = 9;
    private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
    private const uint WM_QUIT = 0x0012;
    private const uint GW_OWNER = 4;
    private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    private const uint THREAD_QUERY_LIMITED_INFORMATION = 0x0800;
    private const uint WAIT_OBJECT_0 = 0;
    private const uint WAIT_TIMEOUT = 0x102;
    private const int ERROR_ALREADY_EXISTS = 183;
    private static readonly IntPtr INVALID_HANDLE_VALUE = new IntPtr(-1);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct STARTUPINFO
    {
        public int cb;
        public string lpReserved;
        public string lpDesktop;
        public string lpTitle;
        public int dwX;
        public int dwY;
        public int dwXSize;
        public int dwYSize;
        public int dwXCountChars;
        public int dwYCountChars;
        public int dwFillAttribute;
        public int dwFlags;
        public short wShowWindow;
        public short cbReserved2;
        public IntPtr lpReserved2;
        public IntPtr hStdInput;
        public IntPtr hStdOutput;
        public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PROCESS_INFORMATION
    {
        public IntPtr hProcess;
        public IntPtr hThread;
        public int dwProcessId;
        public int dwThreadId;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct SECURITY_ATTRIBUTES
    {
        public int nLength;
        public IntPtr lpSecurityDescriptor;
        public int bInheritHandle;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IO_COUNTERS
    {
        public ulong ReadOperationCount;
        public ulong WriteOperationCount;
        public ulong OtherOperationCount;
        public ulong ReadTransferCount;
        public ulong WriteTransferCount;
        public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_BASIC_ACCOUNTING_INFORMATION
    {
        public long TotalUserTime;
        public long TotalKernelTime;
        public long ThisPeriodTotalUserTime;
        public long ThisPeriodTotalKernelTime;
        public uint TotalPageFaultCount;
        public uint TotalProcesses;
        public uint ActiveProcesses;
        public uint TotalTerminatedProcesses;
    }

    private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, uint infoLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool QueryInformationJobObject(IntPtr hJob, int infoClass, IntPtr info, uint infoLength, IntPtr lpReturnLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateJobObject(IntPtr hJob, uint uExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr hObject);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint ResumeThread(IntPtr hThread);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool CreateProcessW(string lpApplicationName, StringBuilder lpCommandLine, ref SECURITY_ATTRIBUTES lpProcessAttributes, ref SECURITY_ATTRIBUTES lpThreadAttributes, bool bInheritHandles, uint dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory, ref STARTUPINFO lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateFileW(string lpFileName, uint dwDesiredAccess, uint dwShareMode, ref SECURITY_ATTRIBUTES lpSecurityAttributes, uint dwCreationDisposition, uint dwFlagsAndAttributes, IntPtr hTemplateFile);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowTextLengthW(IntPtr hWnd);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowTextW(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool PostThreadMessageW(uint idThread, uint Msg, IntPtr wParam, IntPtr lParam);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, int dwProcessId);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool IsProcessInJob(IntPtr processHandle, IntPtr jobHandle, out bool result);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenThread(uint dwDesiredAccess, bool bInheritHandle, uint dwThreadId);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint GetProcessIdOfThread(IntPtr thread);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint GetProcessId(IntPtr process);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool CreateDirectoryW(string path, IntPtr lpSecurityAttributes);

    public static bool CreateDirectoryExclusive(string path)
    {
        if (CreateDirectoryW(path, IntPtr.Zero)) return true;
        int err = Marshal.GetLastWin32Error();
        if (err == ERROR_ALREADY_EXISTS) return false;
        throw new Win32Exception(err, "CreateDirectory(" + path + ")");
    }

    public static IntPtr CreateKillOnCloseJob()
    {
        IntPtr job = CreateJobObjectW(IntPtr.Zero, null);
        if (job == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateJobObject");
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, ref info, (uint)Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION))))
        {
            int err = Marshal.GetLastWin32Error();
            CloseHandle(job);
            throw new Win32Exception(err, "SetInformationJobObject(KILL_ON_JOB_CLOSE)");
        }
        return job;
    }

    private static IntPtr OpenInheritable(string path, uint access, uint disposition)
    {
        SECURITY_ATTRIBUTES sa = new SECURITY_ATTRIBUTES();
        sa.nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES));
        sa.bInheritHandle = 1;
        IntPtr h = CreateFileW(path, access, FILE_SHARE_READ | FILE_SHARE_WRITE, ref sa, disposition, FILE_ATTRIBUTE_NORMAL, IntPtr.Zero);
        if (h == INVALID_HANDLE_VALUE) throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateFile(" + path + ")");
        return h;
    }

    private static void CloseIfValid(IntPtr h)
    {
        if (h != IntPtr.Zero && h != INVALID_HANDLE_VALUE) CloseHandle(h);
    }

    public static IntPtr LaunchSuspended(string commandLine, string workingDirectory, string stdoutPath, string stderrPath, out int processId, out IntPtr threadHandle)
    {
        SECURITY_ATTRIBUTES sa = new SECURITY_ATTRIBUTES();
        sa.nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES));
        sa.bInheritHandle = 1;
        IntPtr hOut = IntPtr.Zero;
        IntPtr hErr = IntPtr.Zero;
        IntPtr hIn = IntPtr.Zero;
        try
        {
            hOut = OpenInheritable(stdoutPath, GENERIC_WRITE, CREATE_ALWAYS);
            hErr = OpenInheritable(stderrPath, GENERIC_WRITE, CREATE_ALWAYS);
            hIn = OpenInheritable("NUL", GENERIC_READ, OPEN_EXISTING);
            STARTUPINFO si = new STARTUPINFO();
            si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
            si.dwFlags = (int)STARTF_USESTDHANDLES;
            si.hStdInput = hIn;
            si.hStdOutput = hOut;
            si.hStdError = hErr;
            PROCESS_INFORMATION pi = new PROCESS_INFORMATION();
            StringBuilder cmd = new StringBuilder(commandLine);
            bool ok = CreateProcessW(null, cmd, ref sa, ref sa, true, CREATE_SUSPENDED | CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW, IntPtr.Zero, workingDirectory, ref si, out pi);
            if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateProcess(" + commandLine + ")");
            processId = pi.dwProcessId;
            threadHandle = pi.hThread;
            return pi.hProcess;
        }
        finally
        {
            CloseIfValid(hOut);
            CloseIfValid(hErr);
            CloseIfValid(hIn);
        }
    }

    public static bool Assign(IntPtr job, IntPtr process)
    {
        return AssignProcessToJobObject(job, process);
    }

    public static bool Resume(IntPtr thread)
    {
        return ResumeThread(thread) != 0xFFFFFFFF;
    }

    public static int GetActiveProcessCount(IntPtr job)
    {
        if (job == IntPtr.Zero) return 0;
        int size = Marshal.SizeOf(typeof(JOBOBJECT_BASIC_ACCOUNTING_INFORMATION));
        IntPtr buf = Marshal.AllocHGlobal(size);
        try
        {
            if (!QueryInformationJobObject(job, JobObjectBasicAccountingInformation, buf, (uint)size, IntPtr.Zero))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "QueryInformationJobObject(accounting)");
            JOBOBJECT_BASIC_ACCOUNTING_INFORMATION info = (JOBOBJECT_BASIC_ACCOUNTING_INFORMATION)Marshal.PtrToStructure(buf, typeof(JOBOBJECT_BASIC_ACCOUNTING_INFORMATION));
            return (int)info.ActiveProcesses;
        }
        finally
        {
            Marshal.FreeHGlobal(buf);
        }
    }

    public static int[] GetProcessIds(IntPtr job)
    {
        if (job == IntPtr.Zero) return new int[0];
        int capacity = 512;
        int size = 8 + capacity * IntPtr.Size;
        IntPtr buf = Marshal.AllocHGlobal(size);
        try
        {
            Marshal.WriteInt32(buf, 0, capacity);
            Marshal.WriteInt32(buf, 4, 0);
            if (!QueryInformationJobObject(job, JobObjectBasicProcessIdList, buf, (uint)size, IntPtr.Zero))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "QueryInformationJobObject(pid list)");
            int count = Marshal.ReadInt32(buf, 4);
            if (count > capacity) count = capacity;
            int[] pids = new int[count];
            for (int i = 0; i < count; i++) pids[i] = Marshal.ReadInt32(buf, 8 + i * IntPtr.Size);
            return pids;
        }
        finally
        {
            Marshal.FreeHGlobal(buf);
        }
    }

    public static bool TerminateJob(IntPtr job, uint exitCode)
    {
        if (job == IntPtr.Zero) return true;
        return TerminateJobObject(job, exitCode);
    }

    public static bool TerminateSuspended(IntPtr process)
    {
        if (process == IntPtr.Zero) return true;
        return TerminateProcess(process, 1);
    }

    public static bool TerminateAndWait(IntPtr process, int timeoutMs, out string detail)
    {
        detail = null;
        if (process == IntPtr.Zero) { detail = "no process handle"; return false; }
        if (!TerminateProcess(process, 1))
        {
            detail = string.Format("TerminateProcess failed (win32 {0})", Marshal.GetLastWin32Error());
            return false;
        }
        uint wait = WaitForSingleObject(process, (uint)timeoutMs);
        if (wait != WAIT_OBJECT_0)
        {
            detail = string.Format("the process did not signal exit within {0} ms (wait result {1})", timeoutMs, wait);
            return false;
        }
        uint exitCode;
        if (!GetExitCodeProcess(process, out exitCode))
        {
            detail = string.Format("GetExitCodeProcess failed after the handle signalled (win32 {0})", Marshal.GetLastWin32Error());
            return false;
        }
        detail = string.Format("TerminateProcess succeeded and the process handle signalled exit (exit code {0})", exitCode);
        return true;
    }

    // Non-blocking exit state for a process handle this script owns. Returns
    // false when the handle is invalid or the wait failed; otherwise 'running'
    // says whether it still executes and 'exitCode' is only meaningful when it
    // has exited.
    public static bool TryGetExitState(IntPtr process, out bool running, out uint exitCode)
    {
        running = true;
        exitCode = 0;
        if (process == IntPtr.Zero) { running = false; return false; }
        uint wait = WaitForSingleObject(process, 0);
        if (wait == WAIT_TIMEOUT) return true;
        if (wait != WAIT_OBJECT_0) return false;
        running = false;
        if (!GetExitCodeProcess(process, out exitCode)) return false;
        return true;
    }

    public static void CloseJob(IntPtr job)
    {
        if (job != IntPtr.Zero) CloseHandle(job);
    }

    public static bool CloseJobAndWaitEmpty(IntPtr job, int timeoutMs, out int active)
    {
        active = -1;
        if (job == IntPtr.Zero) { active = 0; return true; }
        TerminateJobObject(job, 1);
        int waited = 0;
        while (waited < timeoutMs)
        {
            active = GetActiveProcessCount(job);
            if (active == 0) return true;
            System.Threading.Thread.Sleep(100);
            waited += 100;
        }
        active = GetActiveProcessCount(job);
        return active == 0;
    }

    public static void CloseProcess(IntPtr process)
    {
        CloseIfValid(process);
    }

    private static IntPtr FindTopLevelWindowForPid(int pid, out uint threadId, out string title)
    {
        IntPtr found = IntPtr.Zero;
        uint foundThread = 0;
        string foundTitle = null;
        EnumWindowsProc callback = delegate(IntPtr hWnd, IntPtr lParam)
        {
            uint owner;
            uint tid = GetWindowThreadProcessId(hWnd, out owner);
            if ((int)owner != pid) return true;
            if (!IsWindowVisible(hWnd)) return true;
            if (GetWindow(hWnd, GW_OWNER) != IntPtr.Zero) return true;
            int len = GetWindowTextLengthW(hWnd);
            if (len <= 0) return true;
            StringBuilder sb = new StringBuilder(len + 2);
            GetWindowTextW(hWnd, sb, sb.Capacity);
            found = hWnd;
            foundThread = tid;
            foundTitle = sb.ToString();
            return false;
        };
        EnumWindows(callback, IntPtr.Zero);
        threadId = foundThread;
        title = foundTitle;
        return found;
    }

    // Delivery is bound to retained kernel identities: the process handle is open
    // while IsProcessInJob confirms the process is a member of this job, and the
    // thread handle is open while GetProcessIdOfThread confirms that thread still
    // belongs to that process. Neither a PID nor a thread ID can be recycled while
    // its handle is held, so WM_QUIT cannot land in a foreign process or thread.
    // If any step cannot be confirmed, nothing is posted and detail says why.
    public static bool TryPostGracefulQuit(IntPtr job, out string detail)
    {
        detail = null;
        if (job == IntPtr.Zero)
        {
            detail = "no job object; graceful check did not run";
            return false;
        }
        int[] pids = GetProcessIds(job);
        if (pids.Length == 0)
        {
            detail = "the job is already empty; graceful check did not run";
            return false;
        }
        for (int i = 0; i < pids.Length; i++)
        {
            int pid = pids[i];
            IntPtr process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
            if (process == IntPtr.Zero)
            {
                detail = string.Format("OpenProcess(job pid {0}) failed (win32 {1}); graceful check did not run", pid, Marshal.GetLastWin32Error());
                return false;
            }
            try
            {
                bool inJob;
                if (!IsProcessInJob(process, job, out inJob))
                {
                    detail = string.Format("IsProcessInJob(pid {0}) failed (win32 {1}); graceful check did not run", pid, Marshal.GetLastWin32Error());
                    return false;
                }
                if (!inJob) continue;
                uint threadId;
                string title;
                IntPtr window = FindTopLevelWindowForPid(pid, out threadId, out title);
                if (window == IntPtr.Zero) continue;
                IntPtr thread = OpenThread(THREAD_QUERY_LIMITED_INFORMATION, false, threadId);
                if (thread == IntPtr.Zero)
                {
                    detail = string.Format("OpenThread(window thread {0} of pid {1}) failed (win32 {2}); graceful check did not run", threadId, pid, Marshal.GetLastWin32Error());
                    return false;
                }
                try
                {
                    uint threadOwner = GetProcessIdOfThread(thread);
                    uint processId = GetProcessId(process);
                    if (threadOwner != processId)
                    {
                        detail = string.Format("window thread {0} belongs to pid {1}, not the verified job pid {2}; graceful check did not run", threadId, threadOwner, processId);
                        return false;
                    }
                    if (!PostThreadMessageW(threadId, WM_QUIT, IntPtr.Zero, IntPtr.Zero))
                    {
                        detail = string.Format("PostThreadMessage(WM_QUIT) to verified thread {0} of pid {1} failed (win32 {2}); graceful check did not run", threadId, processId, Marshal.GetLastWin32Error());
                        return false;
                    }
                    detail = string.Format("WM_QUIT posted to window '{0}' on thread {1} of pid {2}; process confirmed in this job by IsProcessInJob, thread confirmed by GetProcessIdOfThread, both handles held until after the post", title, threadId, processId);
                    return true;
                }
                finally
                {
                    CloseHandle(thread);
                }
            }
            finally
            {
                CloseHandle(process);
            }
        }
        detail = "no top-level window belongs to a verified job member; graceful check did not run";
        return false;
    }
}
"@

New-Item -ItemType Directory -Force -Path $EvidenceDir | Out-Null
$LogPath = Join-Path $EvidenceDir 'h1-test-host.log'

function Log([string]$message) {
  $line = '[{0}] {1}' -f (Get-Date).ToString('HH:mm:ss'), $message
  $script:Logs += $line
  Write-Host $line
}

function Check([string]$name, [bool]$ok, [string]$detail) {
  $script:Checks[$name] = [ordered]@{ ok = $ok; detail = $detail }
  Log ("{0} {1} {2}" -f ($(if ($ok) { 'PASS' } else { 'FAIL' })), $name, $detail)
}

# ---------------------------------------------------------------------------
# H2 step 1: the child processes must not be able to reach the real Orca CLI.
# The only lookup the server uses is `execFile('orca', ...)`, which the OS
# resolves through PATH/PATHEXT, so PATH entries that expose an `orca` binary are
# removed from the environment the app and its backend inherit. A Node probe
# then repeats exactly the server's lookup with the sanitized PATH; if it can
# start the CLI, the run fails before the build starts.
# ---------------------------------------------------------------------------
function Get-SanitizedPath([string]$PathValue) {
  $kept = @()
  $removed = @()
  $relativeRemoved = @()
  foreach ($rawEntry in ($PathValue -split ';')) {
    $entry = ([string]$rawEntry).Trim().Trim('"')
    # An empty entry means "the current directory". A relative or drive-relative
    # entry is resolved against whatever working directory the child happens to
    # have: the host's caller directory for the gate, but the backend's resource
    # root for the app/backend. Neither is allowed to expose an orca binary, so
    # every non-fully-qualified entry is dropped from the child environment.
    if ([string]::IsNullOrWhiteSpace($entry)) { $relativeRemoved += '<empty>'; continue }
    if (-not [System.IO.Path]::IsPathFullyQualified($entry)) { $relativeRemoved += $entry; continue }
    $hasOrca = $false
    foreach ($ext in @('.exe', '.cmd', '.bat', '.com', '.ps1')) {
      if (Test-Path -LiteralPath (Join-Path $entry ('orca' + $ext)) -ErrorAction SilentlyContinue) { $hasOrca = $true; break }
    }
    if ($hasOrca) { $removed += $entry } else { $kept += $entry }
  }
  return [pscustomobject]@{ path = ($kept -join ';'); removed = @($removed); relativeRemoved = @($relativeRemoved) }
}

# Removes every Node preload/loader variable from this process so the app, the
# backend and the drivers cannot inherit one. Returns the names that were set.
function Clear-NodePreloadEnvironment {
  $removed = @()
  foreach ($name in $NodePreloadVariables) {
    if ($null -ne [Environment]::GetEnvironmentVariable($name, 'Process')) {
      Set-ProcessEnvironmentVariable $name $null
      $removed += $name
    }
  }
  return @($removed)
}

# H1-LISTS: a summary member that must stay a JSON array even when it has zero
# or one entry. An `if` expression inside a hashtable collapses to $null or a
# scalar string, so every consumer reads the list through this helper. The unary
# comma keeps PowerShell from unrolling an empty or single-element array.
function Get-RemovalList {
  param([object]$Preflight, [string]$Name)
  if (-not $Preflight) { return ,@() }
  $value = $Preflight[$Name]
  if ($null -eq $value) { return ,@() }
  return ,@($value)
}

# H1-LISTS round 2: the single source of the two legacy summary members. The
# summary emitter and the named check both call this, so the self-test exercises
# the emitted assignment instead of a stand-in object built from helper results;
# a regression to the old `if` expression here fails the self-test, not only the
# JSON shape of a later run.
function New-RemovalSummaryMembers {
  param([object]$FirstPreflight)
  return [ordered]@{
    inheritedVariablesRemoved = Get-RemovalList $FirstPreflight 'removedWebView2'
    nodePreloadVariablesRemoved = Get-RemovalList $FirstPreflight 'removedNodePreload'
  }
}

# Construct the complete summary, including the two legacy list members, from
# one call site. The self-test calls this same builder and inspects the nested
# members that the artifact serializes.
function New-H1HostSummary {
  param([System.Collections.IDictionary]$Values)
  $removalSummaryMembers = New-RemovalSummaryMembers $Values.firstPreflight
  $summary = [ordered]@{
    task = 'item283-h1'
    startedAt = $Values.startedAt
    port = $Values.port
    probePort = $Values.probePort
    healthTimeoutSeconds = $Values.healthTimeoutSeconds
    cdpPort = $Values.cdpPort
    runtimeDir = $Values.runtimeDir
    syntheticDataDir = $Values.syntheticDataDir
    syntheticFixtures = $Values.syntheticFixtures
    syntheticHome = $Values.syntheticHome
    appPid = $Values.appPid
    cargoPid = $Values.cargoPid
    launchReached = $Values.launchReached
    lock = $Values.lock
    job = $Values.job
    jobActiveAtCleanup = $Values.jobActiveAtCleanup
    jobPidsAtCleanup = $Values.jobPidsAtCleanup
    runtimeCreated = $Values.runtimeCreated
    hostStarted = $Values.hostStarted
    evidenceExit = $Values.evidenceExit
    forcedFailure = $Values.forcedFailure
    selfTestOrcaCliProbe = $Values.selfTestOrcaCliProbe
    writeEvidence = $Values.writeEvidence
    orcaCliIsolation = [ordered]@{
      sanitizedPath = $Values.sanitizedPath
      removedPathEntries = $Values.removedPathEntries
      nodePreloadVariables = @($Values.nodePreloadVariables)
      nodePreloadVariablesRemoved = $removalSummaryMembers.nodePreloadVariablesRemoved
      nodePreloadVariablesPresentAtStart = @($Values.nodePreloadVariablesPresentAtStart)
      gateOk = $Values.gateOk
      gateResults = @($Values.gateResults)
    }
    selfTestGuards = $Values.selfTestGuards
    selfTestGuardFailures = @($Values.selfTestGuardFailures)
    selfTestCallerDecoyTrace = $Values.selfTestCallerDecoyTrace
    webView2Environment = [ordered]@{
      inheritedVariablesRemoved = $removalSummaryMembers.inheritedVariablesRemoved
      userDataFolder = $Values.userDataFolder
      additionalBrowserArguments = $Values.additionalBrowserArguments
      registryPolicyCheckedReadOnly = $Values.registryPolicyCheckedReadOnly
      registryPolicyOk = $Values.registryPolicyOk
      preflightRuns = $Values.preflightRuns
      preflightRemovalLists = [ordered]@{
        first = $Values.firstPreflight
        restart = $Values.restartPreflight
        all = @($Values.preflightHistory)
      }
      syntheticPathCheckOk = $Values.syntheticPathCheckOk
    }
    backendStderrCopied = $Values.backendStderrCopied
    h2WriteReportComplete = $Values.h2WriteReportComplete
    h2RestartReportComplete = $Values.h2RestartReportComplete
    firstCycle = $Values.firstCycle
    restartAppPid = $Values.restartAppPid
    restartEvidenceExit = $Values.restartEvidenceExit
    error = $Values.error
    preexistingRuntimeFolders = @($Values.preexistingRuntimeFolders)
    realConsoleProcessesAtStart = $Values.realConsoleProcessesAtStart
    checks = $Values.checks
    passed = $Values.passed
    failed = $Values.failed
    failedNames = @($Values.failedNames)
  }
  return $summary
}

# True only when ConvertTo-Json emits the named member as an array, so a scalar
# or null member fails instead of silently passing a count check.
function Test-JsonArrayMember {
  param([object]$Object, [string]$Name)
  $json = ConvertTo-Json -InputObject $Object -Compress -Depth 6
  $pattern = '"' + [regex]::Escape($Name) + '":\s*\['
  return ($json -match $pattern)
}

# H1-LISTS: the shipped check and its self-test control share one decision. It
# compares the actual sets (names, not counts), proves the first launch's lists
# are unchanged after the restart preflight, requires the restart entry to be
# separate, and requires both legacy summary members to serialize as arrays.
function Test-PreflightRemovalListsKeptSeparate {
  param(
    [object]$FirstHistory,
    [object]$RestartHistory,
    [object[]]$FirstWebView2Snapshot,
    [object[]]$FirstNodePreloadSnapshot
  )
  $firstWebView2 = Get-RemovalList $FirstHistory 'removedWebView2'
  $firstNodePreload = Get-RemovalList $FirstHistory 'removedNodePreload'
  $expectedFirstWebView2 = Get-RemovalList $FirstHistory 'presentWebView2'
  $expectedFirstNodePreload = Get-RemovalList $FirstHistory 'presentNodePreload'
  $restartWebView2 = Get-RemovalList $RestartHistory 'removedWebView2'
  $restartNodePreload = Get-RemovalList $RestartHistory 'removedNodePreload'
  $structureOk = [bool]$FirstHistory -and [bool]$RestartHistory `
    -and ($FirstHistory.prefix -eq '') -and ($RestartHistory.prefix -eq 'restart-') `
    -and ($FirstHistory.createRuntime -eq $true) -and ($RestartHistory.createRuntime -eq $false)
  $unchanged = (@(Compare-Object -ReferenceObject @($FirstWebView2Snapshot) -DifferenceObject $firstWebView2).Count -eq 0) `
    -and (@(Compare-Object -ReferenceObject @($FirstNodePreloadSnapshot) -DifferenceObject $firstNodePreload).Count -eq 0)
  $firstExpectedOk = (@(Compare-Object -ReferenceObject $expectedFirstWebView2 -DifferenceObject $firstWebView2).Count -eq 0) `
    -and (@(Compare-Object -ReferenceObject $expectedFirstNodePreload -DifferenceObject $firstNodePreload).Count -eq 0)
  # H1-LISTS round 2: the two restart lists are judged independently, so a
  # correct WebView2 set with a wrong (or empty) Node preload set still fails.
  $expectedRestartNodePreload = Get-RemovalList $RestartHistory 'presentNodePreload'
  $expectedRestartWebView2 = Get-RemovalList $RestartHistory 'presentWebView2'
  $restartWebView2Ok = (@(Compare-Object -ReferenceObject $expectedRestartWebView2 -DifferenceObject $restartWebView2).Count -eq 0)
  $restartNodePreloadOk = (@(Compare-Object -ReferenceObject $expectedRestartNodePreload -DifferenceObject $restartNodePreload).Count -eq 0)
  $summaryMembers = New-RemovalSummaryMembers $FirstHistory
  $shapeOk = (Test-JsonArrayMember $summaryMembers 'inheritedVariablesRemoved') `
    -and (Test-JsonArrayMember $summaryMembers 'nodePreloadVariablesRemoved')
  return [pscustomobject]@{
    ok = ($structureOk -and $unchanged -and $firstExpectedOk -and $restartWebView2Ok -and $restartNodePreloadOk -and $shapeOk)
    structureOk = $structureOk
    unchanged = $unchanged
    firstExpectedOk = $firstExpectedOk
    restartWebView2Ok = $restartWebView2Ok
    restartNodePreloadOk = $restartNodePreloadOk
    shapeOk = $shapeOk
    firstWebView2 = $firstWebView2
    firstNodePreload = $firstNodePreload
    restartWebView2 = $restartWebView2
    restartNodePreload = $restartNodePreload
    detail = ("structure={0}; first lists unchanged={1} and match preflight presence={2}; restart WebView2=({3}) matches={4}; restart preload=({5}) matches={6}; json arrays={7}" -f `
      $structureOk, $unchanged, $firstExpectedOk, $(if ($restartWebView2.Count -gt 0) { $restartWebView2 -join ',' } else { 'none' }), $restartWebView2Ok,
      $(if ($restartNodePreload.Count -gt 0) { $restartNodePreload -join ',' } else { 'none' }), $restartNodePreloadOk, $shapeOk)
  }
}

function New-ProbeNonce {
  $bytes = New-Object byte[] 16
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
  return (-join ($bytes | ForEach-Object { $_.ToString('x2') }))
}

# Builds a Node child that starts from this process's environment but without
# any Node preload/loader variable and with PATH replaced by the sanitized value.
function New-SanitizedNodeChildEnvironment([string]$PathValue, [string]$WorkingDirectory) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $NodeExe
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardInput = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
  $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8
  if ($WorkingDirectory) { $psi.WorkingDirectory = $WorkingDirectory }
  $removed = @()
  $keys = @($psi.EnvironmentVariables.Keys)
  foreach ($name in $NodePreloadVariables) {
    foreach ($key in $keys) {
      if ([string]$key -ieq $name) {
        [void]$psi.EnvironmentVariables.Remove([string]$key)
        $removed += $name
        break
      }
    }
  }
  $psi.EnvironmentVariables['PATH'] = $PathValue
  return [pscustomobject]@{ psi = $psi; removed = @($removed) }
}

function Test-JsonObjectValue($Value) {
  return ($null -ne $Value) -and ($Value -is [System.Management.Automation.PSCustomObject])
}

# Strict JSON reading for every result the host consumes. System.Text.Json keeps
# the root kind (an object and a singleton array are different) and exposes every
# member, including a repeated name that ConvertFrom-Json would silently collapse.
function Read-StrictJsonDocument([string]$Text) {
  $options = [System.Text.Json.JsonDocumentOptions]::new()
  $options.AllowTrailingCommas = $false
  $options.CommentHandling = [System.Text.Json.JsonCommentHandling]::Disallow
  return [System.Text.Json.JsonDocument]::Parse($Text, $options)
}

# Collects the JSON path of every member name that appears more than once in the
# same object. JSON member names are case-sensitive, so "ok" and "OK" are
# different names; an exact repeat is the ambiguity that is rejected.
function Add-DuplicateJsonMemberNames([System.Text.Json.JsonElement]$Element, [string]$Path, [System.Collections.Generic.List[string]]$Found) {
  if ($Element.ValueKind -eq [System.Text.Json.JsonValueKind]::Object) {
    $seen = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::Ordinal)
    foreach ($property in $Element.EnumerateObject()) {
      if (-not $seen.Add($property.Name)) { $Found.Add(('{0}.{1}' -f $Path, $property.Name)) }
      Add-DuplicateJsonMemberNames $property.Value ('{0}.{1}' -f $Path, $property.Name) $Found
    }
  } elseif ($Element.ValueKind -eq [System.Text.Json.JsonValueKind]::Array) {
    $index = 0
    foreach ($item in $Element.EnumerateArray()) {
      Add-DuplicateJsonMemberNames $item ('{0}[{1}]' -f $Path, $index) $Found
      $index++
    }
  }
}

# Returns the parsed object only when the text is exactly one JSON object with no
# duplicate member name; a root array, a number, a string or an ambiguous object
# returns $null. Used for the probe's output and the diagnostic lock file.
function ConvertFrom-StrictJsonObject([string]$Text) {
  $document = $null
  try {
    $document = Read-StrictJsonDocument $Text
    $root = $document.RootElement
    if ($root.ValueKind -ne [System.Text.Json.JsonValueKind]::Object) { return $null }
    $duplicates = [System.Collections.Generic.List[string]]::new()
    Add-DuplicateJsonMemberNames $root '$' $duplicates
    if ($duplicates.Count -gt 0) { return $null }
    return (ConvertFrom-Json -InputObject $Text -ErrorAction Stop)
  } catch {
    return $null
  } finally {
    if ($document) { $document.Dispose() }
  }
}

# PowerShell 7.7/.NET leaves an empty process-environment entry when the .NET
# setter is called with $null, so removal goes through Env: and is verified.
function Set-ProcessEnvironmentVariable([string]$Name, $Value) {
  if ($null -eq $Value) {
    Remove-Item -LiteralPath ('Env:' + $Name) -ErrorAction SilentlyContinue
  } else {
    Set-Item -LiteralPath ('Env:' + $Name) -Value ([string]$Value) -ErrorAction Stop
  }
}

# ---------------------------------------------------------------------------
# H2 env fix: WebView2 environment isolation.
# WebView2 honours several WEBVIEW2_* variables, including
# WEBVIEW2_USER_DATA_FOLDER and WEBVIEW2_BROWSER_EXECUTABLE_FOLDER. If the
# caller's shell carries one that points at the owner's profile, WebView2 reads
# that folder during startup, before any of this host's profile checks can run.
# So every inherited WEBVIEW2_* variable is removed and only the two values the
# host needs are set: a user data folder inside the synthetic runtime and the
# loopback debugging port argument.
# ---------------------------------------------------------------------------
function Get-WebView2EnvironmentNames {
  $names = @()
  foreach ($name in @([Environment]::GetEnvironmentVariables('Process').Keys)) {
    $text = [string]$name
    if ($text.ToUpperInvariant().StartsWith('WEBVIEW2_')) { $names += $text }
  }
  return @($names | Sort-Object)
}

function Clear-WebView2Environment {
  $removed = @()
  foreach ($name in (Get-WebView2EnvironmentNames)) {
    Set-ProcessEnvironmentVariable $name $null
    $removed += $name
  }
  return @($removed)
}

function Set-WebView2TestEnvironment([string]$UserDataFolder, [int]$DebugPort) {
  Set-ProcessEnvironmentVariable 'WEBVIEW2_USER_DATA_FOLDER' $UserDataFolder
  Set-ProcessEnvironmentVariable 'WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS' ("--remote-debugging-port=$DebugPort")
}

function Restore-WebView2Environment {
  [void](Clear-WebView2Environment)
  foreach ($name in @($script:SavedWebView2Variables.Keys)) {
    Set-ProcessEnvironmentVariable ([string]$name) $script:SavedWebView2Variables[$name]
  }
}

# Read-only registry policy probe. WebView2 group policy stores a value per app
# (value name '*' means every app) under these keys in HKCU and HKLM. Nothing
# here writes to the registry.
function Get-WebView2PolicyEntries {
  $entries = @()
  foreach ($base in @('HKCU:\Software\Policies\Microsoft\Edge\WebView2', 'HKLM:\SOFTWARE\Policies\Microsoft\Edge\WebView2')) {
    foreach ($kind in @('UserDataFolder', 'BrowserExecutableFolder', 'AdditionalBrowserArguments')) {
      $keyPath = Join-Path $base $kind
      try {
        if (-not (Test-Path -LiteralPath $keyPath)) { continue }
        $item = Get-ItemProperty -LiteralPath $keyPath -ErrorAction Stop
        if (-not $item) { throw 'the policy key could not be read' }
        foreach ($property in $item.PSObject.Properties) {
          if ($property.Name -like 'PS*') { continue }
          $entries += [pscustomobject]@{
            key = $keyPath; kind = $kind; name = [string]$property.Name
            value = [string]$property.Value; unreadable = $false
          }
        }
      } catch {
        $entries += [pscustomobject]@{
          key = $keyPath; kind = $kind; name = '<unreadable>'
          value = $_.Exception.Message; unreadable = $true
        }
      }
    }
  }
  return @($entries)
}

# Decides whether a policy entry applies to this test app. A 'UserDataFolder' or
# 'BrowserExecutableFolder' override that applies (the '*' value or an Orca app
# name) makes the run stop before launch. An unreadable policy key fails closed.
# The value data (which can name an owner folder) is never recorded.
function Test-WebView2Policy($Entries) {
  $applies = @()
  $reasons = @()
  $other = @()
  foreach ($entry in @($Entries)) {
    if (-not $entry) { continue }
    if ($entry.unreadable) {
      $reasons += ("the WebView2 policy key could not be read: {0}" -f $entry.key)
      continue
    }
    $name = [string]$entry.name
    # The per-app selector is the registry value name (an executable name or
    # '*'), never the value data; a folder path can contain "orca" by accident.
    $mentionsOrca = ($name -match '(?i)orca')
    $isFolderOverride = ($entry.kind -eq 'UserDataFolder') -or ($entry.kind -eq 'BrowserExecutableFolder')
    if ($isFolderOverride -and (($name -eq '*') -or $mentionsOrca)) {
      $applies += ('{0} value name "{1}"' -f $entry.kind, $name)
    } elseif (-not $isFolderOverride -and (($name -eq '*') -or $mentionsOrca)) {
      $other += ('{0} value name "{1}"' -f $entry.kind, $name)
    }
  }
  if ($applies.Count -gt 0) {
    $reasons += ('a WebView2 folder policy override applies to this app: ' + ($applies -join '; '))
  }
  return [pscustomobject]@{
    ok = ($reasons.Count -eq 0)
    applies = @($applies)
    otherApplies = @($other)
    reasons = @($reasons)
    detail = ("policy keys checked read-only in HKCU and HKLM; folder overrides for this app={0}; other overrides={1}{2}" -f
      $(if ($applies.Count -gt 0) { $applies -join ',' } else { 'none' }),
      $(if ($other.Count -gt 0) { $other -join ',' } else { 'none' }),
      $(if ($reasons.Count -gt 0) { '; ' + ($reasons -join '; ') } else { '' }))
  }
}

# Builds the list of resolved path variables that must stay inside the synthetic
# runtime. 'set' must be a value, 'optional' may be empty, 'unset' must be empty.
function Get-SyntheticPathEntries {
  $entries = @()
  foreach ($name in @('DATA_DIR', 'ORCA_CONSOLE_DATA_DIR', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'TEMP', 'TMP', 'HOME', 'WEBVIEW2_USER_DATA_FOLDER')) {
    $entries += [pscustomobject]@{ name = $name; value = [Environment]::GetEnvironmentVariable($name, 'Process'); must = 'set' }
  }
  $homeDrive = [string][Environment]::GetEnvironmentVariable('HOMEDRIVE', 'Process')
  $homePath = [string][Environment]::GetEnvironmentVariable('HOMEPATH', 'Process')
  $entries += [pscustomobject]@{ name = 'HOMEDRIVE+HOMEPATH'; value = ($homeDrive + $homePath); must = 'set' }
  foreach ($name in @('TMPDIR', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME')) {
    $entries += [pscustomobject]@{ name = $name; value = [Environment]::GetEnvironmentVariable($name, 'Process'); must = 'optional' }
  }
  foreach ($name in @('WEBVIEW2_BROWSER_EXECUTABLE_FOLDER', 'ORCA_CONSOLE_ALLOWED_READ_ROOTS')) {
    $entries += [pscustomobject]@{ name = $name; value = [Environment]::GetEnvironmentVariable($name, 'Process'); must = 'unset' }
  }
  return @($entries)
}

# Fails when a resolved path is outside the synthetic runtime. Runs before the
# first app/backend/WebView2 child starts, and again before the restart app.
function Test-SyntheticRuntimePaths([string]$Root, $Entries) {
  $violations = @()
  $resolved = @()
  foreach ($entry in @($Entries)) {
    if (-not $entry) { continue }
    $value = [string]$entry.value
    if ([string]::IsNullOrWhiteSpace($value)) {
      if ($entry.must -eq 'set') { $violations += ("{0} is not set" -f $entry.name) }
      continue
    }
    if ($entry.must -eq 'unset') {
      $violations += ("{0} must be unset but is set" -f $entry.name)
      continue
    }
    try {
      $full = [System.IO.Path]::GetFullPath($value)
    } catch {
      $violations += ("{0} is not a valid path: {1}" -f $entry.name, $value)
      continue
    }
    $resolved += [pscustomobject]@{ name = $entry.name; path = $full }
    if (-not (Test-PathUnder $full $Root)) {
      $violations += ("{0} resolves outside the synthetic runtime: {1}" -f $entry.name, $full)
    }
  }
  $detail = ("{0} path variable(s) checked against {1}; violations={2}" -f $resolved.Count, $Root, $violations.Count)
  if ($violations.Count -gt 0) { $detail += ('; ' + ($violations -join '; ')) }
  return [pscustomobject]@{ ok = ($violations.Count -eq 0); violations = @($violations); resolved = @($resolved); detail = $detail }
}

# ---------------------------------------------------------------------------
# H2 review follow-up: one shared preflight.
# Every mode - the normal launch, the restart, -SelfTestOrcaCliProbe and
# -SelfTestGuards - calls this before its first child. It creates this run's
# runtime folder, removes every inherited WEBVIEW2_* and Node preload variable,
# sets the synthetic path environment, runs the read-only registry policy probe
# and the resolved-path check, and throws on any failed clearance or path check,
# so no child can start from a broken environment. The self-tests use the same
# function; a bad environment they want to exercise is built afterwards from
# decoy values only (the Simulate* knobs below, which callers use only after a
# real preflight).
# ---------------------------------------------------------------------------
function Invoke-HostPreflight {
  param(
    [string]$Prefix = '',
    [switch]$CreateRuntime,
    [string]$PathCheckName = 'synthetic-runtime-paths-before-first-child',
    [string]$NodeCheckName = 'node-preload-environment-cleared',
    [string]$PolicyEvidenceName = 'webview2-policy.json',
    [string]$PathEvidenceName = 'synthetic-runtime-paths.json',
    [switch]$SkipChecks,
    [switch]$NoThrow,
    [string]$SimulateUnexpectedWebView2Variable = '',
    [string]$SimulateOutsideRuntimePathValue = ''
  )
  $script:PreflightRuns++
  $failures = @()
  $presentWebView2 = @(Get-WebView2EnvironmentNames)
  $presentNodePreload = @($NodePreloadVariables | Where-Object { $null -ne [Environment]::GetEnvironmentVariable($_, 'Process') })
  if ($CreateRuntime) {
    # Exclusive create: CreateDirectory fails if the leaf already exists, so there is
    # no check-then-create window in which another run's folder could be reused.
    if (-not [H1JobApi]::CreateDirectoryExclusive($Runtime)) {
      throw "this run's runtime folder already exists ($Runtime); refusing to reuse, write to or delete it"
    }
    $script:RuntimeCreated = $true
    New-Item -ItemType Directory -Path $DataDir, (Join-Path $DataDir 'profiles'), (Join-Path $DataDir 'logs'), (Join-Path $Fixtures 'readings'), $HomeDir | Out-Null
    # Pre-create the synthetic backend stderr log with a provenance marker so the
    # evidence copy is exercised on every run, including a healthy one where the
    # backend writes no stderr. The shell appends its own lines below this marker.
    Set-Content -LiteralPath (Join-Path $DataDir 'logs\backend-stderr.log') -Encoding utf8 `
      -Value '[test-host] synthetic backend-stderr.log created by tools/h1-test-host.ps1; any backend stderr lines follow below this marker.'
    New-Item -ItemType Directory -Force -Path `
      (Join-Path $HomeDir '.orca'), `
      (Join-Path $HomeDir 'AppData\Local\Temp'), `
      (Join-Path $HomeDir 'AppData\Roaming'), `
      (Join-Path $HomeDir '.local\share'), `
      (Join-Path $HomeDir '.config'), `
      (Join-Path $HomeDir '.cache') | Out-Null
    Log "this run's runtime folder (created exclusively): $Runtime"
  }

  # 1. Clear every inherited WebView2 name and every Node preload/loader name
  #    before anything else, so nothing below can inherit one.
  $script:RemovedWebView2Variables = @(Clear-WebView2Environment)
  $script:RemovedNodePreloadVariables = @(Clear-NodePreloadEnvironment)
  # H1-LISTS: keep this run's own lists; later preflights (restart, self-test
  # controls) must not replace the first run's evidence in the summary.
  $script:PreflightHistory += [ordered]@{
    prefix = $Prefix
    createRuntime = [bool]$CreateRuntime
    presentWebView2 = @($presentWebView2)
    presentNodePreload = @($presentNodePreload)
    removedWebView2 = @($script:RemovedWebView2Variables)
    removedNodePreload = @($script:RemovedNodePreloadVariables)
  }

  # 2. Synthetic path/home/temp environment for the app, backend and drivers.
  $env:USERPROFILE = $HomeDir
  $env:LOCALAPPDATA = Join-Path $HomeDir 'AppData\Local'
  $env:APPDATA = Join-Path $HomeDir 'AppData\Roaming'
  $env:TEMP = Join-Path $HomeDir 'AppData\Local\Temp'
  $env:TMP = $env:TEMP
  $env:HOME = $HomeDir
  $homeRoot = [System.IO.Path]::GetPathRoot($HomeDir)
  $env:HOMEDRIVE = $homeRoot.TrimEnd('\')
  $env:HOMEPATH = $HomeDir.Substring($homeRoot.Length - 1)
  # These choose a cache/config/temp root on non-Windows Node; on Windows the
  # app does not read them, so they are cleared rather than left inherited.
  foreach ($name in @('TMPDIR', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME')) {
    Set-ProcessEnvironmentVariable $name $null
  }
  if (-not $env:CARGO_HOME) { $env:CARGO_HOME = Join-Path $RealUserProfile '.cargo' }
  if (-not $env:RUSTUP_HOME) { $env:RUSTUP_HOME = Join-Path $RealUserProfile '.rustup' }
  $env:DATA_DIR = $DataDir
  $env:ORCA_CONSOLE_DATA_DIR = $DataDir
  $env:ORCA_CONSOLE_REMOTE_ACCESS = 'fake'
  $env:ORCA_CONSOLE_DESKTOP_DEV = '1'
  # An inherited allowlist must never widen the server's read roots during the test.
  Set-ProcessEnvironmentVariable 'ORCA_CONSOLE_ALLOWED_READ_ROOTS' $null
  if ($SavedAllowedReadRoots) { Log 'cleared inherited ORCA_CONSOLE_ALLOWED_READ_ROOTS for this run' }

  # 3. Set only the two WebView2 values this host needs.
  Set-WebView2TestEnvironment $WebViewData $CdpPort
  # Test seam used only by a self-test after the real preflight: one decoy
  # variable survives the clearance above so the refusal below can be proven on
  # this same code path. It is named and valued as a decoy, never with a real
  # folder.
  if ($SimulateUnexpectedWebView2Variable) {
    Set-ProcessEnvironmentVariable $SimulateUnexpectedWebView2Variable (Join-Path $Runtime 'selftest-decoy-uncleared')
  }

  # 4. Read-only registry policy probe. Only now is it true that the probe ran.
  $script:RegistryPolicyProbeRan = $true
  $policyEntries = @(Get-WebView2PolicyEntries)
  $policy = Test-WebView2Policy $policyEntries
  $script:LastWebView2Policy = $policy
  $policyEvidence = @($policyEntries | ForEach-Object {
      [ordered]@{ key = $_.key; kind = $_.kind; name = $_.name; unreadable = $_.unreadable }
    })
  ConvertTo-Json -InputObject $policyEvidence -Depth 4 | Set-Content -Encoding utf8 (Join-Path $EvidenceDir $PolicyEvidenceName)

  # 5. Clearance and resolved-path checks.
  $webViewLeft = @(Get-WebView2EnvironmentNames | Where-Object { $_ -notin @('WEBVIEW2_USER_DATA_FOLDER', 'WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS') })
  $webViewArgs = [string][Environment]::GetEnvironmentVariable('WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS', 'Process')
  $preloadStillPresent = @($NodePreloadVariables | Where-Object { $null -ne [Environment]::GetEnvironmentVariable($_, 'Process') })
  $pathEntries = @(Get-SyntheticPathEntries)
  if ($SimulateOutsideRuntimePathValue) {
    $pathEntries += [pscustomobject]@{ name = 'SELFTEST_DECOY_PATH'; value = $SimulateOutsideRuntimePathValue; must = 'set' }
  }
  $pathCheck = Test-SyntheticRuntimePaths $Runtime $pathEntries
  $script:syntheticPathCheck = $pathCheck
  $pathCheck.resolved | ConvertTo-Json -Depth 4 | Set-Content -Encoding utf8 (Join-Path $EvidenceDir $PathEvidenceName)

  if (-not $SkipChecks) {
    Check ($Prefix + 'webview2-inherited-variables-cleared') ($webViewLeft.Count -eq 0) `
      ("removed inherited: {0}; only test values remain: WEBVIEW2_USER_DATA_FOLDER={1}, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS={2}; unexpected: {3}" -f
        $(if ($script:RemovedWebView2Variables.Count -gt 0) { $script:RemovedWebView2Variables -join ',' } else { 'none' }),
        $env:WEBVIEW2_USER_DATA_FOLDER, $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS,
        $(if ($webViewLeft.Count -gt 0) { $webViewLeft -join ',' } else { 'none' }))
    Check ($Prefix + 'webview2-additional-arguments-only-debug-port') ($webViewArgs -ceq ("--remote-debugging-port=$CdpPort")) `
      ("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS='{0}'" -f $webViewArgs)
    Check ($Prefix + 'webview2-registry-policy-read-only') $policy.ok `
      ("{0}; entries={1}" -f $policy.detail, $(if ($policyEntries.Count -gt 0) { (@($policyEntries | ForEach-Object { '{0}/{1}' -f $_.kind, $_.name }) -join ',') } else { 'none' }))
    Check $PathCheckName $pathCheck.ok $pathCheck.detail
    Check $NodeCheckName ($preloadStillPresent.Count -eq 0) `
      ("removed from the test environment: {0}; still present: {1}" -f
        $(if ($script:RemovedNodePreloadVariables.Count -gt 0) { $script:RemovedNodePreloadVariables -join ',' } else { 'none' }),
        $(if ($preloadStillPresent.Count -gt 0) { $preloadStillPresent -join ',' } else { 'none' }))
  }

  if ($webViewLeft.Count -gt 0) { $failures += ('unexpected inherited WebView2 variable(s) remain: ' + ($webViewLeft -join ',')) }
  if ($webViewArgs -cne ("--remote-debugging-port=$CdpPort")) { $failures += ("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS is not the single debug-port argument: '{0}'" -f $webViewArgs) }
  if ($preloadStillPresent.Count -gt 0) { $failures += ('Node preload/loader variable(s) remain: ' + ($preloadStillPresent -join ',')) }
  if (-not $policy.ok) { $failures += ('registry policy: ' + ($policy.reasons -join '; ')) }
  if (-not $pathCheck.ok) { $failures += ('resolved path: ' + ($pathCheck.violations -join '; ')) }
  $ok = ($failures.Count -eq 0)
  if (-not $ok -and -not $NoThrow) {
    throw ('shared preflight failed; refusing to start any child: ' + ($failures -join '; '))
  }
  return [pscustomobject]@{
    ok = $ok
    failures = @($failures)
    removedWebView2 = @($script:RemovedWebView2Variables)
    removedNodePreload = @($script:RemovedNodePreloadVariables)
    policy = $policy
    pathCheck = $pathCheck
    additionalBrowserArguments = $webViewArgs
    webView2Left = @($webViewLeft)
  }
}

# Control used by both self-test modes: an inherited WEBVIEW2_USER_DATA_FOLDER
# that points at a decoy must have been removed by the shared preflight, and the
# value that remains must be this run's synthetic profile. The self-tests also
# pass deliberately broken inputs to prove the control can fail.
function Test-InheritedWebView2DecoyCleared([string]$DecoyPath, [string[]]$Removed, [string]$ExpectedUserData) {
  $current = [string][Environment]::GetEnvironmentVariable('WEBVIEW2_USER_DATA_FOLDER', 'Process')
  $removalReported = (@($Removed) -contains 'WEBVIEW2_USER_DATA_FOLDER')
  $reasons = @()
  if ([string]::IsNullOrWhiteSpace($DecoyPath)) { $reasons += 'the decoy value is empty' }
  if (-not $removalReported) { $reasons += 'the preflight did not report removing WEBVIEW2_USER_DATA_FOLDER' }
  if ([string]::IsNullOrWhiteSpace($ExpectedUserData)) { $reasons += 'the expected synthetic profile is empty' }
  elseif ($current -cne $ExpectedUserData) { $reasons += ("WEBVIEW2_USER_DATA_FOLDER is '{0}', not this run's synthetic profile" -f $current) }
  $leaks = @()
  foreach ($name in @([Environment]::GetEnvironmentVariables('Process').Keys)) {
    $text = [string]$name
    if (-not $text.ToUpperInvariant().StartsWith('WEBVIEW2_')) { continue }
    $value = [string][Environment]::GetEnvironmentVariable($text, 'Process')
    if ($value -and $DecoyPath -and $value.IndexOf($DecoyPath, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) { $leaks += $text }
  }
  if ($leaks.Count -gt 0) { $reasons += ('decoy value still inherited: ' + ($leaks -join ',')) }
  $detail = ("decoy={0}; removal-reported={1}; userData={2}; remaining-decoy={3}" -f
    $DecoyPath, $removalReported, $current, $(if ($leaks.Count -gt 0) { $leaks -join ',' } else { 'none' }))
  if ($reasons.Count -gt 0) { $detail += ('; ' + ($reasons -join '; ')) }
  return [pscustomobject]@{ ok = ($reasons.Count -eq 0); reasons = @($reasons); detail = $detail }
}

# Copies the synthetic backend stderr log into the evidence folder before the
# runtime folder is removed. The shell drains Node stderr into
# DATA_DIR/logs/backend-stderr.log; a healthy run may never write a line, so the
# result records presence, size and whether the copy happened.
function Copy-BackendStderrEvidence([string]$SourceDataDir, [string]$DestinationDir) {
  $source = Join-Path $SourceDataDir 'logs\backend-stderr.log'
  $destination = Join-Path $DestinationDir 'backend-stderr.log'
  if (-not (Test-Path -LiteralPath $source)) {
    return [pscustomobject]@{ present = $false; copied = $false; bytes = $null; path = $destination; error = $null }
  }
  $bytes = $null
  try { $bytes = (Get-Item -LiteralPath $source -ErrorAction Stop).Length } catch { }
  try {
    Copy-Item -LiteralPath $source -Destination $destination -Force -ErrorAction Stop
    return [pscustomobject]@{ present = $true; copied = (Test-Path -LiteralPath $destination); bytes = $bytes; path = $destination; error = $null }
  } catch {
    return [pscustomobject]@{ present = $true; copied = $false; bytes = $bytes; path = $destination; error = $_.Exception.Message }
  }
}

function Describe-JsonValue($Value) {
  if ($null -eq $Value) { return 'null' }
  if ($Value -is [bool]) { return ('boolean ' + ([string]$Value).ToLowerInvariant()) }
  if ($Value -is [string]) { return ('string "' + $Value + '"') }
  if ($Value -is [array]) { return ('array[{0}]' -f $Value.Count) }
  if (Test-JsonObjectValue $Value) { return 'object' }
  if (($Value -is [int]) -or ($Value -is [long]) -or ($Value -is [double]) -or ($Value -is [decimal])) { return ('number ' + [string]$Value) }
  return $Value.GetType().Name
}

# Runs the probe in a child whose environment cannot preload code, with a fresh
# random nonce written to stdin. The caller's PATH is what the probe's
# execFile('orca') lookup sees, so a reachable CLI still answers reachable=true.
# -SimulateInheritedNodeEnvironment exists only for the self-test controls: it
# re-adds the caller's preload variables to show they cannot satisfy the gate.
function Invoke-OrcaCliProbe([string]$PathValue, [string]$WorkingDirectory, [switch]$SimulateInheritedNodeEnvironment) {
  $nonce = New-ProbeNonce
  $child = New-SanitizedNodeChildEnvironment $PathValue $WorkingDirectory
  $psi = $child.psi
  $psi.Arguments = '"' + $OrcaProbeScript + '" orca'
  if ($SimulateInheritedNodeEnvironment) {
    foreach ($name in $NodePreloadVariables) {
      $value = [Environment]::GetEnvironmentVariable($name, 'Process')
      if ($null -ne $value) { $psi.EnvironmentVariables[$name] = $value }
    }
  }
  $process = New-Object System.Diagnostics.Process
  $process.StartInfo = $psi
  $exit = $null
  $stdout = ''
  $stderrText = ''
  $startError = $null
  $timedOut = $false
  try {
    [void]$process.Start()
    try {
      $process.StandardInput.WriteLine($nonce)
      $process.StandardInput.Close()
    } catch {
      # A preload may have exited before the probe read stdin; the output still
      # decides, and it will not carry this nonce.
    }
    if (-not $process.WaitForExit(30000)) {
      $timedOut = $true
      try { $process.Kill() } catch { }
      [void]$process.WaitForExit(5000)
    } else {
      $exit = $process.ExitCode
    }
    $stdout = $process.StandardOutput.ReadToEnd()
    $stderrText = $process.StandardError.ReadToEnd()
  } catch {
    $startError = $_.Exception.Message
  } finally {
    try { $process.Dispose() } catch { }
  }
  # A probe result must be exactly one JSON object. Any other JSON value on any
  # line (a preload's canned object, an array, a number) does not count.
  $lines = @(($stdout -split '\r?\n') | Where-Object { $_.Trim().Length -gt 0 })
  $objects = @()
  foreach ($line in $lines) {
    # A result line must be exactly one JSON object with unambiguous member
    # names; a singleton array, a number or a text line is skipped, and a
    # repeated member name is not accepted as a result.
    $value = ConvertFrom-StrictJsonObject $line
    if (Test-JsonObjectValue $value) { $objects += $value }
  }
  $parsed = if ($objects.Count -eq 1) { $objects[0] } else { $null }
  $nonceOccurrences = 0
  if ($nonce) { $nonceOccurrences = @([regex]::Matches($stdout, [regex]::Escape($nonce))).Count }
  return [pscustomobject]@{
    exit = $exit
    timedOut = $timedOut
    parsed = $parsed
    objectCount = $objects.Count
    nonce = $nonce
    nonceOccurrences = $nonceOccurrences
    raw = (($lines | ForEach-Object { [string]$_ }) -join ' | ')
    stderr = $stderrText
    startError = $startError
    removedEnvironment = @($child.removed)
    directory = $WorkingDirectory
  }
}

# Fails closed: only exit 0 plus exactly one JSON object produced by the probe
# itself (it echoes the fresh nonce the host issued on stdin) with an explicit
# ENOENT proves that nothing was started. A null/malformed result, a timeout, a
# preload's canned result, a probe that did not run at all, or any other error
# code is not evidence of unreachability.
function Test-OrcaProbeResult($Probe) {
  $reasons = @()
  if ($null -eq $Probe) {
    return [pscustomobject]@{ ok = $false; reasons = @('probe produced no result object') }
  }
  if ($null -ne $Probe.startError) { $reasons += ("the probe process could not be started: {0}" -f $Probe.startError) }
  if ($Probe.timedOut) { $reasons += 'the probe did not finish within its timeout' }
  if ($null -eq $Probe.exit) { $reasons += 'the probe did not exit (no exit status)' }
  elseif ($Probe.exit -ne 0) { $reasons += ("probe exit {0} (expected 0)" -f $Probe.exit) }
  if ([string]::IsNullOrWhiteSpace([string]$Probe.nonce)) { $reasons += 'the host issued no nonce challenge' }
  if ($Probe.objectCount -ne 1) {
    $reasons += ("probe output carried {0} JSON object result(s) (expected exactly 1)" -f $Probe.objectCount)
  } else {
    $parsed = $Probe.parsed
    $properties = @($parsed.PSObject.Properties.Name)
    if ($properties -notcontains 'probe') { $reasons += 'result has no probe marker field' }
    elseif (($parsed.probe -isnot [string]) -or ($parsed.probe -cne 'h1-orca-cli-probe')) {
      $reasons += ("probe={0} (expected the h1-orca-cli-probe marker)" -f (Describe-JsonValue $parsed.probe))
    }
    if ($properties -notcontains 'nonce') { $reasons += 'result has no nonce field (it was not produced by the probe)' }
    elseif (($parsed.nonce -isnot [string]) -or ($parsed.nonce -cne [string]$Probe.nonce)) {
      $reasons += 'result nonce does not match the challenge (it was not produced by the probe)'
    }
    if ($properties -notcontains 'nodeOptionsPresent') {
      $reasons += 'result has no nodeOptionsPresent field'
    } elseif (($parsed.nodeOptionsPresent -isnot [bool]) -or ($parsed.nodeOptionsPresent -ne $false)) {
      $reasons += 'the probe ran with NODE_OPTIONS present; the caller preload environment reached it'
    }
    if ($properties -notcontains 'reachable') { $reasons += 'result has no reachable field' }
    elseif (($parsed.reachable -isnot [bool]) -or ($parsed.reachable -ne $false)) { $reasons += ("reachable={0} (expected boolean false)" -f (Describe-JsonValue $parsed.reachable)) }
    if ($properties -notcontains 'code') { $reasons += 'result has no code field' }
    elseif (($parsed.code -isnot [string]) -or ($parsed.code -cne 'ENOENT')) { $reasons += ("code={0} (expected ENOENT)" -f (Describe-JsonValue $parsed.code)) }
    if ($properties -notcontains 'message') { $reasons += 'result has no message field' }
    elseif (($parsed.message -isnot [string]) -or ([string]::IsNullOrWhiteSpace([string]$parsed.message))) { $reasons += 'result has an empty message field' }
  }
  if ($Probe.nonceOccurrences -ne 1) {
    $reasons += ("the challenge nonce appears {0} time(s) in the probe output (expected exactly 1)" -f $Probe.nonceOccurrences)
  }
  return [pscustomobject]@{ ok = ($reasons.Count -eq 0); reasons = @($reasons) }
}

function Invoke-OrcaCliGate([string]$PathValue, [string[]]$WorkingDirectories, [switch]$SimulateInheritedNodeEnvironment) {
  $results = @()
  $reasons = @()
  foreach ($directory in $WorkingDirectories) {
    $probe = Invoke-OrcaCliProbe $PathValue $directory -SimulateInheritedNodeEnvironment:$SimulateInheritedNodeEnvironment
    $verdict = Test-OrcaProbeResult $probe
    $results += [pscustomobject]@{ directory = $directory; probe = $probe; verdict = $verdict }
    if (-not $verdict.ok) { $reasons += ("{0}: {1}" -f $directory, ($verdict.reasons -join '; ')) }
  }
  if ($WorkingDirectories.Count -lt 2) {
    $reasons += 'the gate must run from both the caller and the backend working directory'
  }
  return [pscustomobject]@{ ok = ($reasons.Count -eq 0); results = @($results); reasons = @($reasons) }
}

function Format-OrcaGate($Gate) {
  return (@($Gate.results | ForEach-Object {
        $nonceState = 'unproven'
        if ($_.probe.parsed -and ($_.probe.nonceOccurrences -eq 1) -and ($_.probe.parsed.nonce -ceq $_.probe.nonce)) { $nonceState = 'matched' }
        '{0}: exit={1}; reachable={2}; code={3}; nonce={4}; raw={5}' -f $_.directory, $_.probe.exit,
          $(if ($_.probe.parsed) { [string]$_.probe.parsed.reachable } else { 'null' }),
          $(if ($_.probe.parsed) { [string]$_.probe.parsed.code } else { 'null' }),
          $nonceState,
          $_.probe.raw
      }) -join ' || ')
}

# The CDP listener must belong to a WebView2 process whose command line carries
# this run's synthetic profile, and must listen on loopback only. Used before any
# input in cycle one and again before attaching after the restart.
function Test-CdpListenerOwnership([int]$LocalPort, [string]$ProfilePath, [int]$WaitSeconds = 30) {
  $ready = Wait-Url "http://127.0.0.1:$LocalPort/json/version" $WaitSeconds
  $webviewProcesses = @(Get-CimInstance Win32_Process | Where-Object {
      $_.Name -eq 'msedgewebview2.exe' -and $_.CommandLine -and $_.CommandLine.IndexOf($ProfilePath, [System.StringComparison]::OrdinalIgnoreCase) -ge 0
    })
  $webviewPids = @($webviewProcesses | ForEach-Object { [int]$_.ProcessId })
  $listeners = @(Get-ListeningPids $LocalPort)
  $owners = @($listeners | Select-Object -ExpandProperty OwningProcess -Unique)
  $addresses = @($listeners | Select-Object -ExpandProperty LocalAddress -Unique)
  $owned = ($owners.Count -gt 0) -and (@($owners | Where-Object { $webviewPids -notcontains [int]$_ }).Count -eq 0)
  $loopback = ($addresses.Count -gt 0) -and (@($addresses | Where-Object { $_ -notin @('127.0.0.1', '::1') }).Count -eq 0)
  return [pscustomobject]@{
    ready = $ready; webviewProcesses = $webviewProcesses; webviewPids = $webviewPids
    owners = $owners; addresses = $addresses; owned = $owned; loopback = $loopback
    ok = ($ready -and $owned -and $loopback)
  }
}


# Stops one host cycle: graceful WM_QUIT through verified kernel identities,
# TerminateJobObject as the backstop, then proves the job is empty. Only job
# members are ever signalled. The suffix keeps a two-cycle summary readable.
function Stop-HostCycle([IntPtr]$Job, [IntPtr]$Cargo, [string]$Suffix) {
  $state = [ordered]@{ graceful = $false; detail = ''; active = -1; pids = @(); closed = $false }
  if ($Job -eq [IntPtr]::Zero) {
    $state.active = 0
    Check ('graceful-quit-posted' + $Suffix) $true 'no job object was created; nothing was signalled'
    Check ('job-empty-after-cleanup' + $Suffix) $true 'no job object was created; nothing was launched'
    return $state
  }
  $active = [H1JobApi]::GetActiveProcessCount($Job)
  Log ("job has $active live process(es) at cleanup start" + $Suffix)
  if ($active -gt 0) {
    $detail = ''
    $posted = [H1JobApi]::TryPostGracefulQuit($Job, [ref]$detail)
    $state.graceful = $posted
    $state.detail = $detail
    Check ('graceful-quit-posted' + $Suffix) $posted $detail
    Log $detail
    if ($posted) {
      $deadline = (Get-Date).AddSeconds(15)
      while ((Get-Date) -lt $deadline) {
        if ([H1JobApi]::GetActiveProcessCount($Job) -eq 0) { break }
        Start-Sleep -Milliseconds 200
      }
    }
    $afterGrace = [H1JobApi]::GetActiveProcessCount($Job)
    if ($afterGrace -gt 0) {
      Log ("job still has $afterGrace live process(es) after the graceful attempt; terminating that job only" + $Suffix)
      [void][H1JobApi]::TerminateJob($Job, 1)
      $deadline = (Get-Date).AddSeconds(15)
      while ((Get-Date) -lt $deadline -and [H1JobApi]::GetActiveProcessCount($Job) -gt 0) { Start-Sleep -Milliseconds 200 }
    }
  } else {
    Check ('graceful-quit-posted' + $Suffix) $true 'the job was already empty; nothing was signalled'
  }
  $state.active = [H1JobApi]::GetActiveProcessCount($Job)
  $state.pids = @([H1JobApi]::GetProcessIds($Job))
  Check ('job-empty-after-cleanup' + $Suffix) ($state.active -eq 0) ("live job processes after cleanup: {0}; pids={1}" -f $state.active, ($state.pids -join ','))
  # Closing the handle is the last backstop: kill-on-close cannot leave a member.
  [H1JobApi]::CloseJob($Job)
  $state.closed = $true
  Start-Sleep -Seconds 2
  if ($Cargo -and $Cargo -ne [IntPtr]::Zero) { [H1JobApi]::CloseProcess($Cargo) }
  return $state
}

$H2WriteChecks = @(
  'oabc-has-no-profile-write-controls',
  'oabc-save-is-disabled-preview-only',
  'editor-opens-synthetic-profile',
  'save-writes-profile-file',
  'save-request-succeeded',
  'activate-writes-active-file',
  'new-profile-created-on-disk',
  'delete-profile-dir-and-active-file-present',
  'delete-removes-created-file',
  'delete-original-profile-remains',
  'external-write-bumps-revision',
  'stale-save-answers-409',
  'conflict-shows-comparison',
  'conflict-offers-keep-at-comparison',
  'keep-retains-the-draft',
  'reviewed-write-replaces-the-newer-revision',
  'selection-unchanged-after-reviewed-write'
)
$H2RestartChecks = @(
  'restart-profile-list-has-saved-profile',
  'restart-active-selection-is-saved-profile',
  'restart-active-file-present',
  'restart-picker-shows-saved-name',
  'restart-editor-write-controls-present'
)

# A driver exit code is not completeness evidence. The host itself must see a
# fresh report for the expected phase that is a JSON object and carries every
# required named check, each with a boolean true `ok`; a missing, duplicated,
# skipped, mistyped or failing check fails the run. `null`, an array, a number or
# an empty object all fail, and a JSON string like "false" is not a boolean.
function Test-H2Report([string]$ReportPath, [string]$Phase, [string[]]$RequiredChecks, [datetime]$FreshAfter) {
  $reasons = @()
  $fail = { param($detail) [pscustomobject]@{ ok = $false; reasons = @($reasons + $detail); report = $null } }
  if (-not (Test-Path -LiteralPath $ReportPath)) {
    return [pscustomobject]@{ ok = $false; reasons = @("report not written: $ReportPath"); report = $null }
  }
  $item = Get-Item -LiteralPath $ReportPath
  if ($item.LastWriteTimeUtc -lt $FreshAfter.ToUniversalTime()) {
    $reasons += ("report is stale: {0:o} is older than this run's start {1:o}" -f $item.LastWriteTimeUtc, $FreshAfter.ToUniversalTime())
  }
  $raw = $null
  try { $raw = Get-Content -LiteralPath $ReportPath -Raw -ErrorAction Stop } catch {
    return (& $fail ("report could not be read: {0}" -f $_.Exception.Message))
  }
  $document = $null
  try {
    $document = Read-StrictJsonDocument $raw
  } catch {
    return (& $fail ("report is not valid JSON: {0}" -f $_.Exception.Message))
  }
  try {
    $root = $document.RootElement
    # The root must be one object. A singleton array is not a report, and it is
    # rejected here before anything enumerates or unwraps it.
    if ($root.ValueKind -ne [System.Text.Json.JsonValueKind]::Object) {
      $reasons += ("report is not a JSON object (root is {0})" -f $root.ValueKind)
      return [pscustomobject]@{ ok = $false; reasons = @($reasons); report = $null }
    }
    $duplicates = [System.Collections.Generic.List[string]]::new()
    Add-DuplicateJsonMemberNames $root '$' $duplicates
    if ($duplicates.Count -gt 0) {
      $reasons += ("report has duplicate member name(s): {0}" -f ($duplicates -join ', '))
    }

    $phaseElement = [System.Text.Json.JsonElement]::new()
    if (-not $root.TryGetProperty('phase', [ref]$phaseElement)) {
      $reasons += 'report has no phase field'
    } elseif ($phaseElement.ValueKind -ne [System.Text.Json.JsonValueKind]::String) {
      $reasons += ("phase is {0}, not a string" -f $phaseElement.ValueKind)
    } elseif ($phaseElement.GetString() -cne $Phase) {
      $reasons += ("phase={0} (expected {1})" -f $phaseElement.GetString(), $Phase)
    }

    $checksElement = [System.Text.Json.JsonElement]::new()
    if (-not $root.TryGetProperty('checks', [ref]$checksElement)) {
      $reasons += 'report has no checks field'
    } elseif ($checksElement.ValueKind -eq [System.Text.Json.JsonValueKind]::Null) {
      $reasons += 'report checks is null'
    } elseif ($checksElement.ValueKind -ne [System.Text.Json.JsonValueKind]::Array) {
      $reasons += ("report checks is {0}, not an array of check objects" -f $checksElement.ValueKind)
    } else {
      # Required names are matched without case sensitivity (accepted residual:
      # this is looser than the exact spelling a producer should use).
      $byName = [System.Collections.Generic.Dictionary[string, System.Collections.Generic.List[System.Text.Json.JsonElement]]]::new([System.StringComparer]::OrdinalIgnoreCase)
      foreach ($entry in $checksElement.EnumerateArray()) {
        if ($entry.ValueKind -ne [System.Text.Json.JsonValueKind]::Object) {
          $reasons += ("report checks contains a non-object entry ({0})" -f $entry.ValueKind)
          continue
        }
        $nameElement = [System.Text.Json.JsonElement]::new()
        if (-not $entry.TryGetProperty('name', [ref]$nameElement)) { $reasons += 'report check has no name field'; continue }
        if ($nameElement.ValueKind -ne [System.Text.Json.JsonValueKind]::String) {
          $reasons += ("report check name is {0}, not a string" -f $nameElement.ValueKind)
          continue
        }
        $entryName = $nameElement.GetString()
        if ([string]::IsNullOrWhiteSpace($entryName)) { $reasons += 'report check name is an empty string'; continue }
        if (-not $byName.ContainsKey($entryName)) {
          $byName[$entryName] = [System.Collections.Generic.List[System.Text.Json.JsonElement]]::new()
        }
        $byName[$entryName].Add($entry)
      }
      foreach ($name in $RequiredChecks) {
        if (-not $byName.ContainsKey($name)) { $reasons += "required check missing: $name"; continue }
        $matches = $byName[$name]
        if ($matches.Count -ne 1) {
          $reasons += ("required check appears {0} times: {1} (a duplicate name cannot be completeness evidence)" -f $matches.Count, $name)
          continue
        }
        $okElement = [System.Text.Json.JsonElement]::new()
        if (-not $matches[0].TryGetProperty('ok', [ref]$okElement)) {
          $reasons += "required check has no ok field: $name"
        } elseif ($okElement.ValueKind -ne [System.Text.Json.JsonValueKind]::True) {
          $reasons += ("required check ok={0} is not boolean true: {1}" -f $okElement.ValueKind, $name)
        }
      }
    }

    $failedElement = [System.Text.Json.JsonElement]::new()
    if ($root.TryGetProperty('failed', [ref]$failedElement)) {
      if (($failedElement.ValueKind -ne [System.Text.Json.JsonValueKind]::Number) -or ($failedElement.GetRawText() -notmatch '^-?\d+$')) {
        $reasons += ("report failed={0} is not an integer" -f $failedElement.GetRawText())
      } elseif ([long]$failedElement.GetInt64() -ne 0) {
        $reasons += ("report failed={0}" -f $failedElement.GetInt64())
      }
    }
    $passedElement = [System.Text.Json.JsonElement]::new()
    if ($root.TryGetProperty('passed', [ref]$passedElement)) {
      if (($passedElement.ValueKind -ne [System.Text.Json.JsonValueKind]::Number) -or ($passedElement.GetRawText() -notmatch '^-?\d+$')) {
        $reasons += ("report passed={0} is not an integer" -f $passedElement.GetRawText())
      } elseif ([long]$passedElement.GetInt64() -lt $RequiredChecks.Count) {
        $reasons += ("report passed={0} is below the {1} required checks" -f $passedElement.GetInt64(), $RequiredChecks.Count)
      }
    }

    $report = $null
    if ($reasons.Count -eq 0) { $report = ConvertFrom-Json -InputObject $raw -ErrorAction Stop }
    return [pscustomobject]@{ ok = ($reasons.Count -eq 0); reasons = @($reasons); report = $report }
  } finally {
    $document.Dispose()
  }
}

function Get-FreeLoopbackPort {
  $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
  $listener.Start()
  $port = ([System.Net.IPEndPoint]$listener.LocalEndpoint).Port
  $listener.Stop()
  return $port
}

# Exercises every fail-closed guard with a broken input. Each control passes only
# when the guard refuses the broken input; none builds or launches the app.
function Invoke-SelfTestGuards {
  $scratch = Join-Path $EvidenceDir ('guard-selftest-' + $RunId)
  New-Item -ItemType Directory -Force -Path $scratch | Out-Null
  $savedNodeOptions = $env:NODE_OPTIONS
  $savedPath = $env:PATH
  $listenerProcess = $null
  # State the shared preflight left before this suite's first child runs; the
  # controls below also change the environment, so it is captured here.
  $preflightStateAtEntry = [pscustomobject]@{
    runs = $script:PreflightRuns
    userData = [string]$env:WEBVIEW2_USER_DATA_FOLDER
    dataDir = [string]$env:DATA_DIR
    nodeOptions = [Environment]::GetEnvironmentVariable('NODE_OPTIONS', 'Process')
    removedWebView = @($script:RemovedWebView2Variables)
    removedNodePreload = @($script:RemovedNodePreloadVariables)
  }
  function GuardCheck([string]$name, [bool]$ok, [string]$detail) {
    Check $name $ok $detail
    if (-not $ok) { $script:SelfTestGuardFailures += $name }
  }
  try {
    $system32 = Join-Path $env:SystemRoot 'System32'
    $sentinelSource = Join-Path $system32 'where.exe'
    $emptyDir = Join-Path $scratch 'empty-path'
    $reachableDir = Join-Path $scratch 'reachable'
    $dirA = Join-Path $scratch 'dir-a'
    $dirB = Join-Path $scratch 'dir-b'
    foreach ($directory in @($emptyDir, $reachableDir, $dirA, $dirB)) { New-Item -ItemType Directory -Force -Path $directory | Out-Null }
    Copy-Item -LiteralPath $sentinelSource -Destination (Join-Path $reachableDir 'orca.exe')
    Copy-Item -LiteralPath $sentinelSource -Destination (Join-Path $dirB 'orca.exe')

    # 1. A reachable CLI must fail the gate (a successful start is not ENOENT).
    $gate = Invoke-OrcaCliGate (($reachableDir + ';' + $system32)) @($Repo, (Get-Location).Path)
    GuardCheck 'selftest-gate-rejects-reachable-cli' ((-not $gate.ok) -and (@($gate.reasons | Where-Object { $_ -match 'reachable=' }).Count -gt 0)) `
      ("gate.ok={0}; {1}" -f $gate.ok, (Format-OrcaGate $gate))

    # 2. The caller's preload environment never reaches the probe: the host
    # strips NODE_OPTIONS/NODE_PATH/NODE_REPL_EXTERNAL_MODULE from the child, so a
    # missing preload (which would stop Node before the entry point) has no
    # effect and the probe really runs and answers with the fresh nonce.
    $missingPreload = Join-Path $scratch 'missing-preload.cjs'
    $env:NODE_OPTIONS = '--require=' + $missingPreload
    $strippedChild = New-SanitizedNodeChildEnvironment $emptyDir $Repo
    $strippedKeys = @($strippedChild.psi.EnvironmentVariables.Keys)
    $leftoverPreload = @($strippedKeys | Where-Object { $NodePreloadVariables -contains [string]$_ })
    GuardCheck 'selftest-node-preload-env-stripped-from-child' (($leftoverPreload.Count -eq 0) -and ($strippedChild.removed -contains 'NODE_OPTIONS') -and (@($strippedKeys | Where-Object { [string]$_ -ieq 'NODE_OPTIONS' }).Count -eq 0)) `
      ("removed={0}; leftover preload variables={1}" -f ($strippedChild.removed -join ','), ($leftoverPreload -join ','))
    $gate = Invoke-OrcaCliGate $emptyDir @($Repo, (Get-Location).Path)
    $gateProbeProof = (@($gate.results | Where-Object {
          $_.probe.parsed -and $_.probe.parsed.nonce -ceq $_.probe.nonce -and $_.probe.parsed.nodeOptionsPresent -eq $false
        }).Count -eq $gate.results.Count)
    GuardCheck 'selftest-gate-strips-caller-preload' (($gate.ok) -and ($gateProbeProof)) `
      ("gate.ok={0}; probe echoed the nonce with NODE_OPTIONS absent; {1}" -f $gate.ok, (Format-OrcaGate $gate))

    # 2b. If a preload did reach the probe and stopped it before the entry point
    # (the reviewer's missing-preload case), the gate must fail. The self-test
    # re-adds the caller variable to reproduce that leak.
    $gate = Invoke-OrcaCliGate $emptyDir @($Repo, (Get-Location).Path) -SimulateInheritedNodeEnvironment
    $probeNeverRan = (@($gate.results | Where-Object { $_.probe.exit -ne 0 -and -not $_.probe.parsed }).Count -gt 0)
    GuardCheck 'selftest-gate-rejects-probe-that-did-not-run' ((-not $gate.ok) -and $probeNeverRan) `
      ("gate.ok={0}; {1}" -f $gate.ok, (Format-OrcaGate $gate))
    $env:NODE_OPTIONS = $savedNodeOptions

    # 3. The reviewer's forged result: a preload prints a well-formed ENOENT and
    # exits 0 before the probe entry point. It cannot carry the host's fresh
    # nonce, so the gate rejects it even on the simulated leak path.
    $forgedPreload = Join-Path $scratch 'forged-enoent-preload.cjs'
    Set-Content -LiteralPath $forgedPreload -Encoding ascii -Value @(
      'console.log(JSON.stringify({ reachable: false, code: "ENOENT", message: "spawn orca ENOENT", forged: true }));'
      'process.exit(0);'
    )
    $env:NODE_OPTIONS = '--require=' + $forgedPreload
    $gate = Invoke-OrcaCliGate $emptyDir @($Repo, (Get-Location).Path) -SimulateInheritedNodeEnvironment
    $nonceRejections = @($gate.reasons | Where-Object { $_ -match 'nonce' }).Count
    GuardCheck 'selftest-gate-rejects-forged-enoent-preload' ((-not $gate.ok) -and ($nonceRejections -gt 0)) `
      ("gate.ok={0}; {1}" -f $gate.ok, (Format-OrcaGate $gate))
    # The same preload in the caller environment cannot change the real result:
    # the sanitized probe runs, the nonce matches and the forged marker is absent.
    $gate = Invoke-OrcaCliGate $emptyDir @($Repo, (Get-Location).Path)
    $forgedMarkerSeen = @($gate.results | Where-Object { @($_.probe.parsed.PSObject.Properties.Name) -contains 'forged' }).Count -gt 0
    GuardCheck 'selftest-gate-accepts-probe-despite-forged-preload' (($gate.ok) -and (-not $forgedMarkerSeen)) `
      ("gate.ok={0}; forged marker present={1}; {2}" -f $gate.ok, $forgedMarkerSeen, (Format-OrcaGate $gate))

    # 3b. A preload that does not exit still runs before the probe; the probe
    # then reports that NODE_OPTIONS was present, and the gate rejects the result.
    $benignPreload = Join-Path $scratch 'benign-preload.cjs'
    Set-Content -LiteralPath $benignPreload -Encoding ascii -Value 'globalThis.__h1PreloadRan = true;'
    $env:NODE_OPTIONS = '--require=' + $benignPreload
    $gate = Invoke-OrcaCliGate $emptyDir @($Repo, (Get-Location).Path) -SimulateInheritedNodeEnvironment
    $preloadReported = @($gate.reasons | Where-Object { $_ -match 'NODE_OPTIONS present' }).Count -gt 0
    GuardCheck 'selftest-gate-rejects-inherited-preload-that-runs' ((-not $gate.ok) -and $preloadReported) `
      ("gate.ok={0}; {1}" -f $gate.ok, (Format-OrcaGate $gate))
    $env:NODE_OPTIONS = $savedNodeOptions

    # 4. Exit 0 plus a well-formed explicit ENOENT from both directories passes.
    $gate = Invoke-OrcaCliGate $emptyDir @($Repo, (Get-Location).Path)
    GuardCheck 'selftest-gate-accepts-explicit-enoent' $gate.ok ("gate.ok={0}; {1}" -f $gate.ok, (Format-OrcaGate $gate))

    # 4b. The result-shape guard itself, against fabricated probe objects.
    $probeNonce = 'cafebabe0123456789abcdef01234567'
    $goodProbe = [pscustomobject]@{
      exit = 0; timedOut = $false; objectCount = 1; nonce = $probeNonce; nonceOccurrences = 1
      startError = $null; raw = 'synthetic'; directory = 'synthetic'
      parsed = [pscustomobject]@{
        probe = 'h1-orca-cli-probe'; nonce = $probeNonce; nodeOptionsPresent = $false
        reachable = $false; code = 'ENOENT'; message = 'spawn orca ENOENT'
      }
    }
    GuardCheck 'selftest-probe-accepts-well-formed-result' (Test-OrcaProbeResult $goodProbe).ok 'synthetic well-formed probe result'
    $wrongNonceProbe = $goodProbe | Select-Object *
    $wrongNonceProbe.parsed = $goodProbe.parsed | Select-Object *
    $wrongNonceProbe.parsed.nonce = 'deadbeefdeadbeefdeadbeefdeadbeef'
    $wrongNonceVerdict = Test-OrcaProbeResult $wrongNonceProbe
    GuardCheck 'selftest-probe-rejects-forged-nonce' (@($wrongNonceVerdict.reasons | Where-Object { $_ -match 'nonce does not match' }).Count -gt 0) `
      ("ok={0}; {1}" -f $wrongNonceVerdict.ok, ($wrongNonceVerdict.reasons -join '; '))
    $twoResultProbe = $goodProbe | Select-Object *
    $twoResultProbe.objectCount = 2
    $twoResultProbe.nonceOccurrences = 2
    $twoResultProbe.parsed = $null
    $twoResultVerdict = Test-OrcaProbeResult $twoResultProbe
    GuardCheck 'selftest-probe-rejects-two-results' ((@($twoResultVerdict.reasons | Where-Object { $_ -match 'exactly 1' }).Count -gt 0) -and (@($twoResultVerdict.reasons | Where-Object { $_ -match 'appears 2 time' }).Count -gt 0)) `
      ("ok={0}; {1}" -f $twoResultVerdict.ok, ($twoResultVerdict.reasons -join '; '))
    $stringProbe = $goodProbe | Select-Object *
    $stringProbe.parsed = $goodProbe.parsed | Select-Object *
    $stringProbe.parsed.reachable = 'false'
    $stringVerdict = Test-OrcaProbeResult $stringProbe
    GuardCheck 'selftest-probe-rejects-string-reachable' (@($stringVerdict.reasons | Where-Object { $_ -match 'expected boolean false' }).Count -gt 0) `
      ("ok={0}; {1}" -f $stringVerdict.ok, ($stringVerdict.reasons -join '; '))

    # 5. The reviewer's two-directory case: the same relative PATH entry finds a
    # sentinel from one directory and not from the other; dropping relative
    # entries makes both directories agree on ENOENT.
    $relativePath = '.' + ';' + $system32
    $probeA = Invoke-OrcaCliProbe $relativePath $dirA
    $probeB = Invoke-OrcaCliProbe $relativePath $dirB
    $beforeDisagrees = (Test-OrcaProbeResult $probeA).ok -and -not (Test-OrcaProbeResult $probeB).ok
    GuardCheck 'selftest-relative-path-disagrees-two-directories' $beforeDisagrees `
      ("dirA(no orca) exit={0} code={1}; dirB(orca) exit={2} reachable={3}" -f $probeA.exit, $(if ($probeA.parsed) { $probeA.parsed.code } else { 'null' }), $probeB.exit, $(if ($probeB.parsed) { $probeB.parsed.reachable } else { 'null' }))
    $sanitizedRelative = Get-SanitizedPath $relativePath
    $stillRelative = @($sanitizedRelative.path -split ';' | Where-Object { -not [System.IO.Path]::IsPathFullyQualified($_) })
    $gate = Invoke-OrcaCliGate $sanitizedRelative.path @($dirA, $dirB)
    GuardCheck 'selftest-relative-path-dropped-both-directories-agree' (($sanitizedRelative.relativeRemoved.Count -ge 1) -and ($stillRelative.Count -eq 0) -and $gate.ok) `
      ("removed-relative={0}; remaining-relative={1}; gate.ok={2}; {3}" -f ($sanitizedRelative.relativeRemoved -join ','), $stillRelative.Count, $gate.ok, (Format-OrcaGate $gate))

    # 6. A foreign loopback listener on the CDP port must be refused.
    $cdpServer = Join-Path $scratch 'foreign-cdp-server.cjs'
    @'
const http = require('http');
const port = Number(process.argv[2]);
http.createServer((req, res) => {
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ Browser: 'selftest-foreign', webSocketDebuggerUrl: 'ws://127.0.0.1:' + port + '/devtools/browser/selftest' }));
}).listen(port, '127.0.0.1', () => console.log('listening ' + port));
'@ | Set-Content -LiteralPath $cdpServer -Encoding ascii
    $foreignPort = Get-FreeLoopbackPort
    $listenerProcess = Start-Process -FilePath $NodeExe -ArgumentList ('"{0}" {1}' -f $cdpServer, $foreignPort) -PassThru -WindowStyle Hidden
    $ownership = Test-CdpListenerOwnership $foreignPort (Join-Path $scratch 'no-such-profile') 15
    GuardCheck 'selftest-foreign-cdp-listener-refused' (($ownership.ready) -and (-not $ownership.owned) -and (-not $ownership.ok)) `
      ("ready={0}; listener pid(s)={1}; test WebView2 pids={2}; addresses={3}" -f $ownership.ready, ($ownership.owners -join ','), ($ownership.webviewPids -join ','), ($ownership.addresses -join ','))

    # 7. Delete evidence: an intact or invalid file still counts as present, only
    # an observed absence passes, and a missing profile directory is a failure.
    & $NodeExe (Join-Path $Repo 'tools\h1-webview-write-evidence.mjs') --phase self-test-disk --evidence-dir $EvidenceDir --data-dir (Join-Path $scratch 'disk-data') 2>&1 | Tee-Object -FilePath (Join-Path $EvidenceDir 'h2-selftest-disk.out.log')
    $diskExit = $LASTEXITCODE
    GuardCheck 'selftest-delete-evidence-hardened' ($diskExit -eq 0) ("exit=$diskExit; see h2-webview-selftest-disk.json")

    # 7b. Empty Node variables must be really removable, so a caller with an empty
    # NODE_OPTIONS/NODE_PATH/NODE_REPL_EXTERNAL_MODULE cannot abort a valid run.
    foreach ($name in $NodePreloadVariables) { Set-ProcessEnvironmentVariable $name '' }
    $removedEmpty = @(Clear-NodePreloadEnvironment)
    $stillPresentEmpty = @($NodePreloadVariables | Where-Object { $null -ne [Environment]::GetEnvironmentVariable($_, 'Process') })
    GuardCheck 'selftest-empty-node-variables-cleared' (($stillPresentEmpty.Count -eq 0) -and ($removedEmpty.Count -eq $NodePreloadVariables.Count)) `
      ("removed={0}; still present={1}" -f ($removedEmpty -join ','), $(if ($stillPresentEmpty.Count -gt 0) { $stillPresentEmpty -join ',' } else { 'none' }))
    foreach ($name in $NodePreloadVariables) { Set-ProcessEnvironmentVariable $name $SavedNodePreload[$name] }

    # 7c. WebView2 environment: every inherited WEBVIEW2_* variable is detected
    # and removed, and the host then sets only the two values it needs. The
    # decoy values below are the broken input; a run that kept any of them would
    # let WebView2 open a folder outside the synthetic runtime.
    $savedWebViewSelfTest = @{}
    foreach ($name in (Get-WebView2EnvironmentNames)) {
      $savedWebViewSelfTest[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
    }
    $decoyProfile = Join-Path $scratch 'decoy-webview-profile'
    $decoyBrowser = Join-Path $scratch 'decoy-browser-folder'
    Set-ProcessEnvironmentVariable 'WEBVIEW2_USER_DATA_FOLDER' $decoyProfile
    Set-ProcessEnvironmentVariable 'WEBVIEW2_BROWSER_EXECUTABLE_FOLDER' $decoyBrowser
    Set-ProcessEnvironmentVariable 'WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS' '--decoy-argument'
    $detectedWebView = @(Get-WebView2EnvironmentNames)
    GuardCheck 'selftest-webview2-inherited-variables-detected' `
      (($detectedWebView -contains 'WEBVIEW2_USER_DATA_FOLDER') -and ($detectedWebView -contains 'WEBVIEW2_BROWSER_EXECUTABLE_FOLDER')) `
      ("detected inherited variables: {0}" -f ($detectedWebView -join ','))
    $removedWebView = @(Clear-WebView2Environment)
    $leftWebView = @(Get-WebView2EnvironmentNames)
    GuardCheck 'selftest-webview2-inherited-variables-cleared' (($leftWebView.Count -eq 0) -and ($removedWebView -contains 'WEBVIEW2_USER_DATA_FOLDER') -and ($removedWebView -contains 'WEBVIEW2_BROWSER_EXECUTABLE_FOLDER')) `
      ("removed={0}; still present={1}" -f ($removedWebView -join ','), $(if ($leftWebView.Count -gt 0) { $leftWebView -join ',' } else { 'none' }))
    $testProfile = Join-Path $scratch 'synthetic-profile'
    Set-WebView2TestEnvironment $testProfile 9225
    $onlyWebView = @(Get-WebView2EnvironmentNames | Sort-Object)
    $expectedWebView = @('WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS', 'WEBVIEW2_USER_DATA_FOLDER')
    $userDataNow = [string][Environment]::GetEnvironmentVariable('WEBVIEW2_USER_DATA_FOLDER', 'Process')
    $browserFolderNow = [string][Environment]::GetEnvironmentVariable('WEBVIEW2_BROWSER_EXECUTABLE_FOLDER', 'Process')
    $argumentsNow = [string][Environment]::GetEnvironmentVariable('WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS', 'Process')
    GuardCheck 'selftest-webview2-only-needed-variables-set' `
      ((($onlyWebView -join ',') -ceq ($expectedWebView -join ',')) -and ($userDataNow -eq $testProfile) -and ([string]::IsNullOrEmpty($browserFolderNow)) -and ($argumentsNow -eq '--remote-debugging-port=9225')) `
      ("variables={0}; userData={1}; browserFolder={2}; arguments={3}" -f ($onlyWebView -join ','), $userDataNow, $(if ($browserFolderNow) { $browserFolderNow } else { 'unset' }), $argumentsNow)
    [void](Clear-WebView2Environment)
    foreach ($name in $savedWebViewSelfTest.Keys) { Set-ProcessEnvironmentVariable ([string]$name) $savedWebViewSelfTest[$name] }

    # 7c-2. The shared preflight ran before this suite's first child, and its
    # decoy control fails on broken inputs: a missing removal report, a decoy
    # value that leaked through, and a wrong expected profile. These bad
    # environments exist only after the real preflight and use decoy values.
    GuardCheck 'selftest-shared-preflight-ran-before-first-child' `
      (($preflightStateAtEntry.runs -ge 1) -and ($preflightStateAtEntry.userData -eq $WebViewData) -and ($preflightStateAtEntry.dataDir -eq $DataDir) -and ($null -eq $preflightStateAtEntry.nodeOptions) -and ($preflightStateAtEntry.removedWebView -contains 'WEBVIEW2_USER_DATA_FOLDER') -and ($preflightStateAtEntry.removedNodePreload -contains 'NODE_OPTIONS')) `
      ("preflight runs={0}; userData was this run's profile={1}; DATA_DIR was this run's data={2}; NODE_OPTIONS absent before the suite={3}; decoys reported removed={4}" -f
        $preflightStateAtEntry.runs, ($preflightStateAtEntry.userData -eq $WebViewData), ($preflightStateAtEntry.dataDir -eq $DataDir), ($null -eq $preflightStateAtEntry.nodeOptions),
        (($preflightStateAtEntry.removedWebView -contains 'WEBVIEW2_USER_DATA_FOLDER') -and ($preflightStateAtEntry.removedNodePreload -contains 'NODE_OPTIONS')))
    $decoyVerifierPath = Join-Path $scratch 'decoy-inherited-profile'
    $missingRemovalVerdict = Test-InheritedWebView2DecoyCleared $decoyVerifierPath @() $WebViewData
    GuardCheck 'selftest-decoy-control-fails-when-removal-not-reported' (-not $missingRemovalVerdict.ok) $missingRemovalVerdict.detail
    Set-ProcessEnvironmentVariable 'WEBVIEW2_USER_DATA_FOLDER' $decoyVerifierPath
    try {
      $leakedDecoyVerdict = Test-InheritedWebView2DecoyCleared $decoyVerifierPath @('WEBVIEW2_USER_DATA_FOLDER') $WebViewData
    } finally {
      [void](Clear-WebView2Environment)
      Set-WebView2TestEnvironment $WebViewData $CdpPort
    }
    GuardCheck 'selftest-decoy-control-fails-when-decoy-leaks' (-not $leakedDecoyVerdict.ok) $leakedDecoyVerdict.detail
    $wrongProfileVerdict = Test-InheritedWebView2DecoyCleared $decoyVerifierPath @('WEBVIEW2_USER_DATA_FOLDER') (Join-Path $Runtime 'not-the-synthetic-profile')
    GuardCheck 'selftest-decoy-control-fails-on-wrong-expected-profile' (-not $wrongProfileVerdict.ok) $wrongProfileVerdict.detail

    # 7c-3. A failed clearance or path check in the shared preflight stops the
    # run before any child is created. The clean re-run proves the refusal is
    # not unconditional; the two simulated decoys show both guards throw. These
    # calls are controls, so their (empty) removal lists must not replace the
    # real preflight's evidence in the summary.
    $savedRemovedWebView = @($script:RemovedWebView2Variables)
    $savedRemovedNodePreload = @($script:RemovedNodePreloadVariables)
    $savedSyntheticPathCheck = $script:syntheticPathCheck
    $cleanPreflightError = $null
    try {
      [void](Invoke-HostPreflight -Prefix 'selftest-clean-' -SkipChecks -PolicyEvidenceName 'selftest-clean-policy.json' -PathEvidenceName 'selftest-clean-paths.json')
    } catch {
      $cleanPreflightError = $_.Exception.Message
    }
    GuardCheck 'selftest-preflight-accepts-clean-environment' ($null -eq $cleanPreflightError) `
      ("clean re-run of the shared preflight; error={0}" -f $(if ($cleanPreflightError) { $cleanPreflightError } else { 'none' }))
    $unclearedError = $null
    try {
      [void](Invoke-HostPreflight -Prefix 'selftest-uncleared-' -SkipChecks -PolicyEvidenceName 'selftest-uncleared-policy.json' -PathEvidenceName 'selftest-uncleared-paths.json' -SimulateUnexpectedWebView2Variable 'WEBVIEW2_SELFTEST_UNCLEARED')
    } catch {
      $unclearedError = $_.Exception.Message
    } finally {
      [void](Clear-WebView2Environment)
      Set-WebView2TestEnvironment $WebViewData $CdpPort
    }
    GuardCheck 'selftest-preflight-refuses-uncleared-webview2-variable' (($null -ne $unclearedError) -and ($unclearedError -match 'WEBVIEW2_SELFTEST_UNCLEARED')) `
      ("refusal message: {0}" -f $(if ($unclearedError) { $unclearedError } else { 'no throw; the preflight accepted a decoy variable' }))
    $outsideError = $null
    try {
      [void](Invoke-HostPreflight -Prefix 'selftest-outside-' -SkipChecks -PolicyEvidenceName 'selftest-outside-policy.json' -PathEvidenceName 'selftest-outside-paths.json' -SimulateOutsideRuntimePathValue (Join-Path $scratch 'outside-runtime-decoy'))
    } catch {
      $outsideError = $_.Exception.Message
    }
    GuardCheck 'selftest-preflight-refuses-path-outside-runtime' (($null -ne $outsideError) -and ($outsideError -match 'SELFTEST_DECOY_PATH')) `
      ("refusal message: {0}" -f $(if ($outsideError) { $outsideError } else { 'no throw; the preflight accepted an outside path' }))
    $script:RemovedWebView2Variables = $savedRemovedWebView
    $script:RemovedNodePreloadVariables = $savedRemovedNodePreload
    $script:syntheticPathCheck = $savedSyntheticPathCheck

    # 7c-4. H1-LISTS: the first launch and the restart keep separate removal
    # lists, the shipped decision compares the actual names and the unchanged
    # first-launch sets, and the two legacy summary members stay JSON arrays for
    # zero, one and two entries. The emptied and merged variants are the broken
    # inputs; the shipped check must fail on both.
    $h1First = [ordered]@{ prefix = ''; createRuntime = $true; presentWebView2 = @('WEBVIEW2_USER_DATA_FOLDER'); presentNodePreload = @('NODE_OPTIONS'); removedWebView2 = @('WEBVIEW2_USER_DATA_FOLDER'); removedNodePreload = @('NODE_OPTIONS') }
    $h1Restart = [ordered]@{ prefix = 'restart-'; createRuntime = $false; presentWebView2 = @('WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS', 'WEBVIEW2_USER_DATA_FOLDER'); presentNodePreload = @(); removedWebView2 = @('WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS', 'WEBVIEW2_USER_DATA_FOLDER'); removedNodePreload = @() }
    $h1Good = Test-PreflightRemovalListsKeptSeparate $h1First $h1Restart @('WEBVIEW2_USER_DATA_FOLDER') @('NODE_OPTIONS')
    GuardCheck 'selftest-removal-lists-separate' $h1Good.ok $h1Good.detail
    $h1UnknownFirst = [ordered]@{ prefix = ''; createRuntime = $true; removedWebView2 = @('WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS'); removedNodePreload = @() }
    $h1Changed = Test-PreflightRemovalListsKeptSeparate $h1UnknownFirst $h1Restart @('WEBVIEW2_USER_DATA_FOLDER') @('NODE_OPTIONS')
    GuardCheck 'selftest-removal-lists-fail-when-first-launch-changed' (-not $h1Changed.ok) $h1Changed.detail
    $h1RestartMerged = [ordered]@{ prefix = ''; createRuntime = $true; removedWebView2 = @('WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS', 'WEBVIEW2_USER_DATA_FOLDER'); removedNodePreload = @('NODE_OPTIONS') }
    $h1NotSeparate = Test-PreflightRemovalListsKeptSeparate $h1First $h1RestartMerged @('WEBVIEW2_USER_DATA_FOLDER') @('NODE_OPTIONS')
    GuardCheck 'selftest-removal-lists-fail-without-separate-restart-entry' (-not $h1NotSeparate.ok) $h1NotSeparate.detail
    $h1WrongRestartSet = Test-PreflightRemovalListsKeptSeparate $h1First ([ordered]@{ prefix = 'restart-'; createRuntime = $false; presentWebView2 = @('WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS', 'WEBVIEW2_USER_DATA_FOLDER'); presentNodePreload = @(); removedWebView2 = @('WEBVIEW2_USER_DATA_FOLDER'); removedNodePreload = @() }) @('WEBVIEW2_USER_DATA_FOLDER') @('NODE_OPTIONS')
    GuardCheck 'selftest-removal-lists-fail-on-wrong-restart-set' (-not $h1WrongRestartSet.ok) $h1WrongRestartSet.detail
    # The restart lists are judged independently: a correct WebView2 set with a
    # wrong Node preload set alone must fail, and vice versa.
    $h1WrongRestartNode = Test-PreflightRemovalListsKeptSeparate $h1First ([ordered]@{ prefix = 'restart-'; createRuntime = $false; presentWebView2 = @('WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS', 'WEBVIEW2_USER_DATA_FOLDER'); presentNodePreload = @(); removedWebView2 = @('WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS', 'WEBVIEW2_USER_DATA_FOLDER'); removedNodePreload = @('NODE_PATH') }) @('WEBVIEW2_USER_DATA_FOLDER') @('NODE_OPTIONS')
    GuardCheck 'selftest-removal-lists-fail-on-wrong-restart-node-preload-alone' `
      ((-not $h1WrongRestartNode.ok) -and $h1WrongRestartNode.restartWebView2Ok -and (-not $h1WrongRestartNode.restartNodePreloadOk)) `
      $h1WrongRestartNode.detail
    $h1WrongRestartWebView2 = Test-PreflightRemovalListsKeptSeparate $h1First ([ordered]@{ prefix = 'restart-'; createRuntime = $false; presentWebView2 = @('WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS', 'WEBVIEW2_USER_DATA_FOLDER'); presentNodePreload = @(); removedWebView2 = @('WEBVIEW2_USER_DATA_FOLDER'); removedNodePreload = @() }) @('WEBVIEW2_USER_DATA_FOLDER') @('NODE_OPTIONS')
    GuardCheck 'selftest-removal-lists-fail-on-wrong-restart-webview2-alone' `
      ((-not $h1WrongRestartWebView2.ok) -and (-not $h1WrongRestartWebView2.restartWebView2Ok) -and $h1WrongRestartWebView2.restartNodePreloadOk) `
      $h1WrongRestartWebView2.detail
    # These members are produced by the same function the summary emitter calls,
    # so a return to the old `if` form collapses them here and fails the check.
    $h1ShapeOk = $true
    foreach ($entries in @(@(), @('NODE_OPTIONS'), @('NODE_OPTIONS', 'NODE_PATH'))) {
      $builtSummary = New-H1HostSummary ([ordered]@{
        firstPreflight = [ordered]@{ removedWebView2 = @('WEBVIEW2_USER_DATA_FOLDER'); removedNodePreload = $entries }
        preflightHistory = @(); checks = [ordered]@{}
      })
      $member = $builtSummary
      if (-not (Test-JsonArrayMember $member 'nodePreloadVariablesRemoved')) { $h1ShapeOk = $false }
      if (-not (Test-JsonArrayMember $member 'inheritedVariablesRemoved')) { $h1ShapeOk = $false }
    }
    # Ordinary restart after the first preflight has already cleared Node
    # preload variables: an empty restart set passes, while an invented name
    # still fails even when WebView2's names are correct.
    $h1NormalRestart = Test-PreflightRemovalListsKeptSeparate $h1First $h1Restart @('WEBVIEW2_USER_DATA_FOLDER') @('NODE_OPTIONS')
    $h1NormalWrongNode = Test-PreflightRemovalListsKeptSeparate $h1First ([ordered]@{
      prefix = 'restart-'; createRuntime = $false
      presentWebView2 = @('WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS', 'WEBVIEW2_USER_DATA_FOLDER')
      presentNodePreload = @()
      removedWebView2 = @('WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS', 'WEBVIEW2_USER_DATA_FOLDER')
      removedNodePreload = @('NODE_OPTIONS')
    }) @('WEBVIEW2_USER_DATA_FOLDER') @('NODE_OPTIONS')
    $h1ShapeOk = $h1ShapeOk -and $h1NormalRestart.ok -and (-not $h1NormalWrongNode.ok) `
      -and $h1NormalWrongNode.restartWebView2Ok -and (-not $h1NormalWrongNode.restartNodePreloadOk)
    $h1ScalarMember = [ordered]@{ nodePreloadVariablesRemoved = 'NODE_OPTIONS'; inheritedVariablesRemoved = 'WEBVIEW2_USER_DATA_FOLDER' }
    GuardCheck 'selftest-removal-lists-stay-json-arrays' `
      ($h1ShapeOk -and (-not (Test-JsonArrayMember $h1ScalarMember 'nodePreloadVariablesRemoved')) -and (-not (Test-JsonArrayMember $h1ScalarMember 'inheritedVariablesRemoved'))) `
      ("zero/one/two entries serialize as arrays={0}; a scalar member is rejected={1}" -f $h1ShapeOk, (-not (Test-JsonArrayMember $h1ScalarMember 'nodePreloadVariablesRemoved')))

    # 7d. Registry policy decision (read-only): a user-data or browser-folder
    # override that applies to the app must stop the run; an unrelated app's
    # entry and an empty policy must pass. No registry key is written.
    $policyDecoy = @(
      [pscustomobject]@{ key = 'HKLM:\Software\Policies\Microsoft\Edge\WebView2\UserDataFolder'; kind = 'UserDataFolder'; name = '*'; value = (Join-Path $scratch 'policy-decoy-profile'); unreadable = $false },
      [pscustomobject]@{ key = 'HKCU:\Software\Policies\Microsoft\Edge\WebView2\BrowserExecutableFolder'; kind = 'BrowserExecutableFolder'; name = 'orca-console.exe'; value = (Join-Path $scratch 'policy-decoy-browser'); unreadable = $false }
    )
    $policyRefused = Test-WebView2Policy $policyDecoy
    GuardCheck 'selftest-webview2-policy-folder-override-refused' ((-not $policyRefused.ok) -and ($policyRefused.applies.Count -eq 2)) `
      ("ok={0}; applies={1}; {2}" -f $policyRefused.ok, ($policyRefused.applies -join ','), $policyRefused.detail)
    $policyOther = @(
      [pscustomobject]@{ key = 'HKLM:\Software\Policies\Microsoft\Edge\WebView2\UserDataFolder'; kind = 'UserDataFolder'; name = 'other-app.exe'; value = (Join-Path $scratch 'other-profile'); unreadable = $false }
    )
    GuardCheck 'selftest-webview2-policy-unrelated-app-accepted' (Test-WebView2Policy $policyOther).ok 'an unrelated app value does not apply to this app'
    $policyUnreadable = @(
      [pscustomobject]@{ key = 'HKLM:\Software\Policies\Microsoft\Edge\WebView2\UserDataFolder'; kind = 'UserDataFolder'; name = '<unreadable>'; value = 'synthetic read failure'; unreadable = $true }
    )
    GuardCheck 'selftest-webview2-policy-unreadable-fails-closed' (-not (Test-WebView2Policy $policyUnreadable).ok) 'an unreadable policy key must fail closed'

    # 7e. Resolved-path allowlist: every path variable must resolve inside the
    # synthetic runtime. The decoy is a real folder outside that root.
    $allowRoot = Join-Path $scratch 'allow-root'
    $decoyRoot = Join-Path $scratch 'decoy-outside-root'
    New-Item -ItemType Directory -Force -Path $allowRoot, $decoyRoot | Out-Null
    $insideEntries = @(
      [pscustomobject]@{ name = 'DATA_DIR'; value = (Join-Path $allowRoot 'data'); must = 'set' },
      [pscustomobject]@{ name = 'USERPROFILE'; value = (Join-Path $allowRoot 'home'); must = 'set' },
      [pscustomobject]@{ name = 'WEBVIEW2_BROWSER_EXECUTABLE_FOLDER'; value = ''; must = 'unset' }
    )
    $insideVerdict = Test-SyntheticRuntimePaths $allowRoot $insideEntries
    GuardCheck 'selftest-synthetic-runtime-paths-accepts-inside' $insideVerdict.ok ("ok={0}; {1}" -f $insideVerdict.ok, $insideVerdict.detail)
    $decoyEntries = @(
      [pscustomobject]@{ name = 'DATA_DIR'; value = (Join-Path $allowRoot 'data'); must = 'set' },
      [pscustomobject]@{ name = 'USERPROFILE'; value = (Join-Path $decoyRoot 'home'); must = 'set' }
    )
    $decoyVerdict = Test-SyntheticRuntimePaths $allowRoot $decoyEntries
    GuardCheck 'selftest-synthetic-runtime-paths-rejects-decoy' ((-not $decoyVerdict.ok) -and (@($decoyVerdict.violations | Where-Object { $_ -match 'outside the synthetic runtime' }).Count -gt 0)) `
      ("ok={0}; {1}" -f $decoyVerdict.ok, $decoyVerdict.detail)
    $unsetEntries = @(
      [pscustomobject]@{ name = 'WEBVIEW2_BROWSER_EXECUTABLE_FOLDER'; value = (Join-Path $decoyRoot 'browser'); must = 'unset' }
    )
    GuardCheck 'selftest-synthetic-runtime-paths-rejects-unset-variable' (-not (Test-SyntheticRuntimePaths $allowRoot $unsetEntries).ok) 'a variable that must be unset but is set fails the check'

    # 7f. Backend-stderr evidence: the synthetic log is copied before the runtime
    # folder is removed. The decoy log is created in the scratch data folder; a
    # missing log is reported as absent, not as copied.
    $stderrData = Join-Path $scratch 'stderr-data'
    $stderrEvidence = Join-Path $scratch 'stderr-evidence'
    New-Item -ItemType Directory -Force -Path (Join-Path $stderrData 'logs'), $stderrEvidence | Out-Null
    Set-Content -LiteralPath (Join-Path $stderrData 'logs\backend-stderr.log') -Encoding utf8 -Value 'synthetic backend stderr line'
    $stderrCopy = Copy-BackendStderrEvidence $stderrData $stderrEvidence
    GuardCheck 'selftest-backend-stderr-copied' ($stderrCopy.present -and $stderrCopy.copied -and (Test-Path -LiteralPath (Join-Path $stderrEvidence 'backend-stderr.log'))) `
      ("present={0}; copied={1}; error={2}" -f $stderrCopy.present, $stderrCopy.copied, $stderrCopy.error)
    $missingCopy = Copy-BackendStderrEvidence (Join-Path $scratch 'stderr-data-missing') $stderrEvidence
    GuardCheck 'selftest-backend-stderr-absent-reported' ((-not $missingCopy.present) -and (-not $missingCopy.copied)) `
      ("present={0}; copied={1}" -f $missingCopy.present, $missingCopy.copied)

    # 8. Report completeness. Every malformed report is rejected by the host's
    # own validator, not by the driver: the root must be one object (a singleton
    # array is not unwrapped), `checks` must be an array, a duplicate member name
    # is ambiguous and fails, and each required check must appear once with the
    # boolean true. These synthetic controls always run; a real report folder is
    # additionally accepted when -SelfTestReportDir points at one.
    $old = [datetime]'2000-01-01T00:00:00Z'
    function New-ReportBody([string]$ReportPhase, [string[]]$Names, [string]$FirstCheckJson = '') {
      $entries = @()
      $start = 0
      if ($FirstCheckJson) { $entries += $FirstCheckJson; $start = 1 }
      for ($i = $start; $i -lt $Names.Count; $i++) { $entries += ('{{"name":"{0}","ok":true,"detail":"synthetic"}}' -f $Names[$i]) }
      return ('{{"phase":"{0}","checks":[{1}],"passed":{2},"failed":0}}' -f $ReportPhase, ($entries -join ','), $Names.Count)
    }
    function Save-ReportCase([string]$CaseName, [string]$Body) {
      $casePath = Join-Path $scratch ('report-case-' + $CaseName + '.json')
      Set-Content -LiteralPath $casePath -Encoding utf8 -Value $Body -NoNewline
      return $casePath
    }
    function Test-ReportCase([string]$CaseName, [string]$Pattern, [string]$Body) {
      $casePath = Save-ReportCase $CaseName $Body
      $verdict = Test-H2Report $casePath 'writes' $H2WriteChecks $old
      GuardCheck ('selftest-report-rejects-' + $CaseName) ((-not $verdict.ok) -and (@($verdict.reasons | Where-Object { $_ -match $Pattern }).Count -gt 0)) `
        ("ok={0}; {1}" -f $verdict.ok, ($verdict.reasons -join '; '))
    }

    $firstName = [string]$H2WriteChecks[0]
    $validBody = New-ReportBody 'writes' $H2WriteChecks
    $validPath = Save-ReportCase 'valid-synthetic' $validBody
    $validVerdict = Test-H2Report $validPath 'writes' $H2WriteChecks $old
    GuardCheck 'selftest-report-validator-accepts-well-formed-report' $validVerdict.ok `
      ("ok={0}; {1}" -f $validVerdict.ok, ($validVerdict.reasons -join '; '))

    # Root must be one object; a singleton array must not be unwrapped.
    Test-ReportCase 'root-singleton-array' 'not a JSON object' ('[' + $validBody + ']')
    Test-ReportCase 'root-null' 'not a JSON object' 'null'
    Test-ReportCase 'root-number' 'not a JSON object' '42'
    Test-ReportCase 'root-empty-array' 'not a JSON object' '[]'
    Test-ReportCase 'empty-object' 'has no phase' '{}'
    Test-ReportCase 'invalid-json' 'not valid JSON' '{'
    # checks must be an array, not an object or a number.
    Test-ReportCase 'checks-object' 'not an array' ('{"phase":"writes","checks":{"name":"' + $firstName + '","ok":true},"passed":17,"failed":0}')
    Test-ReportCase 'checks-number' 'not an array' '{"phase":"writes","checks":42,"passed":17,"failed":0}'
    Test-ReportCase 'null-checks' 'checks is null' '{"phase":"writes","checks":null,"passed":17,"failed":0}'
    # A duplicate member name is ambiguous even when one value is correct.
    Test-ReportCase 'duplicate-top-level-member' 'duplicate member name' ($validBody.Substring(0, 1) + '"phase":"writes",' + $validBody.Substring(1))
    Test-ReportCase 'duplicate-check-name' 'appears 2 times' (New-ReportBody 'writes' $H2WriteChecks ('{"name":"' + $firstName + '","ok":true,"detail":"a"},{"name":"' + $firstName + '","ok":false,"detail":"b"}'))
    Test-ReportCase 'duplicate-ok-member' 'duplicate member name' (New-ReportBody 'writes' $H2WriteChecks ('{"name":"' + $firstName + '","ok":true,"ok":false,"detail":"dup"}'))
    # ok must be the boolean true, never a string or a number.
    Test-ReportCase 'ok-string-true' 'not boolean true' (New-ReportBody 'writes' $H2WriteChecks ('{"name":"' + $firstName + '","ok":"true","detail":"s"}'))
    Test-ReportCase 'ok-string-false' 'not boolean true' (New-ReportBody 'writes' $H2WriteChecks ('{"name":"' + $firstName + '","ok":"false","detail":"s"}'))
    Test-ReportCase 'ok-number-one' 'not boolean true' (New-ReportBody 'writes' $H2WriteChecks ('{"name":"' + $firstName + '","ok":1,"detail":"n"}'))
    # A removed check, a missing phase or a wrong phase all fail.
    Test-ReportCase 'removed-check' ([regex]::Escape($firstName)) (New-ReportBody 'writes' @($H2WriteChecks | Select-Object -Skip 1))
    $missingPhaseBody = $validBody -replace '"phase":"writes",', ''
    Test-ReportCase 'missing-phase' 'has no phase' $missingPhaseBody
    Test-ReportCase 'wrong-phase' 'phase=' ($validBody -replace '"phase":"writes"', '"phase":"restart"')
    $staleVerdict = Test-H2Report $validPath 'writes' $H2WriteChecks ((Get-Item -LiteralPath $validPath).LastWriteTimeUtc.AddSeconds(30))
    GuardCheck 'selftest-report-validator-rejects-stale-report' ((-not $staleVerdict.ok) -and (@($staleVerdict.reasons | Where-Object { $_ -match 'stale' }).Count -gt 0)) `
      ("ok={0}" -f $staleVerdict.ok)

    # A real report folder from a -WriteEvidence run is accepted when supplied.
    if ($SelfTestReportDir) {
      $writePath = Join-Path $SelfTestReportDir 'h2-webview-write-evidence.json'
      $restartPath = Join-Path $SelfTestReportDir 'h2-webview-restart-evidence.json'
      if ((Test-Path -LiteralPath $writePath) -and (Test-Path -LiteralPath $restartPath)) {
        $writeFull = Test-H2Report $writePath 'writes' $H2WriteChecks $old
        $restartFull = Test-H2Report $restartPath 'restart' $H2RestartChecks $old
        GuardCheck 'selftest-report-completeness-accepts-full-reports' ($writeFull.ok -and $restartFull.ok) `
          ("writes={0}; restart={1}; {2}" -f $writeFull.ok, $restartFull.ok, (($writeFull.reasons + $restartFull.reasons) -join '; '))
      } else {
        GuardCheck 'selftest-report-completeness-accepts-full-reports' $false ("reports not found under $SelfTestReportDir")
      }
    } else {
      GuardCheck 'selftest-report-completeness-accepts-full-reports' $true 'no -SelfTestReportDir supplied; the synthetic well-formed report control ran instead'
    }

    # 9. A metadata mismatch must be counted, not thrown at the boolean Check
    # parameter, so the file/process/Run-key snapshots can all still run.
    $baselineRows = @(
      [ordered]@{ path = 'console-data\a.json'; length = 1; modified = '2026-01-01T00:00:00.0000000Z'; kind = 'f' },
      [ordered]@{ path = 'console-data\b.json'; length = 2; modified = '2026-01-01T00:00:00.0000000Z'; kind = 'f' }
    )
    $sameRows = @(
      [ordered]@{ path = 'console-data\a.json'; length = 1; modified = '2026-01-01T00:00:00.0000000Z'; kind = 'f' },
      [ordered]@{ path = 'console-data\b.json'; length = 2; modified = '2026-01-01T00:00:00.0000000Z'; kind = 'f' }
    )
    $changedRows = @(
      [ordered]@{ path = 'console-data\a.json'; length = 1; modified = '2026-01-01T00:00:00.0000000Z'; kind = 'f' },
      [ordered]@{ path = 'console-data\b.json'; length = 3; modified = '2026-01-01T00:00:01.0000000Z'; kind = 'f' }
    )
    $sameDiff = @(Compare-SnapshotRows $baselineRows $sameRows)
    $changedDiff = @(Compare-SnapshotRows $baselineRows $changedRows)
    GuardCheck 'selftest-snapshot-diff-identical-count-zero' ($sameDiff.Count -eq 0) ("differences={0}" -f $sameDiff.Count)
    GuardCheck 'selftest-snapshot-diff-mismatch-counted' (($changedDiff.Count -eq 1) -and ($changedDiff[0].path -eq 'console-data\b.json')) `
      ("differences={0}; first={1}" -f $changedDiff.Count, ($changedDiff | ForEach-Object { $_.path + ':' + $_.change }) -join ',')

    # 10. Evidence rule: console-data and Roaming fail on any change; only the
    # Local EBWebView folder is tolerated while the owner app is open AND every
    # test WebView2 process used the h1test folder.
    $consoleRoot = Join-Path $RealUserProfile '.orca\console-data'
    $roamingRoot = Join-Path $RealAppData 'com.orca.oabc'
    $localRoot = Join-Path $RealLocalAppData 'com.orca.oabc'
    $webViewRoot = Get-RealWebView2Root
    $unchangedBefore = @([ordered]@{ path = (Join-Path $consoleRoot 'settings.json'); length = 1; modified = 'm1'; kind = 'f' })
    $unchangedAfter = @([ordered]@{ path = (Join-Path $consoleRoot 'settings.json'); length = 1; modified = 'm1'; kind = 'f' })
    $consoleChanged = @([ordered]@{ path = (Join-Path $consoleRoot 'settings.json'); length = 2; modified = 'm2'; kind = 'f' })
    $roamingChanged = @(
      [ordered]@{ path = (Join-Path $consoleRoot 'settings.json'); length = 1; modified = 'm1'; kind = 'f' },
      [ordered]@{ path = (Join-Path $roamingRoot 'settings.json'); length = 2; modified = 'm2'; kind = 'f' }
    )
    $webViewChanged = @(
      [ordered]@{ path = (Join-Path $consoleRoot 'settings.json'); length = 1; modified = 'm1'; kind = 'f' },
      [ordered]@{ path = (Join-Path $webViewRoot 'Cache\data_1'); length = 9; modified = 'm3'; kind = 'f' }
    )
    $localOtherChanged = @(
      [ordered]@{ path = (Join-Path $consoleRoot 'settings.json'); length = 1; modified = 'm1'; kind = 'f' },
      [ordered]@{ path = (Join-Path $localRoot 'other-state.json'); length = 9; modified = 'm3'; kind = 'f' }
    )
    $vUnchanged = Get-RealDataVerdict $unchangedBefore $unchangedAfter $true $true
    GuardCheck 'selftest-evidence-rule-accepts-unchanged-folders' $vUnchanged.ok ("ok={0}" -f $vUnchanged.ok)
    $vConsole = Get-RealDataVerdict $unchangedBefore $consoleChanged $true $true
    GuardCheck 'selftest-evidence-rule-console-data-change-fails' ((-not $vConsole.ok) -and ($vConsole.hard.Count -eq 1)) `
      ("ok={0}; hard={1}" -f $vConsole.ok, $vConsole.hard.Count)
    $vRoaming = Get-RealDataVerdict $unchangedBefore $roamingChanged $true $true
    GuardCheck 'selftest-evidence-rule-roaming-change-fails' ((-not $vRoaming.ok) -and ($vRoaming.hard.Count -eq 1)) `
      ("ok={0}; hard={1}" -f $vRoaming.ok, $vRoaming.hard.Count)
    $vLocalOther = Get-RealDataVerdict $unchangedBefore $localOtherChanged $true $true
    GuardCheck 'selftest-evidence-rule-local-non-webview2-change-fails' ((-not $vLocalOther.ok) -and ($vLocalOther.hard.Count -eq 1)) `
      ("ok={0}; hard={1}" -f $vLocalOther.ok, $vLocalOther.hard.Count)
    $vTolerated = Get-RealDataVerdict $unchangedBefore $webViewChanged $true $true
    GuardCheck 'selftest-evidence-rule-webview2-change-tolerated-owner-running' (($vTolerated.ok) -and ($vTolerated.tolerated.Count -eq 1) -and ($vTolerated.hard.Count -eq 0)) `
      ("ok={0}; tolerated={1}; hard={2}" -f $vTolerated.ok, $vTolerated.tolerated.Count, $vTolerated.hard.Count)
    $vOwnerClosed = Get-RealDataVerdict $unchangedBefore $webViewChanged $false $true
    GuardCheck 'selftest-evidence-rule-webview2-change-fails-owner-closed' ((-not $vOwnerClosed.ok) -and ($vOwnerClosed.hard.Count -eq 1)) `
      ("ok={0}; hard={1}" -f $vOwnerClosed.ok, $vOwnerClosed.hard.Count)
    $vUnproven = Get-RealDataVerdict $unchangedBefore $webViewChanged $true $false
    GuardCheck 'selftest-evidence-rule-webview2-change-fails-unproven-test-profile' ((-not $vUnproven.ok) -and ($vUnproven.hard.Count -eq 1)) `
      ("ok={0}; hard={1}" -f $vUnproven.ok, $vUnproven.hard.Count)
  } finally {
    $env:NODE_OPTIONS = $savedNodeOptions
    foreach ($preloadName in $NodePreloadVariables) {
      Set-ProcessEnvironmentVariable $preloadName $SavedNodePreload[$preloadName]
    }
    Restore-WebView2Environment
    $env:PATH = $savedPath
    if ($listenerProcess) {
      try {
        if (-not $listenerProcess.HasExited) {
          Stop-Process -Id $listenerProcess.Id -Force -ErrorAction SilentlyContinue
          $listenerProcess.WaitForExit(5000) | Out-Null
        }
      } catch { Log "self-test listener cleanup: $($_.Exception.Message)" }
    }
    try { Remove-Item -LiteralPath $scratch -Recurse -Force -ErrorAction SilentlyContinue } catch { Log "self-test scratch cleanup: $($_.Exception.Message)" }
  }
  return @($script:SelfTestGuardFailures)
}

function Get-RealRoots {
  return @(
    (Join-Path $RealUserProfile '.orca\console-data'),
    (Join-Path $RealLocalAppData 'com.orca.oabc'),
    (Join-Path $RealAppData 'com.orca.oabc')
  )
}

function Get-FileSnapshot {
  $rows = @()
  foreach ($root in (Get-RealRoots)) {
    if (Test-Path -LiteralPath $root) {
      Get-ChildItem -LiteralPath $root -Force -Recurse -ErrorAction SilentlyContinue | ForEach-Object {
        $rows += [ordered]@{
          path = $_.FullName
          length = if ($_.PSIsContainer) { $null } else { $_.Length }
          modified = $_.LastWriteTimeUtc.ToString('o')
          kind = if ($_.PSIsContainer) { 'd' } else { 'f' }
        }
      }
    } else {
      $rows += [ordered]@{ path = $root; length = $null; modified = $null; kind = 'missing' }
    }
  }
  return $rows
}

function Get-ProcessSnapshot {
  $rows = @()
  Get-CimInstance Win32_Process | Where-Object { $_.Name -match '^(orca-console\.exe|node\.exe|msedgewebview2\.exe)$' } | ForEach-Object {
    $rows += [ordered]@{
      pid = [int]$_.ProcessId
      parentPid = [int]$_.ParentProcessId
      name = $_.Name
      path = $_.ExecutablePath
      creationTicks = if ($_.CreationDate) { [long]$_.CreationDate.ToUniversalTime().Ticks } else { $null }
    }
  }
  return $rows
}

# HKCU Run entries: names and whether the value mentions orca. Values themselves are
# not recorded, so no owner path or personal data lands in the evidence folder.
function Get-RunKeySnapshot {
  $keyPath = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
  $rows = @()
  try {
    if (-not (Test-Path -LiteralPath $keyPath)) {
      # A missing key is a real (empty) snapshot, not an unavailable one.
      $script:RunKeySnapshotOk = $true
      return ,$rows
    }
    $item = Get-ItemProperty -Path $keyPath -ErrorAction Stop
    if (-not $item) { throw 'Run key could not be read' }
    foreach ($property in $item.PSObject.Properties) {
      if ($property.Name -like 'PS*') { continue }
      $value = [string]$property.Value
      $rows += [ordered]@{ name = $property.Name; mentionsOrca = ($value -match '(?i)orca') }
    }
    $script:RunKeySnapshotOk = $true
    return ,$rows
  } catch {
    $script:RunKeyError = $_.Exception.Message
    $script:RunKeySnapshotOk = $false
    return $null
  }
}

function Wait-Url([string]$url, [int]$seconds) {
  $deadline = (Get-Date).AddSeconds($seconds)
  while ((Get-Date) -lt $deadline) {
    try {
      $response = Invoke-WebRequest -UseBasicParsing -Uri $url -TimeoutSec 2
      if ($response.StatusCode -eq 200) { return $true }
    } catch { }
    Start-Sleep -Milliseconds 300
  }
  return $false
}

# Job members, named only for evidence and for choosing which member window gets the
# graceful WM_QUIT. Membership itself is decided by the kernel, not by these names.
function Get-JobMembersFor([IntPtr]$Job) {
  if ($Job -eq [IntPtr]::Zero) { return @() }
  $pids = @([H1JobApi]::GetProcessIds($Job))
  $rows = @()
  foreach ($memberPid in $pids) {
    $info = Get-CimInstance Win32_Process -Filter "ProcessId=$memberPid" -ErrorAction SilentlyContinue
    $rows += [ordered]@{ pid = [int]$memberPid; name = if ($info) { [string]$info.Name } else { 'exited' } }
  }
  return $rows
}

function Get-JobMembers {
  return Get-JobMembersFor $JobHandle
}

function Get-ListeningPids([int]$LocalPort) {
  return @(Get-NetTCPConnection -LocalPort $LocalPort -State Listen -ErrorAction SilentlyContinue)
}

function Format-Snapshot($rows) {
  return @($rows | ForEach-Object { '{0}|{1}|{2}|{3}' -f $_.path, $_.length, $_.modified, $_.kind } | Sort-Object)
}

function Format-SnapshotRow($row) {
  return ('{0}|{1}|{2}|{3}' -f $row.path, $row.length, $row.modified, $row.kind)
}

# Compares two file snapshots by path and returns one entry per added, removed or
# changed row. A count of zero means identical; the result is never unwrapped, so
# an empty comparison cannot be mistaken for a boolean.
function Compare-SnapshotRows($BeforeRows, $AfterRows) {
  $beforeMap = [System.Collections.Generic.Dictionary[string, string]]::new([System.StringComparer]::OrdinalIgnoreCase)
  $afterMap = [System.Collections.Generic.Dictionary[string, string]]::new([System.StringComparer]::OrdinalIgnoreCase)
  $beforePath = [System.Collections.Generic.Dictionary[string, string]]::new([System.StringComparer]::OrdinalIgnoreCase)
  $afterPath = [System.Collections.Generic.Dictionary[string, string]]::new([System.StringComparer]::OrdinalIgnoreCase)
  foreach ($row in @($BeforeRows)) {
    if (-not $row) { continue }
    $key = [string]$row.path
    $beforeMap[$key] = Format-SnapshotRow $row
    $beforePath[$key] = [string]$row.path
  }
  foreach ($row in @($AfterRows)) {
    if (-not $row) { continue }
    $key = [string]$row.path
    $afterMap[$key] = Format-SnapshotRow $row
    $afterPath[$key] = [string]$row.path
  }
  $allKeys = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
  foreach ($key in $beforeMap.Keys) { [void]$allKeys.Add($key) }
  foreach ($key in $afterMap.Keys) { [void]$allKeys.Add($key) }
  $differences = @()
  foreach ($key in @($allKeys | Sort-Object)) {
    $hasBefore = $beforeMap.ContainsKey($key)
    $hasAfter = $afterMap.ContainsKey($key)
    if ($hasBefore -and $hasAfter) {
      if ($beforeMap[$key] -cne $afterMap[$key]) {
        $differences += [ordered]@{ path = $beforePath[$key]; change = 'changed'; before = $beforeMap[$key]; after = $afterMap[$key] }
      }
    } elseif ($hasBefore) {
      $differences += [ordered]@{ path = $beforePath[$key]; change = 'removed'; before = $beforeMap[$key]; after = $null }
    } else {
      $differences += [ordered]@{ path = $afterPath[$key]; change = 'added'; before = $null; after = $afterMap[$key] }
    }
  }
  return @($differences)
}

# Case-insensitive path containment with a component boundary, so a sibling such
# as com.orca.oabc.other can never be mistaken for the real folder.
function Test-PathUnder([string]$Path, [string]$Root) {
  if ([string]::IsNullOrWhiteSpace($Path) -or [string]::IsNullOrWhiteSpace($Root)) { return $false }
  $candidate = $Path.TrimEnd('\', '/')
  $parent = $Root.TrimEnd('\', '/')
  if ($candidate.Equals($parent, [System.StringComparison]::OrdinalIgnoreCase)) { return $true }
  return ($candidate.StartsWith($parent + '\', [System.StringComparison]::OrdinalIgnoreCase)) -or
    ($candidate.StartsWith($parent + '/', [System.StringComparison]::OrdinalIgnoreCase))
}

function Get-RealWebView2Root {
  return (Join-Path (Join-Path $RealLocalAppData 'com.orca.oabc') 'EBWebView')
}

# A root-relative display name, so evidence and console detail never carry an
# owner absolute path.
function Get-RealPathLabel([string]$Path) {
  $roots = @(
    @{ root = (Join-Path $RealUserProfile '.orca\console-data'); label = 'console-data' },
    @{ root = (Join-Path $RealLocalAppData 'com.orca.oabc'); label = 'local-com.orca.oabc' },
    @{ root = (Join-Path $RealAppData 'com.orca.oabc'); label = 'roaming-com.orca.oabc' }
  )
  foreach ($candidate in $roots) {
    if (Test-PathUnder $Path $candidate.root) {
      $relative = $Path.Substring($candidate.root.TrimEnd('\').Length).TrimStart('\')
      return ('{0}\{1}' -f $candidate.label, $relative)
    }
  }
  return (Split-Path -Leaf $Path)
}

function ConvertTo-EvidenceDifference($Difference) {
  $beforeText = if ($Difference.before) { (@($Difference.before -split '\|', 2) + @('', ''))[1] } else { $null }
  $afterText = if ($Difference.after) { (@($Difference.after -split '\|', 2) + @('', ''))[1] } else { $null }
  return [ordered]@{
    name = Get-RealPathLabel $Difference.path
    change = $Difference.change
    before = $beforeText
    after = $afterText
  }
}

# Evidence rule for the owner's real folders:
#   - `.orca\console-data` and `%APPDATA%\com.orca.oabc`: ANY change fails,
#     whether or not the owner app was running (never excused).
#   - only Local\com.orca.oabc\EBWebView: while the owner app is open, changes
#     are listed by name and tolerated, but ONLY when this run also proved that
#     every WebView2 process it started used the separate h1test profile. If the
#     owner app is not running, a change there fails too.
# The snapshot compares names/sizes/mtimes only, so it cannot tell which process
# wrote a file; that is the limit written in the handbook.
function Get-RealDataVerdict($BeforeFiles, $AfterFiles, [bool]$OwnerAppRunning, [bool]$TestWebViewProfileProven) {
  $webViewRoot = Get-RealWebView2Root
  $allDifferences = @(Compare-SnapshotRows $BeforeFiles $AfterFiles)
  $hard = @()
  $tolerated = @()
  foreach ($difference in $allDifferences) {
    if ($OwnerAppRunning -and $TestWebViewProfileProven -and (Test-PathUnder $difference.path $webViewRoot)) {
      $tolerated += $difference
    } else {
      $hard += $difference
    }
  }
  return [pscustomobject]@{
    ok = ($hard.Count -eq 0)
    differences = @($allDifferences)
    hard = @($hard)
    tolerated = @($tolerated)
    ownerAppRunning = $OwnerAppRunning
    testWebViewProfileProven = $TestWebViewProfileProven
  }
}

# While a job is still alive, proves that every WebView2 process the run started
# is a job member whose command line carries this run's h1test profile folder.
function Test-WebView2ProfileUsage([IntPtr]$Job, [string]$ExpectedProfile) {
  $rows = @()
  foreach ($member in @(Get-JobMembersFor $Job)) {
    if ($member.name -ne 'msedgewebview2.exe') { continue }
    $info = Get-CimInstance Win32_Process -Filter ("ProcessId=" + [int]$member.pid) -ErrorAction SilentlyContinue
    $commandLine = if ($info) { [string]$info.CommandLine } else { '' }
    $usesTestProfile = ($commandLine.Length -gt 0) -and ($commandLine.IndexOf($ExpectedProfile, [System.StringComparison]::OrdinalIgnoreCase) -ge 0)
    $rows += [ordered]@{ pid = [int]$member.pid; usesTestProfile = $usesTestProfile; commandLine = $commandLine }
  }
  $bad = @($rows | Where-Object { -not $_.usesTestProfile })
  return [pscustomobject]@{
    ok = (($rows.Count -gt 0) -and ($bad.Count -eq 0))
    rows = @($rows)
    detail = ("{0} WebView2 job member(s); {1} not using this run's h1test profile" -f $rows.Count, $bad.Count)
  }
}

# ---------------------------------------------------------------------------
# Item 283 H2 step 1 (diagnosis only): capture what the quit -> restart cycle
# actually leaves behind. These helpers only add observation. They never pass
# a longer timeout, a forced exit, a retry or a product-code change; the
# diagnostic switch is off unless -DiagnoseRestart is given.
# ---------------------------------------------------------------------------

# Reads a lock file and the identity of the PID it names. The lock token is a
# random coordination value, not a secret, but it is masked before it can reach
# any report or console line.
function Get-LockSnapshot([string]$Dir, [string]$Name) {
  $path = Join-Path $Dir $Name
  if (-not (Test-Path -LiteralPath $path)) {
    return [ordered]@{ name = $Name; present = $false }
  }
  $raw = ''
  try { $raw = [string](Get-Content -LiteralPath $path -Raw -ErrorAction Stop) } catch { $raw = '' }
  $masked = $raw -replace '("token"\s*:\s*")[^"]*(")', '$1<redacted>$2'
  $pidValue = $null
  $owner = $null
  $startedAt = $null
  $lockVersion = $null
  $lockName = $null
  try {
    $parsed = ConvertFrom-StrictJsonObject $raw
    if ($parsed) {
      if ($parsed.PSObject.Properties.Name -contains 'pid') { $pidValue = [int]$parsed.pid }
      if ($parsed.PSObject.Properties.Name -contains 'owner') { $owner = [string]$parsed.owner }
      if ($parsed.PSObject.Properties.Name -contains 'startedAt') { $startedAt = [string]$parsed.startedAt }
      if ($parsed.PSObject.Properties.Name -contains 'lockVersion') { $lockVersion = [int]$parsed.lockVersion }
      if ($parsed.PSObject.Properties.Name -contains 'lockName') { $lockName = [string]$parsed.lockName }
    }
  } catch { }
  # A record carrying lockVersion/lockName is "marked": the product decides it
  # by the OS-held owner pipe, not by the PID (the PID is only diagnostic then).
  $marked = ($null -ne $lockVersion) -or ($null -ne $lockName)
  $pidAlive = $false
  $pidProcessName = $null
  $pidStartTime = $null
  if ($null -ne $pidValue -and $pidValue -gt 0) {
    $process = Get-Process -Id $pidValue -ErrorAction SilentlyContinue
    if ($process) {
      $pidAlive = $true
      $pidProcessName = [string]$process.ProcessName
      try { $pidStartTime = $process.StartTime.ToUniversalTime().ToString('o') } catch { }
    }
  }
  $item = Get-Item -LiteralPath $path -ErrorAction SilentlyContinue
  return [ordered]@{
    name = $Name; present = $true; length = if ($item) { [int]$item.Length } else { $null }
    modifiedUtc = if ($item) { $item.LastWriteTimeUtc.ToString('o') } else { $null }
    pid = $pidValue; owner = $owner; startedAt = $startedAt
    lockVersion = $lockVersion; lockName = $lockName; marked = $marked; judgedBy = if ($marked) { 'pipe' } else { 'legacy-pid' }
    pidAlive = $pidAlive; pidProcessName = $pidProcessName; pidStartTime = $pidStartTime
    rawMasked = $masked
  }
}

# Copies a cycle's captured stdout/stderr into the evidence folder before the
# runtime folder is removed, and returns the (bounded) captured text.
function Copy-DiagnoseCapture([string]$SourcePath, [string]$EvidenceName, [int]$MaxChars = 6000) {
  if (-not (Test-Path -LiteralPath $SourcePath)) { return '' }
  Copy-Item -LiteralPath $SourcePath -Destination (Join-Path $EvidenceDir $EvidenceName) -Force -ErrorAction SilentlyContinue
  $text = ''
  try {
    $text = [string](Get-Content -LiteralPath $SourcePath -Raw -ErrorAction Stop)
  } catch {
    return ''
  }
  if ($text.Length -gt $MaxChars) { $text = $text.Substring($text.Length - $MaxChars) }
  return $text
}

# Starts the built app suspended into a job, confirms assignment, then resumes.
# Only the handle this function returns may stop it.
function Start-DiagnoseApp([string]$Exe, [IntPtr]$Job, [string]$StdoutPath, [string]$StderrPath) {
  $processId = 0
  $thread = [IntPtr]::Zero
  $process = [H1JobApi]::LaunchSuspended(('"' + $Exe + '"'), $Repo, $StdoutPath, $StderrPath, [ref]$processId, [ref]$thread)
  if (-not [H1JobApi]::Assign($Job, $process)) {
    $lastError = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
    [void][H1JobApi]::TerminateSuspended($process)
    throw "could not assign the diagnostic app to its job (win32 error $lastError)"
  }
  if (-not [H1JobApi]::Resume($thread)) {
    [void][H1JobApi]::TerminateSuspended($process)
    throw 'the diagnostic app was assigned to its job but could not be resumed'
  }
  [H1JobApi]::CloseProcess($thread)
  return [pscustomobject]@{ process = $process; pid = [int]$processId }
}

# One quit -> restart cycle: start the built app, watch its job members and its
# own exit state, wait for health, then (when healthy) send the same verified
# WM_QUIT the host uses and record what is left behind. Never raises a timeout.
function Invoke-DiagnoseRestartCycle([int]$Index, [string]$Exe) {
  $startedAt = Get-Date
  $prefix = 'diag-cycle-{0:00}' -f $Index
  $outPath = Join-Path $Runtime ($prefix + '.out.log')
  $errPath = Join-Path $Runtime ($prefix + '.err.log')
  $before = Get-LockSnapshot $DataDir 'server.lock'
  $beforeSettings = Get-LockSnapshot $DataDir 'settings.lock'
  $portBefore = @(Get-ListeningPids $Port).Count
  $job = [H1JobApi]::CreateKillOnCloseJob()
  $app = Start-DiagnoseApp $Exe $job $outPath $errPath
  $transitions = @()
  $lastText = $null
  $healthy = $false
  $appExited = $false
  $appExitCode = $null
  $healthDeadline = (Get-Date).AddSeconds($DiagnoseHealthSeconds)
  while ((Get-Date) -lt $healthDeadline) {
    $members = @(Get-JobMembersFor $job)
    $text = (($members | ForEach-Object { '{0}:{1}' -f $_.name, $_.pid }) -join ',')
    if ($text -ne $lastText) {
      $transitions += [ordered]@{ at = (Get-Date).ToUniversalTime().ToString('o'); members = $text }
      $lastText = $text
    }
    $running = $false
    $exitCode = 0
    $stateKnown = [H1JobApi]::TryGetExitState($app.process, [ref]$running, [ref]$exitCode)
    if (-not $running) {
      $appExited = $true
      if ($stateKnown) { $appExitCode = [int]$exitCode }
      break
    }
    try {
      $response = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$Port/api/health" -TimeoutSec 1
      if ($response.StatusCode -eq 200) { $healthy = $true; break }
    } catch { }
    Start-Sleep -Milliseconds 200
  }
  $healthElapsedMs = [int]((Get-Date) - $startedAt).TotalMilliseconds

  $graceful = $false
  $gracefulDetail = ''
  $forced = $false
  $membersAfterQuit = @()
  $shutdownElapsedMs = $null
  if ($healthy) {
    $shutdownStarted = Get-Date
    $graceful = [H1JobApi]::TryPostGracefulQuit($job, [ref]$gracefulDetail)
    if ($graceful) {
      $deadline = (Get-Date).AddSeconds(20)
      while ((Get-Date) -lt $deadline) {
        if ([H1JobApi]::GetActiveProcessCount($job) -eq 0) { break }
        Start-Sleep -Milliseconds 200
      }
    }
    $shutdownElapsedMs = [int]((Get-Date) - $shutdownStarted).TotalMilliseconds
    $membersAfterQuit = @(Get-JobMembersFor $job)
    if ([H1JobApi]::GetActiveProcessCount($job) -gt 0) {
      $forced = $true
      [void][H1JobApi]::TerminateJob($job, 1)
      $deadline = (Get-Date).AddSeconds(15)
      while ((Get-Date) -lt $deadline -and [H1JobApi]::GetActiveProcessCount($job) -gt 0) { Start-Sleep -Milliseconds 200 }
    }
  } else {
    $membersAfterQuit = @(Get-JobMembersFor $job)
  }
  $leftActive = [H1JobApi]::GetActiveProcessCount($job)
  if ($leftActive -gt 0) { [void][H1JobApi]::TerminateJob($job, 1); Start-Sleep -Milliseconds 500 }
  [H1JobApi]::CloseJob($job)
  [H1JobApi]::CloseProcess($app.process)
  Start-Sleep -Milliseconds 1500

  $after = Get-LockSnapshot $DataDir 'server.lock'
  $afterSettings = Get-LockSnapshot $DataDir 'settings.lock'
  $portAfter = @(Get-ListeningPids $Port).Count
  $outText = Copy-DiagnoseCapture $outPath ($prefix + '.out.log')
  $errText = Copy-DiagnoseCapture $errPath ($prefix + '.err.log')
  $result = [ordered]@{
    cycle = $Index
    startedAt = $startedAt.ToUniversalTime().ToString('o')
    healthy = $healthy
    healthElapsedMs = $healthElapsedMs
    appPid = $app.pid
    appExitedBeforeHealth = $appExited
    appExitCode = $appExitCode
    jobTransitions = @($transitions)
    portListenersBefore = $portBefore
    portListenersAfterQuit = $portAfter
    lockBefore = $before
    settingsLockBefore = $beforeSettings
    lockAfterQuit = $after
    settingsLockAfterQuit = $afterSettings
    gracefulQuitPosted = $graceful
    gracefulQuitDetail = $gracefulDetail
    membersAfterQuit = @($membersAfterQuit)
    forcedJobTermination = $forced
    shutdownElapsedMs = $shutdownElapsedMs
    appStdoutTail = $outText
    appStderrTail = $errText
  }
  $message = if ($healthy) { "healthy in ${healthElapsedMs}ms; quit shutdown ${shutdownElapsedMs}ms; forced=$forced" }
    elseif ($appExited) { "app exited before health (exit code $appExitCode) after ${healthElapsedMs}ms" }
    else { "no health and app still running after ${healthElapsedMs}ms" }
  Log ("DIAG cycle {0}: {1}" -f $Index, $message)
  return $result
}

# Starts the real backend directly (same node.exe, same dist/server.js, same
# env the shell uses) against a throwaway copy of the synthetic data, with a
# lock state prepared by the caller. The stdout/stderr handles come from the
# same launcher the host uses, so the child's own text is captured. Only the
# job created here may stop this process.
function Invoke-DiagnoseBackendScenario([string]$Name, [string]$LockBody, [bool]$HoldPort, [int]$LockAgeSeconds = 0) {
  $dir = Join-Path $Runtime ('diag-scenario-' + $Name)
  New-Item -ItemType Directory -Path $dir, (Join-Path $dir 'profiles') -Force | Out-Null
  Copy-Item -LiteralPath (Join-Path $DataDir 'settings.json') -Destination (Join-Path $dir 'settings.json') -Force
  if (-not [string]::IsNullOrWhiteSpace([string]$LockBody)) {
    Set-Content -LiteralPath (Join-Path $dir 'server.lock') -Value $LockBody -Encoding utf8 -NoNewline
    if ($LockAgeSeconds -gt 0) {
      (Get-Item -LiteralPath (Join-Path $dir 'server.lock')).LastWriteTime = (Get-Date).AddSeconds(-$LockAgeSeconds)
    }
  }
  $scenarioPort = $Port
  $holder = $null
  if ($HoldPort) {
    $scenarioPort = $Port + 1
    $holder = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, $scenarioPort)
    $holder.Start()
  }
  $outPath = Join-Path $Runtime ('diag-scenario-' + $Name + '.out.log')
  $errPath = Join-Path $Runtime ('diag-scenario-' + $Name + '.err.log')
  $savedDataDir = $env:DATA_DIR
  $savedOrcaDataDir = $env:ORCA_CONSOLE_DATA_DIR
  $savedPort = $env:PORT
  $savedMode = $env:ORCA_CONSOLE_MODE
  $savedDev = $env:ORCA_CONSOLE_DESKTOP_DEV
  $savedStager = $env:ORCA_CONSOLE_NATIVE_STAGER
  $job = [IntPtr]::Zero
  $process = [IntPtr]::Zero
  $processId = 0
  try {
    $env:DATA_DIR = $dir
    $env:ORCA_CONSOLE_DATA_DIR = $dir
    $env:PORT = [string]$scenarioPort
    $env:ORCA_CONSOLE_MODE = 'desktop'
    $env:ORCA_CONSOLE_DESKTOP_DEV = '1'
    $env:ORCA_CONSOLE_NATIVE_STAGER = Join-Path $Repo 'src-tauri\target\debug\orca-console.exe'
    $envDataDirAtLaunch = [string]$env:DATA_DIR
    $job = [H1JobApi]::CreateKillOnCloseJob()
    $thread = [IntPtr]::Zero
    $backendArgs = '"' + (Join-Path $Repo 'dist\server.js') + '"'
    $process = [H1JobApi]::LaunchSuspended(('"' + $NodeExe + '" ' + $backendArgs), $Repo, $outPath, $errPath, [ref]$processId, [ref]$thread)
    if (-not [H1JobApi]::Assign($job, $process)) { throw 'could not assign the diagnostic backend to its job' }
    if (-not [H1JobApi]::Resume($thread)) { throw 'the diagnostic backend could not be resumed' }
    [H1JobApi]::CloseProcess($thread)
    $healthy = $false
    $exited = $false
    $exitCode = $null
    $deadline = (Get-Date).AddSeconds(30)
    while ((Get-Date) -lt $deadline) {
      $running = $false
      $code = 0
      $stateKnown = [H1JobApi]::TryGetExitState($process, [ref]$running, [ref]$code)
      if (-not $running) { $exited = $true; if ($stateKnown) { $exitCode = [int]$code }; break }
      try {
        $response = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$scenarioPort/api/health" -TimeoutSec 1
        if ($response.StatusCode -eq 200) { $healthy = $true; break }
      } catch { }
      Start-Sleep -Milliseconds 200
    }
    $active = 0
    [void][H1JobApi]::CloseJobAndWaitEmpty($job, 10000, [ref]$active)
    if ($healthy) {
      $active = 0
    }
    $outText = Copy-DiagnoseCapture $outPath ('diag-scenario-' + $Name + '.out.log')
    $errText = Copy-DiagnoseCapture $errPath ('diag-scenario-' + $Name + '.err.log')
    $result = [ordered]@{
      scenario = $Name
      lockBody = $(if ($LockBody) { $LockBody -replace '("token"\s*:\s*")[^"]*(")', '$1<redacted>$2' } else { $null })
      lockAgeSeconds = $LockAgeSeconds
      portHeldByHost = $HoldPort
      port = $scenarioPort
      dataDir = $dir
      envDataDirAtLaunch = $envDataDirAtLaunch
      dirExists = (Test-Path -LiteralPath $dir)
      dirEntries = @(Get-ChildItem -LiteralPath $dir -Force -ErrorAction SilentlyContinue | ForEach-Object { '{0}|{1}|{2}' -f $_.Name, $_.Length, $(if ($_.PSIsContainer) { 'dir' } else { 'file' }) })
      lockAfter = (Get-LockSnapshot $dir 'server.lock')
      settingsLockAfter = (Get-LockSnapshot $dir 'settings.lock')
      healthy = $healthy
      exited = $exited
      exitCode = $exitCode
      stdout = $outText
      stderr = $errText
    }
    Log ("DIAG scenario {0}: healthy={1}; exited={2}; exitCode={3}" -f $Name, $healthy, $exited, $exitCode)
    return $result
  } finally {
    if ($process -ne [IntPtr]::Zero) { [H1JobApi]::CloseProcess($process) }
    if ($job -ne [IntPtr]::Zero) {
      $active = 0
      [void][H1JobApi]::CloseJobAndWaitEmpty($job, 10000, [ref]$active)
      [H1JobApi]::CloseJob($job)
    }
    if ($holder) { $holder.Stop() }
    $env:DATA_DIR = $savedDataDir
    $env:ORCA_CONSOLE_DATA_DIR = $savedOrcaDataDir
    $env:PORT = $savedPort
    $env:ORCA_CONSOLE_MODE = $savedMode
    $env:ORCA_CONSOLE_DESKTOP_DEV = $savedDev
    $env:ORCA_CONSOLE_NATIVE_STAGER = $savedStager
  }
}

# Deterministic product-path probe for the fixed fault: the smallest form of the
# PID-reuse failure is a lock that names the PID of the backend that is starting.
# An older unmarked record naming its own live PID must still be refused (its
# process start is not later than the record), while a marked record must be
# decided by the owner pipe and be reclaimed, so the fix is proved, not assumed.
function Invoke-DiagnoseSelfPidLock {
  $dir = Join-Path $Runtime 'diag-scenario-lock-names-current-pid'
  New-Item -ItemType Directory -Path $dir, (Join-Path $dir 'profiles') -Force | Out-Null
  $scriptPath = Join-Path $dir 'self-pid-lock.mjs'
  $script = @'
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { Store } = require(process.env.ORCA_DIAG_STORE_MODULE);
const dir = process.env.DATA_DIR;
const lockPath = path.join(dir, 'server.lock');
const store = new Store(dir);
fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: 'diag', owner: 'server', startedAt: Date.now() }));
const legacyRelease = await store.acquireServerOwnership();
console.log(legacyRelease ? 'ACQUIRED_SELF_PID_LOCK' : 'REFUSED_SELF_PID_LOCK');
if (legacyRelease) await legacyRelease();
fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: 'diag', owner: 'server', startedAt: Date.now(), lockVersion: 1, lockName: 'server.lock' }));
const markedRelease = await store.acquireServerOwnership();
console.log(markedRelease ? 'ACQUIRED_MARKED_SELF_PID_LOCK' : 'REFUSED_MARKED_SELF_PID_LOCK');
if (markedRelease) await markedRelease();
'@
  Set-Content -LiteralPath $scriptPath -Value $script -Encoding utf8
  $outPath = Join-Path $Runtime 'diag-scenario-lock-names-current-pid.out.log'
  $errPath = Join-Path $Runtime 'diag-scenario-lock-names-current-pid.err.log'
  $savedDataDir = $env:DATA_DIR
  $savedOrcaDataDir = $env:ORCA_CONSOLE_DATA_DIR
  $savedModule = $env:ORCA_DIAG_STORE_MODULE
  $job = [IntPtr]::Zero
  $process = [IntPtr]::Zero
  try {
    $env:DATA_DIR = $dir
    $env:ORCA_CONSOLE_DATA_DIR = $dir
    $env:ORCA_DIAG_STORE_MODULE = (Join-Path $Repo 'dist\store.js')
    $job = [H1JobApi]::CreateKillOnCloseJob()
    $processId = 0
    $thread = [IntPtr]::Zero
    $process = [H1JobApi]::LaunchSuspended(('"' + $NodeExe + '" "' + $scriptPath + '"'), $Repo, $outPath, $errPath, [ref]$processId, [ref]$thread)
    [void][H1JobApi]::Assign($job, $process)
    [void][H1JobApi]::Resume($thread)
    [H1JobApi]::CloseProcess($thread)
    $deadline = (Get-Date).AddSeconds(20)
    while ((Get-Date) -lt $deadline) {
      $running = $false
      $code = 0
      [void][H1JobApi]::TryGetExitState($process, [ref]$running, [ref]$code)
      if (-not $running) { break }
      Start-Sleep -Milliseconds 100
    }
    $outText = Copy-DiagnoseCapture $outPath 'diag-scenario-lock-names-current-pid.out.log'
    $errText = Copy-DiagnoseCapture $errPath 'diag-scenario-lock-names-current-pid.err.log'
    Log ("DIAG scenario lock-names-current-pid: stdout={0}; stderr={1}" -f ([string]$outText).Trim(), ([string]$errText).Trim())
    return [ordered]@{ scenario = 'lock-names-current-pid'; stdout = $outText; stderr = $errText; lockAfter = (Get-LockSnapshot $dir 'server.lock') }
  } catch {
    Log ("DIAG self-pid scenario error: {0} @ {1}" -f $_.Exception.Message, $_.InvocationInfo.PositionMessage)
    throw
  } finally {
    if ($process -ne [IntPtr]::Zero) { [H1JobApi]::CloseProcess($process) }
    if ($job -ne [IntPtr]::Zero) {
      $active = 0
      [void][H1JobApi]::CloseJobAndWaitEmpty($job, 10000, [ref]$active)
      [H1JobApi]::CloseJob($job)
    }
    $env:DATA_DIR = $savedDataDir
    $env:ORCA_CONSOLE_DATA_DIR = $savedOrcaDataDir
    $env:ORCA_DIAG_STORE_MODULE = $savedModule
  }
}

function Invoke-DiagnoseRestart {
  $exe = Join-Path $Repo 'src-tauri\target\debug\orca-console.exe'
  if (-not (Test-Path -LiteralPath $exe)) { throw "the built app was not found at $exe; run the normal host or build once first" }
  Log ("DIAG restart: {0} quit -> restart cycles, {1}s health budget each, synthetic DATA_DIR {2}" -f $DiagnoseCycles, $DiagnoseHealthSeconds, $DataDir)
  $script:DiagnoseRuns = @()
  for ($i = 1; $i -le $DiagnoseCycles; $i++) {
    $script:DiagnoseRuns += Invoke-DiagnoseRestartCycle $i $exe
  }

  # Targeted lock/port reproductions: one hypothesis each, never the answer by
  # itself. The backend is started directly so its own stdout/stderr is kept.
  $deadPid = 999999
  $exitingPid = $null
  $stubJob = [H1JobApi]::CreateKillOnCloseJob()
  try {
    $stubOut = Join-Path $Runtime 'diag-scenario-exiting-holder.out.log'
    $stubErr = Join-Path $Runtime 'diag-scenario-exiting-holder.err.log'
    $stubPid = 0
    $stubThread = [IntPtr]::Zero
    $stub = [H1JobApi]::LaunchSuspended(('"' + $NodeExe + '" -e "setInterval(()=>{},1000)"'), $Repo, $stubOut, $stubErr, [ref]$stubPid, [ref]$stubThread)
    [void][H1JobApi]::Assign($stubJob, $stub)
    [void][H1JobApi]::Resume($stubThread)
    [H1JobApi]::CloseProcess($stubThread)
    Start-Sleep -Milliseconds 300
    $exitingPid = [int]$stubPid
    $killDetail = $null
    [void][H1JobApi]::TerminateAndWait($stub, 5000, [ref]$killDetail)
    [H1JobApi]::CloseProcess($stub)
    Log ("DIAG exiting-holder pid {0} terminated before the lock scenario: {1}" -f $exitingPid, $killDetail)
  } finally {
    $active = 0
    [void][H1JobApi]::CloseJobAndWaitEmpty($stubJob, 10000, [ref]$active)
    [H1JobApi]::CloseJob($stubJob)
  }

  $script:DiagnoseScenarios = @()
  $script:DiagnoseScenarios += Invoke-DiagnoseBackendScenario 'control-no-lock' $null $false
  $script:DiagnoseScenarios += Invoke-DiagnoseBackendScenario 'lock-dead-pid' ('{"pid":' + $deadPid + ',"token":"diag","owner":"server","startedAt":1}') $false
  $script:DiagnoseScenarios += Invoke-DiagnoseBackendScenario 'lock-live-foreign-pid' ('{"pid":' + $PID + ',"token":"diag","owner":"server","startedAt":1}') $false
  if ($exitingPid) {
    $script:DiagnoseScenarios += Invoke-DiagnoseBackendScenario 'lock-just-exited-pid' ('{"pid":' + $exitingPid + ',"token":"diag","owner":"server","startedAt":1}') $false
  }
  $script:DiagnoseScenarios += Invoke-DiagnoseBackendScenario 'lock-malformed-young' '{' $false
  $script:DiagnoseScenarios += Invoke-DiagnoseBackendScenario 'lock-malformed-old' '{' $false 10
  $script:DiagnoseScenarios += Invoke-DiagnoseBackendScenario 'port-held-by-host' $null $true
  $script:DiagnoseScenarios += Invoke-DiagnoseSelfPidLock
}


Log ("worktree lock held: {0} (FileShare.None)" -f $LockPath)
$lockInfo = 'pid={0} startedAt={1} runtime={2}' -f $PID, $RunStart.ToUniversalTime().ToString('o'), $RuntimeName
try {
  $lockBytes = [System.Text.Encoding]::UTF8.GetBytes($lockInfo)
  $Lock.SetLength(0)
  $Lock.Write($lockBytes, 0, $lockBytes.Length)
  $Lock.Flush()
} catch {
  Log "could not write the lock annotation: $($_.Exception.Message)"
}

try {
  # -------------------------------------------------------------------------
  # 1. Fresh synthetic runtime for this run only.
  # -------------------------------------------------------------------------
  foreach ($required in @('node_modules', 'dist\server.js', 'public\index.html', 'src-tauri\Cargo.toml', 'src-tauri\tauri.h1test.conf.json')) {
    if (-not (Test-Path -LiteralPath (Join-Path $Repo $required))) {
      throw "missing $required; run npm build in PowerShell first (this script never installs)"
    }
  }
  Check 'worktree-lock' $true ("exclusive lock file {0}; held from before the first mutation through cleanup" -f $LockPath)
  Check 'pre-existing-runtimes-untouched' $true $(if ($PreexistingRuntimes.Count -eq 0) {
      'no pre-existing .h1-runtime* folder found'
    } else {
      ("left in place, never deleted: {0}" -f ($PreexistingRuntimes -join ';'))
    })

  # -------------------------------------------------------------------------
  # H2 step 1: the real Orca CLI must be unreachable from the app/backend.
  # -------------------------------------------------------------------------
  if ($SelfTestOrcaCliProbe) {
    # Snapshot the same before/after evidence as a normal run so the finally
    # checks are meaningful even though nothing is built or launched.
    $BeforeFiles = @(Get-FileSnapshot)
    $BeforeProcesses = @(Get-ProcessSnapshot)
    $RunKeyError = $null
    $BeforeRunKey = Get-RunKeySnapshot
    $BeforeRunKeyOk = [bool]$RunKeySnapshotOk
    # H1-DECOYS: capture and clear the caller's own inherited values before
    # replacing them, so the caller-decoy evidence stays separate from the
    # built-in decoy control below. Only presence and removed names are
    # recorded; the caller's actual values never reach the summary or log.
    $callerDecoyTrace = [ordered]@{
      webView2Present = $null -ne [Environment]::GetEnvironmentVariable('WEBVIEW2_USER_DATA_FOLDER', 'Process')
      nodeOptionsPresent = $null -ne [Environment]::GetEnvironmentVariable('NODE_OPTIONS', 'Process')
    }
    $callerPreflight = Invoke-HostPreflight -CreateRuntime -SkipChecks
    $callerDecoyTrace.removedWebView2 = @($callerPreflight.removedWebView2)
    $callerDecoyTrace.removedNodePreload = @($callerPreflight.removedNodePreload)
    $script:SelfTestCallerDecoyTrace = $callerDecoyTrace
    $callerVerdict = ($callerPreflight.ok) `
      -and ($callerDecoyTrace.webView2Present -eq ($callerDecoyTrace.removedWebView2 -contains 'WEBVIEW2_USER_DATA_FOLDER')) `
      -and ($callerDecoyTrace.nodeOptionsPresent -eq ($callerDecoyTrace.removedNodePreload -contains 'NODE_OPTIONS'))
    Check 'selftest-orca-cli-probe-caller-environment-cleared' $callerVerdict `
      ("caller values present: WEBVIEW2_USER_DATA_FOLDER={0}, NODE_OPTIONS={1}; removed: {2}/{3}; preflight ok={4}" -f `
        $callerDecoyTrace.webView2Present, $callerDecoyTrace.nodeOptionsPresent,
        $(if ($callerDecoyTrace.removedWebView2.Count -gt 0) { $callerDecoyTrace.removedWebView2 -join ',' } else { 'none' }),
        $(if ($callerDecoyTrace.removedNodePreload.Count -gt 0) { $callerDecoyTrace.removedNodePreload -join ',' } else { 'none' }),
        $callerPreflight.ok)
    # Point 4 control: an inherited WEBVIEW2_USER_DATA_FOLDER that points at a
    # decoy (and a caller NODE_OPTIONS preload) must be cleared by the same
    # shared preflight every other mode uses, before this mode's first child,
    # the caller-PATH CLI probe. The decoy is a value only; no folder is made.
    # Broken environments used for refusal controls are built later, after it.
    $decoyProfile = Join-Path $EvidenceDir ('selftest-orca-probe-decoy-webview2-' + $RunId)
    $decoyPreload = Join-Path $EvidenceDir ('selftest-orca-probe-decoy-preload-' + $RunId + '.cjs')
    Set-ProcessEnvironmentVariable 'WEBVIEW2_USER_DATA_FOLDER' $decoyProfile
    Set-ProcessEnvironmentVariable 'NODE_OPTIONS' ('--require=' + $decoyPreload)
    $selfTestPreflight = Invoke-HostPreflight
    $decoyVerdict = Test-InheritedWebView2DecoyCleared $decoyProfile $selfTestPreflight.removedWebView2 $WebViewData
    Check 'selftest-orca-cli-probe-inherited-webview2-decoy-cleared' $decoyVerdict.ok $decoyVerdict.detail
    Check 'selftest-orca-cli-probe-inherited-node-preload-decoy-cleared' (@($selfTestPreflight.removedNodePreload) -contains 'NODE_OPTIONS') `
      ("removed Node preload variable(s): {0}" -f $(if (@($selfTestPreflight.removedNodePreload).Count -gt 0) { @($selfTestPreflight.removedNodePreload) -join ',' } else { 'none' }))
    # The control itself fails on a broken input: no reported removal and a
    # decoy value that is not this run's profile.
    $brokenDecoyVerdict = Test-InheritedWebView2DecoyCleared $decoyProfile @() 'C:\not-the-synthetic-profile'
    Check 'selftest-orca-cli-probe-decoy-control-fails-when-broken' (-not $brokenDecoyVerdict.ok) $brokenDecoyVerdict.detail
    # Deliberate proof run: probe the caller's real PATH. A reachable CLI must
    # make this check fail before any build, which is exactly what protects a
    # normal run.
    $selfTestGate = Invoke-OrcaCliGate $SavedPath @((Get-Location).Path, $Repo)
    $reachable = @($selfTestGate.results | Where-Object { $_.probe.parsed -and $_.probe.parsed.reachable }).Count -gt 0
    Check 'orca-cli-unreachable' $selfTestGate.ok ("self-test used the caller PATH; reachable={0}; {1}" -f $reachable, (Format-OrcaGate $selfTestGate))
    if ($reachable) {
      throw 'self-test: the reachability check correctly failed the run because the real orca CLI is on PATH; nothing was built or launched'
    }
    throw 'self-test: the probe could not reach the real orca CLI even on the caller PATH; the detector is not trustworthy'
  }
  if ($SelfTestGuards) {
    # Snapshot the same before/after evidence as a normal run so the finally
    # checks are meaningful even though nothing is built or launched.
    $BeforeFiles = @(Get-FileSnapshot)
    $BeforeProcesses = @(Get-ProcessSnapshot)
    $RunKeyError = $null
    $BeforeRunKey = Get-RunKeySnapshot
    $BeforeRunKeyOk = [bool]$RunKeySnapshotOk
    # H1-DECOYS: same split as the probe mode: the caller's inherited values
    # are captured and cleared by the first preflight, then the built-in decoy
    # control runs on a second preflight. Only presence and removed names are
    # recorded, never the caller's values.
    $callerDecoyTrace = [ordered]@{
      webView2Present = $null -ne [Environment]::GetEnvironmentVariable('WEBVIEW2_USER_DATA_FOLDER', 'Process')
      nodeOptionsPresent = $null -ne [Environment]::GetEnvironmentVariable('NODE_OPTIONS', 'Process')
    }
    $callerPreflight = Invoke-HostPreflight -CreateRuntime -SkipChecks
    $callerDecoyTrace.removedWebView2 = @($callerPreflight.removedWebView2)
    $callerDecoyTrace.removedNodePreload = @($callerPreflight.removedNodePreload)
    $script:SelfTestCallerDecoyTrace = $callerDecoyTrace
    $callerVerdict = ($callerPreflight.ok) `
      -and ($callerDecoyTrace.webView2Present -eq ($callerDecoyTrace.removedWebView2 -contains 'WEBVIEW2_USER_DATA_FOLDER')) `
      -and ($callerDecoyTrace.nodeOptionsPresent -eq ($callerDecoyTrace.removedNodePreload -contains 'NODE_OPTIONS'))
    Check 'selftest-guards-caller-environment-cleared' $callerVerdict `
      ("caller values present: WEBVIEW2_USER_DATA_FOLDER={0}, NODE_OPTIONS={1}; removed: {2}/{3}; preflight ok={4}" -f `
        $callerDecoyTrace.webView2Present, $callerDecoyTrace.nodeOptionsPresent,
        $(if ($callerDecoyTrace.removedWebView2.Count -gt 0) { $callerDecoyTrace.removedWebView2 -join ',' } else { 'none' }),
        $(if ($callerDecoyTrace.removedNodePreload.Count -gt 0) { $callerDecoyTrace.removedNodePreload -join ',' } else { 'none' }),
        $callerPreflight.ok)
    # Point 4 control: same inherited WebView2 decoy as the probe mode, cleared
    # by the shared preflight before this mode's first child. The guard suite
    # builds its own bad environments only after this, from decoy values.
    $decoyProfile = Join-Path $EvidenceDir ('selftest-guards-decoy-webview2-' + $RunId)
    $decoyPreload = Join-Path $EvidenceDir ('selftest-guards-decoy-preload-' + $RunId + '.cjs')
    Set-ProcessEnvironmentVariable 'WEBVIEW2_USER_DATA_FOLDER' $decoyProfile
    Set-ProcessEnvironmentVariable 'NODE_OPTIONS' ('--require=' + $decoyPreload)
    $selfTestPreflight = Invoke-HostPreflight
    $decoyVerdict = Test-InheritedWebView2DecoyCleared $decoyProfile $selfTestPreflight.removedWebView2 $WebViewData
    Check 'selftest-guards-inherited-webview2-decoy-cleared' $decoyVerdict.ok $decoyVerdict.detail
    Check 'selftest-guards-inherited-node-preload-decoy-cleared' (@($selfTestPreflight.removedNodePreload) -contains 'NODE_OPTIONS') `
      ("removed Node preload variable(s): {0}" -f $(if (@($selfTestPreflight.removedNodePreload).Count -gt 0) { @($selfTestPreflight.removedNodePreload) -join ',' } else { 'none' }))
    $brokenDecoyVerdict = Test-InheritedWebView2DecoyCleared $decoyProfile @() 'C:\not-the-synthetic-profile'
    Check 'selftest-guards-decoy-control-fails-when-broken' (-not $brokenDecoyVerdict.ok) $brokenDecoyVerdict.detail
    Invoke-SelfTestGuards
    $SelfTestDone = $true
    throw 'SELFTEST-COMPLETE'
  }
  $sanitized = Get-SanitizedPath $SavedPath
  $OrcaCliDirsRemoved = @($sanitized.removed)
  $env:PATH = $sanitized.path
  $SanitizedPath = $sanitized.path
  if ($OrcaCliDirsRemoved.Count -eq 0 -and $sanitized.relativeRemoved.Count -eq 0) { Log 'no PATH entry exposed an orca binary and no relative entry was present; PATH kept' }
  else { Log ("sanitized PATH: removed {0} orca-binary entr(ies) and {1} relative/empty entr(ies) from the test environment" -f $OrcaCliDirsRemoved.Count, $sanitized.relativeRemoved.Count) }

  # -------------------------------------------------------------------------
  # 1b. Shared preflight BEFORE any child starts. It creates this run's runtime
  # folder, clears inherited WebView2/Node variables, sets the synthetic path
  # environment, runs the read-only registry policy probe and the resolved-path
  # check, and throws on any failed clearance or path check, so the Node probe
  # (the first child) cannot inherit a decoy path or preload.
  # -------------------------------------------------------------------------
  $preflight = Invoke-HostPreflight -CreateRuntime
  $syntheticPathCheck = $preflight.pathCheck

  $orcaGate = Invoke-OrcaCliGate $env:PATH @((Get-Location).Path, $Repo)
  Check 'orca-cli-unreachable' $orcaGate.ok `
    ("{0}; removed-orca={1}; removed-relative={2}; reasons={3}" -f (Format-OrcaGate $orcaGate), $OrcaCliDirsRemoved.Count, $sanitized.relativeRemoved.Count, ($orcaGate.reasons -join '; '))
  if (-not $orcaGate.ok) {
    throw ('the orca CLI gate could not prove unreachability with a clean probe result from both the caller and the backend working directory; refusing to start the test host')
  }

  # Both ports must be free before anything starts. A foreign listener would
  # otherwise answer /api/health or /json/version and the run would drive it.
  $busy = @()
  foreach ($candidate in @($Port, $CdpPort)) {
    if (Get-ListeningPids $candidate) { $busy += $candidate }
  }
  Check 'ports-free-before-start' ($busy.Count -eq 0) "api=$Port cdp=$CdpPort; busy=$($busy -join ',')"
  if ($busy.Count -gt 0) { throw "port(s) $($busy -join ',') already listening; refusing to start" }

  # -------------------------------------------------------------------------
  # 2. Synthetic fixtures inside DATA_DIR so validateAllowedReadPath accepts them.
  # -------------------------------------------------------------------------
  $settings = [ordered]@{
    schemaVersion = 2
    optionsPath = (Join-Path $Fixtures 'departments.json')
    sundayThresholdsPath = (Join-Path $Fixtures 'thresholds.json')
    sundayLatestReadingPath = (Join-Path $Fixtures 'readings\latest.json')
    coordinatorProvider = 'claude'
    auth = @{ requirePasswordOnPc = $false }
    server = @{ port = $Port; bindHost = '127.0.0.1' }
    remoteAccess = [ordered]@{
      mode = 'off'; preferredMode = 'tailscale-funnel'
      tailscaleFunnel = @{ url = '' }; tailscaleServe = @{ url = '' }
      cloudflareTunnel = @{ configured = $false; hostname = ''; tunnelName = ''; accessConfigured = $false }
    }
    desktop = @{ autoStart = $false; minimizeToTray = $true; autoCheckUpdates = $false }
    globalBlocked = @()
  }
  $settings | ConvertTo-Json -Depth 8 | Set-Content -Encoding utf8 (Join-Path $DataDir 'settings.json')

  '{ "optionsByProvider": { "claude": { "label": "Claude (synthetic)", "agentIds": ["h1-synthetic-agent"], "models": [] } }, "departments": { "alpha": { "label": "Alpha (synthetic)", "bot": "H1 Synthetic Bot", "selected": { "agent": "codex", "model": "synthetic-model", "effort": "high" } } } }' |
    Set-Content -Encoding utf8 (Join-Path $Fixtures 'departments.json')
  '{ "version": 1, "reserveProvider": "claude", "gates": { "stop": { "fiveHour": 90, "weekly": 95, "monthly": 98 }, "reserve": { "fiveHour": 65, "weekly": 75 }, "highFiveHour": 80 }, "maxCacheAgeMinutes": 30, "zeroPercentWithoutResetIsUnknown": false }' |
    Set-Content -Encoding utf8 (Join-Path $Fixtures 'thresholds.json')
  $runAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  '{ "runAt": ' + $runAt + ', "providers": [] }' | Set-Content -Encoding utf8 (Join-Path $Fixtures 'readings\latest.json')

  $department = [ordered]@{
    workers = @(); reviewersEnabled = $false; reviewers = @()
    escalation = [ordered]@{ enabled = $false; failThreshold = 2; strategy = 'increase_effort'; maxEffort = 'high'; escalationWorkers = @(); returnToDesignOnFailure = $true }
    coordinatorFallback = $false
    swarm = [ordered]@{ enabled = $false; maxWorkers = 3; reviewerRatio = '1:1'; quotaGuardMinRemainingPercent = 30 }
    autoPick = [ordered]@{ enabled = $false }
    blocked = @()
  }
  $profile = [ordered]@{
    schemaVersion = 2; id = '11111111-2222-4333-8444-555555555555'; name = 'H1 Synthetic Profile'
    departments = [ordered]@{ alpha = $department }; blocked = @(); savedAt = '2026-12-12T00:00:00.000Z'
  }
  $profile | ConvertTo-Json -Depth 10 | Set-Content -Encoding utf8 (Join-Path $DataDir 'profiles\h1-synthetic-11111111.json')

  # Synthetic HOME so any accidental os.homedir()/.orca read lands in an empty tree.
  # (The home tree was created in section 1b before the first child; re-creating
  # the .orca folder here keeps the later fixture step idempotent.)
  New-Item -ItemType Directory -Force -Path (Join-Path $HomeDir '.orca') | Out-Null

  # -------------------------------------------------------------------------
  # 3. Before snapshot (files, processes, Run key).
  # -------------------------------------------------------------------------
  $BeforeFiles = @(Get-FileSnapshot)
  $BeforeProcesses = @(Get-ProcessSnapshot)
  # Get-RunKeySnapshot returns an array object (possibly zero rows). The
  # availability flag distinguishes a real empty snapshot from an unreadable one.
  $RunKeyError = $null
  $BeforeRunKey = Get-RunKeySnapshot
  $BeforeRunKeyOk = [bool]$RunKeySnapshotOk
  if (-not $BeforeRunKeyOk) { Log "before Run-key snapshot unavailable: $RunKeyError" }
  $BeforeFiles | ConvertTo-Json -Depth 5 | Set-Content -Encoding utf8 (Join-Path $EvidenceDir 'isolation-before-files.json')
  $BeforeProcesses | ConvertTo-Json -Depth 5 | Set-Content -Encoding utf8 (Join-Path $EvidenceDir 'isolation-before-processes.json')
  if ($BeforeRunKeyOk) {
    ConvertTo-Json -InputObject $BeforeRunKey -Depth 4 | Set-Content -Encoding utf8 (Join-Path $EvidenceDir 'isolation-before-runkey.json')
  }
  Log "before: $($BeforeFiles.Count) file entries, $($BeforeProcesses.Count) console/node/WebView2 processes, $(if ($BeforeRunKeyOk) { $BeforeRunKey.Count } else { 'unavailable' }) Run entries"

  # -------------------------------------------------------------------------
  # 4. Start the test host inside a job object: create suspended, assign, resume.
  # -------------------------------------------------------------------------
  # The synthetic home, DATA_DIR and every other path/home variable were set in
  # section 1b, before the first child, and checked to resolve inside $Runtime.
  if ($DiagnoseRestart) {
    Invoke-DiagnoseRestart
    $DiagnoseDone = $true
    $JobActiveAtCleanup = 0
    throw 'DIAGNOSTIC-COMPLETE'
  }

  $JobHandle = [H1JobApi]::CreateKillOnCloseJob()
  Log 'created an anonymous job object with JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE'

  $newPid = 0
  $newThread = [IntPtr]::Zero
  $cargoProcess = [H1JobApi]::LaunchSuspended('cargo tauri dev --no-watch -c tauri.h1test.conf.json', (Join-Path $Repo 'src-tauri'), $Stdout, $Stderr, [ref]$newPid, [ref]$newThread)
  $CargoPid = [int]$newPid
  $LaunchReached = $true
  # The child has not executed a single instruction yet, so nothing can have been
  # created outside the job. If assignment fails the run aborts before the build.
  if (-not [H1JobApi]::Assign($JobHandle, $cargoProcess)) {
    $lastError = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
    $killDetail = $null
    $exited = [H1JobApi]::TerminateAndWait($cargoProcess, 15000, [ref]$killDetail)
    [H1JobApi]::CloseProcess($newThread)
    $newThread = [IntPtr]::Zero
    if ($exited) {
      [H1JobApi]::CloseProcess($cargoProcess)
      $cargoProcess = [IntPtr]::Zero
      throw ("could not assign the suspended cargo process to the job object (win32 error $lastError); aborted before the build; the suspended process was terminated and its exit was confirmed: $killDetail")
    }
    # Exit was not confirmed, so keep the process handle open for the finally block
    # and say exactly that instead of claiming the process exited.
    throw ("could not assign the suspended cargo process to the job object (win32 error $lastError); aborted before the build, but its exit could NOT be confirmed: $killDetail")
  }
  if (-not [H1JobApi]::Resume($newThread)) {
    [void][H1JobApi]::TerminateSuspended($cargoProcess)
    throw 'cargo process was assigned to the job but could not be resumed; the job is stopped and cleaned up'
  }
  [H1JobApi]::CloseProcess($newThread)
  $newThread = [IntPtr]::Zero
  Check 'cargo-in-job-before-resume' $true "cargo pid=$CargoPid created suspended, assigned to the job, then resumed"
  Log "cargo pid=$CargoPid is a job member; waiting for http://127.0.0.1:$ProbePort/api/health up to $HealthTimeoutSeconds s (first build can take minutes)"

  $healthy = Wait-Url "http://127.0.0.1:$ProbePort/api/health" $HealthTimeoutSeconds
  $HostStarted = $healthy
  Check 'startup-health' $healthy "GET /api/health on 127.0.0.1:$ProbePort (timeout ${HealthTimeoutSeconds}s)"
  if (-not $healthy) { throw 'test host did not become healthy' }

  $listenAddresses = @(Get-ListeningPids $Port | Select-Object -ExpandProperty LocalAddress -Unique)
  $apiLoopback = ($listenAddresses.Count -gt 0) -and (@($listenAddresses | Where-Object { $_ -notin @('127.0.0.1', '::1') }).Count -eq 0)
  $health = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/health" -TimeoutSec 5
  # Strict types: a string "true" casts to $true in a loose comparison, and a
  # string port number would satisfy [int] casts, so each field is type-checked.
  $healthOk = ($health.ok -is [bool]) -and ($health.ok -eq $true)
  $healthBind = ($health.bindHost -is [string]) -and ($health.bindHost -ceq '127.0.0.1')
  $healthPort = (($health.port -is [int]) -or ($health.port -is [long])) -and ([long]$health.port -eq $Port)
  Check 'health-loopback' ($healthOk -and $healthBind -and $healthPort -and $apiLoopback) `
    ("ok-type={0}; bindHost-type={1}; port-type={2}; {3}; listeners={4}" -f (Describe-JsonValue $health.ok), (Describe-JsonValue $health.bindHost), (Describe-JsonValue $health.port), ($health | ConvertTo-Json -Compress), ($listenAddresses -join ','))

  # Evidence only: which processes are in the job right now. This is a kernel
  # membership query, not a search for an owned process.
  $members = @(Get-JobMembers)
  $memberText = ($members | ForEach-Object { '{0}:{1}' -f $_.name, $_.pid }) -join ','
  $appMembers = @($members | Where-Object { $_.name -eq 'orca-console.exe' })
  $backendMembers = @($members | Where-Object { $_.name -eq 'node.exe' })
  if ($appMembers.Count -gt 0) { $AppPid = [int]$appMembers[0].pid }
  Log "job members after health: $memberText"
  Check 'job-members-app-and-backend' (($appMembers.Count -ge 1) -and ($backendMembers.Count -ge 1)) "job pids: $memberText"
  $members | ConvertTo-Json -Depth 4 | Set-Content -Encoding utf8 (Join-Path $EvidenceDir 'job-members-after-health.json')

  if ($FailAfterStart) { throw 'forced failure (cleanup proof): -FailAfterStart was passed' }

  # CDP must be this test host's WebView2, on loopback, before any input is sent.
  $cdpOwnership = Test-CdpListenerOwnership $CdpPort $WebViewData 30
  $cdpOwnership.webviewProcesses | Select-Object ProcessId, ParentProcessId, CommandLine | ConvertTo-Json -Depth 4 | Set-Content -Encoding utf8 (Join-Path $EvidenceDir 'webview2-processes.json')
  Check 'cdp-listener-is-test-webview2' $cdpOwnership.ok `
    ("ready={0}; listener pid(s)={1}; test WebView2 pids={2}; addresses={3}" -f $cdpOwnership.ready, ($cdpOwnership.owners -join ','), ($cdpOwnership.webviewPids -join ','), ($cdpOwnership.addresses -join ','))
  if (-not $cdpOwnership.ok) {
    throw 'CDP listener is not this test host WebView2 on loopback; refusing to send input'
  }
  # Positive isolation proof for the WebView2 evidence rule: every WebView2
  # process in this run's job must carry the separate h1test profile folder.
  $FirstWebViewProfileProof = Test-WebView2ProfileUsage $JobHandle $WebViewData
  Check 'test-webview2-processes-use-h1test-profile' $FirstWebViewProfileProof.ok $FirstWebViewProfileProof.detail
  $FirstWebViewProfileProof.rows | ConvertTo-Json -Depth 4 | Set-Content -Encoding utf8 (Join-Path $EvidenceDir 'webview2-job-profile-usage.json')
  if (-not $FirstWebViewProfileProof.ok) {
    $TestWebViewProfileProven = $false
    throw 'not every WebView2 process this run started used the separate h1test profile; the owner-folder exception cannot be applied'
  }
  $TestWebViewProfileProven = $true

  # -------------------------------------------------------------------------
  # 5. Fixture readability on the shared state endpoint.
  # -------------------------------------------------------------------------
  $state = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/state" -TimeoutSec 10
  $optionDepartmentKeys = @()
  if ($state.options -and $state.options.departments) { $optionDepartmentKeys = @($state.options.departments.PSObject.Properties.Name) }
  $providerKeys = @()
  if ($state.options -and $state.options.optionsByProvider) { $providerKeys = @($state.options.optionsByProvider.PSObject.Properties.Name) }
  Check 'state-options-loaded' (($state.optionsError -eq '') -and ($optionDepartmentKeys.Count -eq 1) -and ($providerKeys.Count -eq 1)) `
    ("optionsError='{0}'; departments={1}; providers={2}" -f $state.optionsError, ($optionDepartmentKeys -join ','), ($providerKeys -join ','))
  # thresholdsLoaded=true proves the Sunday thresholds file was read. The gate
  # values themselves come from the quota policy, whose defaults also say 90,
  # so comparing stop.fiveHour with 90 would prove nothing about the fixture.
  # A string "false" casts to true, so the field must be a real boolean.
  $thresholdsLoaded = ($state.quota.thresholdsLoaded -is [bool]) -and ($state.quota.thresholdsLoaded -eq $true)
  $thresholdsDetail = if ($state.quota -and $state.quota.thresholds) { $state.quota.thresholds | ConvertTo-Json -Compress -Depth 6 } else { 'thresholds=null' }
  $quotaSource = if ($state.quota) { [string]$state.quota.source } else { '' }
  $quotaErrorCode = if ($state.quota) { [string]$state.quota.errorCode } else { '' }
  $quotaUnits = if ($state.quota -and $state.quota.units) { @($state.quota.units).Count } else { 0 }
  Check 'state-thresholds-loaded' $thresholdsLoaded `
    ("thresholdsLoaded={0}; source={1}; errorCode={2}; units={3}; {4}" -f $thresholdsLoaded, $quotaSource, $quotaErrorCode, $quotaUnits, $thresholdsDetail)

  # -------------------------------------------------------------------------
  # 6. Evidence through loopback CDP (read-only, no profile writes).
  # -------------------------------------------------------------------------
  $evidenceOut = Join-Path $EvidenceDir 'h1-webview-evidence.out.log'
  & node (Join-Path $Repo 'tools\h1-webview-evidence.mjs') --cdp-port $CdpPort --base-url "http://127.0.0.1:$Port" --evidence-dir $EvidenceDir 2>&1 | Tee-Object -FilePath $evidenceOut
  $EvidenceExit = $LASTEXITCODE
  Check 'webview2-evidence' ($EvidenceExit -eq 0) "exit=$EvidenceExit; see h1-webview-evidence.json"

  if ($WriteEvidence) {
    # -----------------------------------------------------------------------
    # 6H2. Write flows in the live WebView2: Save, Activate, Delete, a stale
    # write (409 -> comparison -> Keep -> reviewed write) and an OABC read-only
    # check. The driver asserts the synthetic files on disk itself.
    # -----------------------------------------------------------------------
    $writeOut = Join-Path $EvidenceDir 'h2-webview-write-evidence.out.log'
    $writeStarted = Get-Date
    & node (Join-Path $Repo 'tools\h1-webview-write-evidence.mjs') --phase writes --cdp-port $CdpPort --base-url "http://127.0.0.1:$Port" --evidence-dir $EvidenceDir --data-dir $DataDir 2>&1 | Tee-Object -FilePath $writeOut
    $WriteExit = $LASTEXITCODE
    Check 'webview2-write-evidence' ($WriteExit -eq 0) "exit=$WriteExit; see h2-webview-write-evidence.json"
    $H2WriteReport = Test-H2Report (Join-Path $EvidenceDir 'h2-webview-write-evidence.json') 'writes' $H2WriteChecks $writeStarted
    Check 'webview2-write-evidence-complete' $H2WriteReport.ok ("{0}; reasons={1}" -f ($H2WriteReport.reasons -join '; '), $(if ($H2WriteReport.report) { "checks=$(@($H2WriteReport.report.checks).Count) passed=$($H2WriteReport.report.passed) failed=$($H2WriteReport.report.failed)" } else { 'no report' }))

    # -----------------------------------------------------------------------
    # 6H2. Restart: stop this cycle (graceful WM_QUIT -> RunEvent::Exit ->
    # backend stop), prove no process/listener is left, then launch the same
    # built app against the same synthetic DATA_DIR and check the writes
    # survived in WebView2. The finally block stops the restarted cycle.
    # -----------------------------------------------------------------------
    $FirstCycle = Stop-HostCycle $JobHandle $cargoProcess '-first-cycle'
    $JobHandle = [IntPtr]::Zero
    $cargoProcess = [IntPtr]::Zero
    $JobActiveAtCleanup = $FirstCycle.active
    $JobPidsAtCleanup = @($FirstCycle.pids)
    $stopped = $false
    $deadline = (Get-Date).AddSeconds(20)
    while ((Get-Date) -lt $deadline) {
      $stillListening = @(Get-ListeningPids $Port).Count + @(Get-ListeningPids $CdpPort).Count
      $stillWebView = @(Get-CimInstance Win32_Process | Where-Object {
          $_.Name -eq 'msedgewebview2.exe' -and $_.CommandLine -and $_.CommandLine.IndexOf($WebViewData, [System.StringComparison]::OrdinalIgnoreCase) -ge 0
        }).Count
      if ($stillListening -eq 0 -and $stillWebView -eq 0) { $stopped = $true; break }
      Start-Sleep -Milliseconds 300
    }
    Check 'first-cycle-no-leftover-process-or-listener' $stopped ("api/cdp listener count={0}; test WebView2 processes={1}; backend stopped after WM_QUIT" -f (@(Get-ListeningPids $Port).Count + @(Get-ListeningPids $CdpPort).Count), @(Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'msedgewebview2.exe' -and $_.CommandLine -and $_.CommandLine.IndexOf($WebViewData, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 }).Count)

    # Capture the exact data-folder state the restart starts from. A normal quit
    # leaves server.lock behind (the killed backend never runs its exit cleanup).
    # A marked record (lockVersion/lockName) is decided by the OS-held owner pipe,
    # so its PID is only diagnostic; an older unmarked record is decided by the
    # PID plus the process creation time, so the snapshot records both.
    $restartServerLock = Get-LockSnapshot $DataDir 'server.lock'
    $restartSettingsLock = Get-LockSnapshot $DataDir 'settings.lock'
    $restartGuardEntries = @(Get-ChildItem -LiteralPath $DataDir -Force -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -like '*.lock*' -or $_.Name -like '*.guard*' } |
        ForEach-Object { '{0}|{1}|{2}' -f $_.Name, $_.Length, $(if ($_.PSIsContainer) { 'dir' } else { 'file' }) })
    [ordered]@{
      serverLock = $restartServerLock
      settingsLock = $restartSettingsLock
      lockLikeEntries = $restartGuardEntries
      portListeners = @(Get-ListeningPids $Port).Count
    } | ConvertTo-Json -Depth 8 | Set-Content -Encoding utf8 (Join-Path $EvidenceDir 'restart-preconditions.json')
    Log ("restart preconditions: server.lock present={0}; marked={1}; judgedBy={2}; pid={3}; pidAlive={4}; pidProcess={5}; settings.lock present={6}; lock-like entries={7}" -f $restartServerLock.present, $restartServerLock.marked, $restartServerLock.judgedBy, $restartServerLock.pid, $restartServerLock.pidAlive, $restartServerLock.pidProcessName, $restartSettingsLock.present, ($restartGuardEntries -join ','))

    $RestartExe = Join-Path $Repo 'src-tauri\target\debug\orca-console.exe'
    if (-not (Test-Path -LiteralPath $RestartExe)) { throw "the built test app was not found at its debug path; cannot prove a restart" }
    $restartRelative = @(($env:PATH -split ';') | Where-Object { -not [System.IO.Path]::IsPathFullyQualified($_) })
    Check 'restart-child-path-sanitized' (($restartRelative.Count -eq 0) -and ($env:PATH -eq $SanitizedPath)) `
      ("restart child PATH equals the sanitized PATH; relative/empty entries={0}; differs={1}" -f $restartRelative.Count, ($env:PATH -ne $SanitizedPath))
    # The restart child runs the same shared preflight as the first launch: it
    # re-clears inherited WebView2/Node variables, re-sets the synthetic paths,
    # re-runs the read-only policy probe and the resolved-path check, and throws
    # on any failure, exactly as before the first child.
    # H1-LISTS: snapshot the first launch's removal sets before the restart
    # preflight runs, so the check below proves they are still unchanged.
    $firstLaunchHistory = @($PreflightHistory | Where-Object { $_.createRuntime } | Select-Object -First 1)[0]
    $firstLaunchWebView2 = Get-RemovalList $firstLaunchHistory 'removedWebView2'
    $firstLaunchNodePreload = Get-RemovalList $firstLaunchHistory 'removedNodePreload'
    $restartPreflight = Invoke-HostPreflight -Prefix 'restart-' -PathCheckName 'restart-synthetic-runtime-paths' `
      -NodeCheckName 'restart-child-node-preload-cleared' -PolicyEvidenceName 'restart-webview2-policy.json' `
      -PathEvidenceName 'restart-synthetic-runtime-paths.json'
    # H1-LISTS: the restart preflight must have its own history entry, the first
    # launch's removal sets must be unchanged, both sets are compared by name,
    # and the two legacy summary members must still serialize as JSON arrays.
    $restartHistory = @($PreflightHistory | Where-Object { $_.prefix -eq 'restart-' } | Select-Object -Last 1)[0]
    $removalListsVerdict = Test-PreflightRemovalListsKeptSeparate `
      $firstLaunchHistory $restartHistory $firstLaunchWebView2 $firstLaunchNodePreload
    Check 'restart-preflight-removal-lists-kept-separate' $removalListsVerdict.ok `
      ("first launch WebView2=({0}) preload=({1}); {2}; history entries={3}" -f `
        $(if ($firstLaunchWebView2.Count -gt 0) { $firstLaunchWebView2 -join ',' } else { 'none' }),
        $(if ($firstLaunchNodePreload.Count -gt 0) { $firstLaunchNodePreload -join ',' } else { 'none' }),
        $removalListsVerdict.detail, @($PreflightHistory).Count)
    $TestWebViewProfileProven = $false
    $RestartJobHandle = [H1JobApi]::CreateKillOnCloseJob()
    $restartPid = 0
    $restartThread = [IntPtr]::Zero
    $RestartCargoProcess = [H1JobApi]::LaunchSuspended(('"' + $RestartExe + '"'), $Repo, (Join-Path $Runtime 'tauri-restart.log'), (Join-Path $Runtime 'tauri-restart.err.log'), [ref]$restartPid, [ref]$restartThread)
    $RestartAppPid = [int]$restartPid
    if (-not [H1JobApi]::Assign($RestartJobHandle, $RestartCargoProcess)) {
      $restartError = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
      [void][H1JobApi]::TerminateSuspended($RestartCargoProcess)
      throw "could not assign the restarted app to a job object (win32 error $restartError)"
    }
    if (-not [H1JobApi]::Resume($restartThread)) { throw 'the restarted app was assigned to the job but could not be resumed' }
    [H1JobApi]::CloseProcess($restartThread)
    $restartThread = [IntPtr]::Zero
    Check 'restart-app-in-job-before-resume' $true "app pid=$RestartAppPid created suspended, assigned to a new job, then resumed"
    $restartHealthy = Wait-Url "http://127.0.0.1:$Port/api/health" $HealthTimeoutSeconds
    Check 'restart-health' $restartHealthy "GET /api/health on 127.0.0.1:$Port after the restart"
    if (-not $restartHealthy) {
      # Capture before the finally block removes the runtime folder: the app's
      # exit code, its stdout/stderr (including the shell's own backend-exit
      # line) and the settled lock/port state. This is observation only.
      $restartRunning = $false
      $restartExit = $null
      $restartStateKnown = [H1JobApi]::TryGetExitState($RestartCargoProcess, [ref]$restartRunning, [ref]$restartExit)
      $restartLock = Get-LockSnapshot $DataDir 'server.lock'
      $restartSettingsLock = Get-LockSnapshot $DataDir 'settings.lock'
      $restartMembersNow = @(Get-JobMembersFor $RestartJobHandle)
      $restartErrText = Copy-DiagnoseCapture (Join-Path $Runtime 'tauri-restart.err.log') 'tauri-restart.err.log'
      $restartOutText = Copy-DiagnoseCapture (Join-Path $Runtime 'tauri-restart.log') 'tauri-restart.log'
      $restartFailure = [ordered]@{
        appPid = $RestartAppPid
        appStillRunning = $restartRunning
        appExitCode = $(if ($restartStateKnown -and -not $restartRunning) { [int]$restartExit } else { $null })
        jobMembers = @($restartMembersNow)
        serverLock = $restartLock
        settingsLock = $restartSettingsLock
        stdoutTail = $restartOutText
        stderrTail = $restartErrText
      }
      $restartFailure | ConvertTo-Json -Depth 8 | Set-Content -Encoding utf8 (Join-Path $EvidenceDir 'restart-failure-capture.json')
      Log ("restart failure capture: appRunning={0}; appExit={1}; serverLockPid={2}; serverLockPidAlive={3}; jobMembers={4}" -f $restartRunning, $restartFailure.appExitCode, $restartLock.pid, $restartLock.pidAlive, (($restartMembersNow | ForEach-Object { '{0}:{1}' -f $_.name, $_.pid }) -join ','))
      if ($restartErrText) { Log ("restart stderr tail: " + (($restartErrText -split '\r?\n' | Where-Object { $_.Trim() } | Select-Object -Last 6) -join ' | ')) }
      throw 'the restarted test host did not become healthy'
    }
    $restartMembers = @(Get-JobMembersFor $RestartJobHandle)
    $restartText = ($restartMembers | ForEach-Object { '{0}:{1}' -f $_.name, $_.pid }) -join ','
    $restartApp = @($restartMembers | Where-Object { $_.name -eq 'orca-console.exe' })
    $restartBackend = @($restartMembers | Where-Object { $_.name -eq 'node.exe' })
    Check 'restart-job-members-app-and-backend' (($restartApp.Count -ge 1) -and ($restartBackend.Count -ge 1)) "job pids: $restartText"
    Log ("restart lock identity: lock pid={0} (alive at capture={1}); restarted backend pid(s)={2}; same-pid={3}" -f $restartServerLock.pid, $restartServerLock.pidAlive, (@($restartBackend | ForEach-Object { $_.pid }) -join ','), ((@($restartBackend | ForEach-Object { $_.pid })) -contains [int]$restartServerLock.pid))
    $restartCdp = Test-CdpListenerOwnership $CdpPort $WebViewData 30
    Check 'restart-cdp-listener-is-test-webview2' $restartCdp.ok `
      ("ready={0}; listener pid(s)={1}; test WebView2 pids={2}; addresses={3}" -f $restartCdp.ready, ($restartCdp.owners -join ','), ($restartCdp.webviewPids -join ','), ($restartCdp.addresses -join ','))
    if (-not $restartCdp.ok) { throw 'the restarted CDP listener is not this test host WebView2 on loopback; refusing to attach' }
    $RestartWebViewProfileProof = Test-WebView2ProfileUsage $RestartJobHandle $WebViewData
    Check 'restart-test-webview2-processes-use-h1test-profile' $RestartWebViewProfileProof.ok $RestartWebViewProfileProof.detail
    $RestartWebViewProfileProof.rows | ConvertTo-Json -Depth 4 | Set-Content -Encoding utf8 (Join-Path $EvidenceDir 'restart-webview2-job-profile-usage.json')
    if (-not $RestartWebViewProfileProof.ok) {
      $TestWebViewProfileProven = $false
      throw 'not every restarted WebView2 process used the separate h1test profile; the owner-folder exception cannot be applied'
    }
    $TestWebViewProfileProven = $true

    $restartOut = Join-Path $EvidenceDir 'h2-webview-restart-evidence.out.log'
    $restartStarted = Get-Date
    & node (Join-Path $Repo 'tools\h1-webview-write-evidence.mjs') --phase restart --cdp-port $CdpPort --base-url "http://127.0.0.1:$Port" --evidence-dir $EvidenceDir --data-dir $DataDir 2>&1 | Tee-Object -FilePath $restartOut
    $RestartEvidenceExit = $LASTEXITCODE
    Check 'webview2-restart-evidence' ($RestartEvidenceExit -eq 0) "exit=$RestartEvidenceExit; see h2-webview-restart-evidence.json"
    $H2RestartReport = Test-H2Report (Join-Path $EvidenceDir 'h2-webview-restart-evidence.json') 'restart' $H2RestartChecks $restartStarted
    Check 'webview2-restart-evidence-complete' $H2RestartReport.ok ("{0}; reasons={1}" -f ($H2RestartReport.reasons -join '; '), $(if ($H2RestartReport.report) { "checks=$(@($H2RestartReport.report.checks).Count) passed=$($H2RestartReport.report.passed) failed=$($H2RestartReport.report.failed)" } else { 'no report' }))
  }
}
catch {
  if ($SelfTestGuards -and $_.Exception.Message -eq 'SELFTEST-COMPLETE') {
    Log 'self-test: all guard controls exercised; nothing was built or launched'
  } elseif ($DiagnoseDone -and $_.Exception.Message -eq 'DIAGNOSTIC-COMPLETE') {
    Log 'diagnostic: quit -> restart capture complete; no product code was changed'
  } else {
    $RunError = $_.Exception.Message
    Log "ERROR $RunError"
  }
}
finally {
  # -------------------------------------------------------------------------
  # 7. Shutdown: only job members, never anything found by path or ancestry.
  # -------------------------------------------------------------------------
  $gracefulPosted = $false
  $gracefulDetail = 'no job object was created; nothing was launched'
  try {
    # In write-evidence mode the final cycle is the restarted app; its job is
    # the one this block must stop. A first cycle is stopped inline above.
    if ($JobHandle -eq [IntPtr]::Zero -and $RestartJobHandle -ne [IntPtr]::Zero) {
      $JobHandle = $RestartJobHandle
      $cargoProcess = $RestartCargoProcess
      $RestartJobHandle = [IntPtr]::Zero
      $RestartCargoProcess = [IntPtr]::Zero
    }
    $cycle = Stop-HostCycle $JobHandle $cargoProcess ''
    $JobHandle = [IntPtr]::Zero
    $cargoProcess = [IntPtr]::Zero
    $JobActiveAtCleanup = $cycle.active
    $JobPidsAtCleanup = @($cycle.pids)
    $gracefulPosted = [bool]$cycle.graceful
    $gracefulDetail = [string]$cycle.detail
  } catch {
    # The job could not be proven empty, so nothing that this run created may be
    # deleted and the checks stay failed.
    $JobActiveAtCleanup = -1
    Check 'job-cleanup' $false $_.Exception.Message
    Log "job cleanup error: $($_.Exception.Message)"
  }

  # -------------------------------------------------------------------------
  # 8. Post-run checks + after snapshot.
  # -------------------------------------------------------------------------
  try {
    $portFree = @(Get-ListeningPids $Port).Count -eq 0
    $cdpFree = @(Get-ListeningPids $CdpPort).Count -eq 0
    Check 'ports-released' ($portFree -and $cdpFree) "api $Port free=$portFree; cdp $CdpPort free=$cdpFree"

    $leftWebView = Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'msedgewebview2.exe' -and $_.CommandLine -and $_.CommandLine.IndexOf($WebViewData, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 }
    Check 'no-test-webview2-process' (-not $leftWebView) 'no msedgewebview2 process using this run''s H1 test profile'

    $consoleBefore = @()
    if ($BeforeProcesses) { $consoleBefore = @($BeforeProcesses | Where-Object { $_ -and $_.name -eq 'orca-console.exe' }) }
    $ownerAppRunning = (@($consoleBefore | Where-Object { Get-Process -Id ([int]$_.pid) -ErrorAction SilentlyContinue }).Count -gt 0)

    # Files: one metadata mismatch is recorded as a failed check with its names,
    # and the process and Run-key snapshots below still run.
    if ($BeforeFiles) {
      try {
        $afterFiles = Get-FileSnapshot
        $afterFiles | ConvertTo-Json -Depth 5 | Set-Content -Encoding utf8 (Join-Path $EvidenceDir 'isolation-after-files.json')
        $verdict = Get-RealDataVerdict $BeforeFiles $afterFiles $ownerAppRunning ([bool]$TestWebViewProfileProven)
        $hardNames = @($verdict.hard | ForEach-Object { Get-RealPathLabel $_.path })
        $toleratedNames = @($verdict.tolerated | ForEach-Object { Get-RealPathLabel $_.path })
        $detail = ("{0} before / {1} after entries; owner app running={2}; every test WebView2 used h1test={3}; failed changes={4}; tolerated WebView2 changes={5}" -f $BeforeFiles.Count, $afterFiles.Count, $ownerAppRunning, $TestWebViewProfileProven, $hardNames.Count, $toleratedNames.Count)
        if ($hardNames.Count -gt 0) { $detail += ('; failed names: ' + (($hardNames | Select-Object -First 12) -join ', ')) }
        if ($toleratedNames.Count -gt 0) { $detail += ('; tolerated names: ' + (($toleratedNames | Select-Object -First 12) -join ', ')) }
        Check 'real-app-data-unchanged' $verdict.ok $detail
        if ($verdict.differences.Count -gt 0) {
          @($verdict.differences | ForEach-Object { ConvertTo-EvidenceDifference $_ }) |
            ConvertTo-Json -Depth 4 | Set-Content -Encoding utf8 (Join-Path $EvidenceDir 'isolation-file-differences.json')
        }
        if ($verdict.tolerated.Count -gt 0) {
          @($verdict.tolerated | ForEach-Object { ConvertTo-EvidenceDifference $_ }) |
            ConvertTo-Json -Depth 4 | Set-Content -Encoding utf8 (Join-Path $EvidenceDir 'isolation-webview2-tolerated-differences.json')
        }
      } catch {
        Check 'real-app-data-unchanged' $false ("file comparison failed: {0}" -f $_.Exception.Message)
        Log "file comparison error: $($_.Exception.Message)"
      }
    }
    if ($BeforeProcesses) {
      try {
        $afterProcesses = Get-ProcessSnapshot
        $afterProcesses | ConvertTo-Json -Depth 5 | Set-Content -Encoding utf8 (Join-Path $EvidenceDir 'isolation-after-processes.json')
        # Nothing this script does can touch a process that was not in its job: this
        # check proves that every console process present before the run is still alive.
        $missing = @()
        foreach ($p in $consoleBefore) {
          $live = Get-Process -Id $p.pid -ErrorAction SilentlyContinue
          if (-not $live) { $missing += $p.pid }
        }
        Check 'pre-existing-console-processes-alive' ($missing.Count -eq 0) `
          ("console processes before={0}, now missing={1}" -f $consoleBefore.Count, ($missing -join ','))
      } catch {
        Check 'pre-existing-console-processes-alive' $false ("process comparison failed: {0}" -f $_.Exception.Message)
        Log "process comparison error: $($_.Exception.Message)"
      }
    }
    try {
      if ($BeforeRunKeyOk) {
        $RunKeyError = $null
        $afterRunKey = Get-RunKeySnapshot
        $afterRunKeyOk = [bool]$RunKeySnapshotOk
        if ($afterRunKeyOk) {
          ConvertTo-Json -InputObject $afterRunKey -Depth 4 | Set-Content -Encoding utf8 (Join-Path $EvidenceDir 'isolation-after-runkey.json')
          $beforeKeyText = @(Format-Snapshot ($BeforeRunKey | ForEach-Object { [ordered]@{ path = $_.name; length = [int][bool]$_.mentionsOrca; modified = ''; kind = 'run' } }))
          $afterKeyText = @(Format-Snapshot ($afterRunKey | ForEach-Object { [ordered]@{ path = $_.name; length = [int][bool]$_.mentionsOrca; modified = ''; kind = 'run' } }))
          $runKeyDiff = @(Compare-Object $beforeKeyText $afterKeyText)
          $runKeyEqual = ($runKeyDiff.Count -eq 0)
          Check 'run-key-unchanged' $runKeyEqual ("{0} before / {1} after HKCU Run entries (names + orca mention only)" -f $BeforeRunKey.Count, $afterRunKey.Count)
        } else {
          Check 'run-key-unchanged' $false "after Run-key snapshot unavailable: $RunKeyError"
        }
      } else {
        Check 'run-key-unchanged' $false ("before Run-key snapshot unavailable: {0}" -f $(if ($RunKeyError) { $RunKeyError } else { 'the run ended before the snapshot was captured' }))
      }
    } catch {
      Check 'run-key-unchanged' $false ("Run-key comparison failed: {0}" -f $_.Exception.Message)
      Log "Run-key comparison error: $($_.Exception.Message)"
    }
    $leaked = @()
    foreach ($candidate in @(
        (Join-Path $RealLocalAppData 'com.orca.console.h1test'),
        (Join-Path $RealAppData 'com.orca.console.h1test')
      )) {
      if (Test-Path -LiteralPath $candidate) { $leaked += $candidate }
    }
    Check 'no-leaked-h1test-profile-outside-runtime' ($leaked.Count -eq 0) ("checked real LocalAppData/Roaming; found: {0}" -f ($leaked -join ','))
  } catch {
    Check 'post-check-completed' $false $_.Exception.Message
    Log "post-check error: $($_.Exception.Message)"
  }

  # -------------------------------------------------------------------------
  # 9. Logs, summary, cleanup, environment restore - all on failure too.
  # -------------------------------------------------------------------------
  try {
    if (Test-Path -LiteralPath $Stdout) { Copy-Item -LiteralPath $Stdout -Destination (Join-Path $EvidenceDir 'tauri-dev.log') -Force -ErrorAction SilentlyContinue }
    if (Test-Path -LiteralPath $Stderr) { Copy-Item -LiteralPath $Stderr -Destination (Join-Path $EvidenceDir 'tauri-dev.err.log') -Force -ErrorAction SilentlyContinue }
    # The restart cycle's own stdout/stderr used to be dropped with the runtime
    # folder. Keep them: when the restarted app cannot reach health, its stderr
    # carries the shell's own "backend exited before healthcheck (exit code: ..)"
    # line.
    $restartStdout = Join-Path $Runtime 'tauri-restart.log'
    $restartStderr = Join-Path $Runtime 'tauri-restart.err.log'
    if (Test-Path -LiteralPath $restartStdout) { Copy-Item -LiteralPath $restartStdout -Destination (Join-Path $EvidenceDir 'tauri-restart.log') -Force -ErrorAction SilentlyContinue }
    if (Test-Path -LiteralPath $restartStderr) { Copy-Item -LiteralPath $restartStderr -Destination (Join-Path $EvidenceDir 'tauri-restart.err.log') -Force -ErrorAction SilentlyContinue }
    # The shell drains the backend's stderr into DATA_DIR/logs/backend-stderr.log
    # (bounded, redacted). Copy it before the synthetic runtime folder is removed,
    # so a restart failure still leaves the backend's own text in the evidence.
    $backendStderrResult = Copy-BackendStderrEvidence $DataDir $EvidenceDir
    $BackendStderrCopied = [bool]$backendStderrResult.copied
    if ($backendStderrResult.present) {
      Log ("backend-stderr.log present ({0} bytes); copied={1}{2}" -f $backendStderrResult.bytes, $backendStderrResult.copied, $(if ($backendStderrResult.error) { '; error: ' + $backendStderrResult.error } else { '' }))
    } else {
      Log 'no synthetic DATA_DIR/logs/backend-stderr.log was written by this run (no backend stderr line)'
    }
    Check 'backend-stderr-evidence' ((-not $backendStderrResult.present) -or $backendStderrResult.copied) `
      ("present={0}; copied={1}; bytes={2}{3}" -f $backendStderrResult.present, $backendStderrResult.copied, $backendStderrResult.bytes, $(if ($backendStderrResult.error) { '; error: ' + $backendStderrResult.error } else { '' }))
    if ($DiagnoseDone) {
      $diagnostic = [ordered]@{
        task = 'item283-h2-step1-diagnosis'
        cyclesRequested = $DiagnoseCycles
        healthSecondsPerCycle = $DiagnoseHealthSeconds
        cycles = @($DiagnoseRuns)
        targetedScenarios = @($DiagnoseScenarios)
      }
      $diagnostic | ConvertTo-Json -Depth 12 | Set-Content -Encoding utf8 (Join-Path $EvidenceDir 'restart-diagnostic.json')
    }
  } catch {
    Log "log copy error: $($_.Exception.Message)"
  }

  # Only this run's own runtime folder is ever removed, and only once its job is
  # empty. A pre-existing `.h1-runtime*` folder is never touched.
  try {
    $jobEmpty = ($JobActiveAtCleanup -eq 0) -or (($null -eq $JobActiveAtCleanup) -and (-not $LaunchReached))
    if (-not $RuntimeCreated) {
      Log 'no runtime folder was created, so none is removed'
    } elseif (-not (Test-Path -LiteralPath $Runtime)) {
      Check 'runtime-folder-cleanup' $false "this run's runtime folder disappeared without being removed here: $Runtime"
    } elseif (-not $jobEmpty) {
      Check 'runtime-folder-cleanup' $false ("job still has {0} live process(es); kept {1}" -f $JobActiveAtCleanup, $Runtime)
    } elseif (-not $Runtime.StartsWith($Repo, [System.StringComparison]::OrdinalIgnoreCase)) {
      Check 'runtime-folder-cleanup' $false "refusing to delete a folder outside the worktree: $Runtime"
    } else {
      Remove-Item -LiteralPath $Runtime -Recurse -Force
      Check 'runtime-folder-cleanup' (-not (Test-Path -LiteralPath $Runtime)) $Runtime
    }
    Check 'test-webview2-profile-removed' (-not (Test-Path -LiteralPath $WebViewData)) $WebViewData
  } catch {
    Check 'runtime-folder-cleanup' $false $_.Exception.Message
  }

  # Restore the caller's environment on every exit path: the path/home values
  # saved above (including ones the caller had set or left empty), and every
  # WEBVIEW2_* variable that existed at start. Values that did not exist stay
  # absent because Set-ProcessEnvironmentVariable removes a null.
  foreach ($pathName in $SyntheticPathVariableNames) {
    Set-ProcessEnvironmentVariable $pathName $SavedSyntheticPathVariables[$pathName]
  }
  Restore-WebView2Environment
  $env:ORCA_CONSOLE_ALLOWED_READ_ROOTS = $SavedAllowedReadRoots
  $env:PATH = $SavedPath
  foreach ($preloadName in $NodePreloadVariables) {
    Set-ProcessEnvironmentVariable $preloadName $SavedNodePreload[$preloadName]
  }

  $failed = @($Checks.Keys | Where-Object { -not $Checks[$_].ok })
  # H1-LISTS: report the first launch and the restart preflight with their own
  # removal lists; the last preflight no longer masks the first.
  $firstPreflight = @($PreflightHistory | Where-Object { $_.createRuntime } | Select-Object -First 1)[0]
  $restartPreflight = @($PreflightHistory | Where-Object { $_.prefix -eq 'restart-' } | Select-Object -First 1)[0]
  # The artifact and self-test both use this complete summary builder.
  $summary = New-H1HostSummary ([ordered]@{
    startedAt = $RunStart.ToUniversalTime().ToString('o'); port = $Port; probePort = $ProbePort
    healthTimeoutSeconds = $HealthTimeoutSeconds; cdpPort = $CdpPort; runtimeDir = $Runtime
    syntheticDataDir = $DataDir; syntheticFixtures = $Fixtures; syntheticHome = $HomeDir
    appPid = $AppPid; cargoPid = $CargoPid; launchReached = $LaunchReached
    lock = ("exclusive file lock {0} (FileShare.None), held through cleanup" -f $LockPath)
    job = 'anonymous job object with kill-on-close; cargo created suspended, assigned, then resumed'
    jobActiveAtCleanup = $JobActiveAtCleanup; jobPidsAtCleanup = $JobPidsAtCleanup
    runtimeCreated = $RuntimeCreated; hostStarted = $HostStarted; evidenceExit = $EvidenceExit
    forcedFailure = [bool]$FailAfterStart; selfTestOrcaCliProbe = [bool]$SelfTestOrcaCliProbe
    writeEvidence = [bool]$WriteEvidence; sanitizedPath = [bool]$SanitizedPath
    removedPathEntries = $OrcaCliDirsRemoved.Count; nodePreloadVariables = @($NodePreloadVariables)
    nodePreloadVariablesPresentAtStart = @($NodePreloadVariables | Where-Object { $null -ne $SavedNodePreload[$_] })
    gateOk = if ($orcaGate) { $orcaGate.ok } else { $null }
    gateResults = if ($orcaGate) { @($orcaGate.results | ForEach-Object { [ordered]@{ directory = $_.directory; exit = $_.probe.exit; reachable = if ($_.probe.parsed) { $_.probe.parsed.reachable } else { $null }; code = if ($_.probe.parsed) { $_.probe.parsed.code } else { $null }; nonceMatched = ($_.probe.parsed -and ($_.probe.nonceOccurrences -eq 1) -and ($_.probe.parsed.nonce -ceq $_.probe.nonce)); nodeOptionsPresent = if ($_.probe.parsed) { $_.probe.parsed.nodeOptionsPresent } else { $null } } }) } else { @() }
    selfTestGuards = [bool]$SelfTestGuards; selfTestGuardFailures = @($SelfTestGuardFailures)
    selfTestCallerDecoyTrace = $SelfTestCallerDecoyTrace; firstPreflight = $firstPreflight
    restartPreflight = $restartPreflight; preflightHistory = @($PreflightHistory)
    userDataFolder = if ($RuntimeCreated) { $WebViewData } else { $null }
    additionalBrowserArguments = if ($RuntimeCreated) { "--remote-debugging-port=$CdpPort" } else { $null }
    registryPolicyCheckedReadOnly = [bool]$RegistryPolicyProbeRan
    registryPolicyOk = if ($LastWebView2Policy) { [bool]$LastWebView2Policy.ok } else { $null }
    preflightRuns = $PreflightRuns
    syntheticPathCheckOk = if ($syntheticPathCheck) { [bool]$syntheticPathCheck.ok } else { $null }
    backendStderrCopied = $BackendStderrCopied
    h2WriteReportComplete = if ($H2WriteReport) { $H2WriteReport.ok } else { $null }
    h2RestartReportComplete = if ($H2RestartReport) { $H2RestartReport.ok } else { $null }
    firstCycle = $FirstCycle; restartAppPid = $RestartAppPid; restartEvidenceExit = $RestartEvidenceExit
    error = $RunError; preexistingRuntimeFolders = $PreexistingRuntimes
    realConsoleProcessesAtStart = @(@($BeforeProcesses) | Where-Object { $_ -and $_.name -eq 'orca-console.exe' }).Count
    checks = $Checks; passed = ($Checks.Count - $failed.Count); failed = $failed.Count; failedNames = $failed
  })
  $summary | ConvertTo-Json -Depth 6 | Set-Content -Encoding utf8 (Join-Path $EvidenceDir 'h1-host-summary.json')
  Log ("SUMMARY passed={0} failed={1} error={2}" -f $summary.passed, $summary.failed, $RunError)

  $Logs | Set-Content -Encoding utf8 $LogPath
  if ($RunError -or $failed.Count -gt 0) { $ExitCode = 1 }
}

# Release the worktree lock last: every deletion above happened while it was held.
if ($Lock) {
  $Lock.Dispose()
  $Lock = $null
}

exit $ExitCode
