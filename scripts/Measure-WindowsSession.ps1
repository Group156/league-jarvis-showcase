#requires -Version 7.0
<#
Windows only. Run from the repository root after building the release host:
  pwsh -File scripts/Measure-WindowsSession.ps1 -HostPath C:\jarvis\league-jarvis-host.exe -Samples 60 -ConsentLocalProcessing
For synthetic CI only, add -Replay C:\jarvis\fixtures\synthetic-session.json.
Prints one JSON result; creates no reports or gameplay recordings. CPU is measured
at the last observed sample, not guaranteed complete lifetime CPU. Working set
peaks are sampled, and do not measure frame rate or game performance impact.
Job ownership and struct layout follow Microsoft's Win32 documentation:
https://learn.microsoft.com/en-us/windows/win32/procthread/job-objects
https://learn.microsoft.com/en-us/windows/win32/api/winnt/ns-winnt-jobobject_extended_limit_information
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string] $HostPath,
    [ValidateRange(1, 3600)][int] $Samples = 60,
    [switch] $ConsentLocalProcessing,
    [string] $Replay
)

$ErrorActionPreference = 'Stop'
$supervisor = $null
$supervisorStarted = $false
$nativeProcess = $null
$ownedJob = $null
$succeeded = $false
$failureCode = 'measurement_failed'
$failureStage = 'preflight'
$primaryFailureCode = $null
$nativeErrorCode = $null

function New-SampleSummary {
    return @{ samples = 0; cpuSecondsAtLastSample = $null; sampledPeakWorkingSetBytes = $null }
}

function Add-ProcessSample($Target, $Summary) {
    try {
        $Target.Refresh()
        if ($Target.HasExited) { return }
        $cpu = $Target.TotalProcessorTime.TotalSeconds
        $memory = $Target.WorkingSet64
        $Summary.samples += 1
        $Summary.cpuSecondsAtLastSample = $cpu
        if ($null -eq $Summary.sampledPeakWorkingSetBytes -or $memory -gt $Summary.sampledPeakWorkingSetBytes) {
            $Summary.sampledPeakWorkingSetBytes = $memory
        }
    } catch {
        # A process can exit between Refresh and the property read. Do not invent a sample.
    }
}

function Stop-OwnedProcess($Target, [bool] $JobWasClosed) {
    if ($null -eq $Target) { return $true }
    try {
        # Before job attachment the stdin gate prevents any child creation.
        # Afterwards job closure already terminates the entire owned tree.
        if (!$Target.HasExited -and !$JobWasClosed) { $Target.Kill() }
        return $Target.WaitForExit(3000)
    } catch {
        try { return $Target.HasExited } catch { return $false }
    }
}

try {
    if (!$IsWindows) { $failureCode = 'windows_required'; throw 'stop' }
    if (!$Replay -and !$ConsentLocalProcessing) { $failureCode = 'consent_required'; throw 'stop' }
    if (![IO.Path]::IsPathFullyQualified($HostPath)) { $failureCode = 'absolute_host_required'; throw 'stop' }
    $hostItem = Get-Item -LiteralPath $HostPath -Force
    if ($hostItem.PSIsContainer -or ($hostItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        $failureCode = 'invalid_host'; throw 'stop'
    }
    if ($Replay) {
        if (![IO.Path]::IsPathFullyQualified($Replay)) { $failureCode = 'absolute_replay_required'; throw 'stop' }
        $replayItem = Get-Item -LiteralPath $Replay -Force
        if ($replayItem.PSIsContainer) { $failureCode = 'invalid_replay'; throw 'stop' }
    }
    $nodePath = (Get-Command node -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    $repositoryRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
    $entryPath = Join-Path $PSScriptRoot 'validate-session.mjs'
    if (!(Test-Path -LiteralPath $entryPath -PathType Leaf)) { $failureCode = 'diagnostic_missing'; throw 'stop' }

    # Drain both pipes continuously without retaining unlimited output, including
    # while CIM is running. No event handlers or shell command interpolation.
    $failureStage = 'compile_helpers'
    if ($null -eq ('LeagueJarvis.BoundedTextCapture' -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Text;
using System.Threading.Tasks;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
namespace LeagueJarvis {
    public static class BoundedTextCapture {
        public static async Task<string> Read(StreamReader reader, int limit) {
            var result = new StringBuilder();
            var buffer = new char[2048];
            while (true) {
                int count = await reader.ReadAsync(buffer, 0, buffer.Length).ConfigureAwait(false);
                if (count == 0) return result.ToString();
                if (result.Length > limit - count) throw new InvalidDataException("output_limit");
                result.Append(buffer, 0, count);
            }
        }
    }
    public static class OwnedJob {
        [StructLayout(LayoutKind.Sequential)]
        private struct BasicLimits {
            public long PerProcessTime, PerJobTime;
            public uint Flags;
            public UIntPtr MinimumWorkingSet, MaximumWorkingSet;
            public uint ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint Priority, SchedulingClass;
        }
        [StructLayout(LayoutKind.Sequential)]
        private struct IoCounters {
            public ulong ReadOperations, WriteOperations, OtherOperations;
            public ulong ReadBytes, WriteBytes, OtherBytes;
        }
        [StructLayout(LayoutKind.Sequential)]
        private struct ExtendedLimits {
            public BasicLimits Basic;
            public IoCounters Io;
            public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
        }
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern SafeFileHandle CreateJobObject(IntPtr attributes, string name);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetInformationJobObject(SafeFileHandle job, int infoClass, ref ExtendedLimits limits, uint length);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool AssignProcessToJobObject(SafeFileHandle job, SafeProcessHandle process);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool IsProcessInJob(SafeProcessHandle process, SafeFileHandle job, out bool result);
        public static bool Contains(SafeFileHandle job, SafeProcessHandle process) {
            bool result;
            return IsProcessInJob(process, job, out result) && result;
        }
        public static SafeFileHandle Attach(SafeProcessHandle process) {
            var job = CreateJobObject(IntPtr.Zero, null);
            try {
                var limits = new ExtendedLimits();
                limits.Basic.Flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE.
                if (job.IsInvalid || !SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf<ExtendedLimits>())
                    || !AssignProcessToJobObject(job, process)) throw new InvalidOperationException("job_unavailable");
                return job;
            } catch { job.Dispose(); throw; }
        }
    }
}
'@
    }

    $failureStage = 'configure_process'
    $launch = [Diagnostics.ProcessStartInfo]::new()
    $launch.FileName = $nodePath
    $launch.WorkingDirectory = $repositoryRoot
    $launch.UseShellExecute = $false
    $launch.CreateNoWindow = $true
    $launch.RedirectStandardOutput = $true
    $launch.RedirectStandardError = $true
    $launch.RedirectStandardInput = $true
    $launch.StandardInputEncoding = [Text.UTF8Encoding]::new($false, $true)
    $launch.StandardOutputEncoding = [Text.UTF8Encoding]::new($false, $true)
    $launch.StandardErrorEncoding = [Text.UTF8Encoding]::new($false, $true)
    $launch.Environment.Clear()
    foreach ($allowedName in @('SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'LANG')) {
        $allowedValue = [Environment]::GetEnvironmentVariable($allowedName)
        if ($null -ne $allowedValue) { $launch.Environment[$allowedName] = $allowedValue }
    }
    foreach ($argument in @($entryPath, '--host', $hostItem.FullName, '--measurement-gate')) {
        $launch.ArgumentList.Add($argument)
    }
    if ($Replay) {
        $launch.ArgumentList.Add('--replay')
        $launch.ArgumentList.Add($replayItem.FullName)
    } else {
        $launch.ArgumentList.Add('--samples')
        $launch.ArgumentList.Add($Samples.ToString())
        $launch.ArgumentList.Add('--consent-local-processing')
    }
    $supervisor = [Diagnostics.Process]::new()
    $supervisor.StartInfo = $launch
    $failureStage = 'start_process'
    if (!$supervisor.Start()) { $failureCode = 'start_failed'; throw 'stop' }
    $supervisorStarted = $true
    # Acquire and retain the handle so cleanup refers to the process we launched.
    $failureStage = 'acquire_process_handle'
    [void] $supervisor.SafeHandle
    # The CLI cannot spawn native children until this handshake completes. The
    # non-inherited, unnamed job owns all descendants even if the parent crashes.
    $failureCode = 'job_unavailable'
    $failureStage = 'attach_job'
    $ownedJob = [LeagueJarvis.OwnedJob]::Attach($supervisor.SafeHandle)
    $failureCode = 'measurement_failed'
    $failureStage = 'open_measurement_gate'
    $supervisor.StandardInput.Write("start`n")
    $supervisor.StandardInput.Flush()
    $supervisor.StandardInput.Close()
    $failureStage = 'drain_output'
    $stdoutTask = [LeagueJarvis.BoundedTextCapture]::Read($supervisor.StandardOutput, 65536)
    $stderrTask = [LeagueJarvis.BoundedTextCapture]::Read($supervisor.StandardError, 8192)
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $deadlineSeconds = if ($Replay) { 30 } else { $Samples + 20 }
    $supervisorSummary = New-SampleSummary
    $nativeSummary = New-SampleSummary
    $discoveryAvailable = $true

    $failureStage = 'sample_processes'
    while (!$supervisor.HasExited) {
        if ($clock.Elapsed.TotalSeconds -gt $deadlineSeconds) { $failureCode = 'deadline_exceeded'; throw 'stop' }
        if ($stdoutTask.IsFaulted -or $stderrTask.IsFaulted) { $failureCode = 'invalid_output'; throw 'stop' }
        Add-ProcessSample $supervisor $supervisorSummary
        if ($null -eq $nativeProcess -and $discoveryAvailable) {
            try {
                $candidates = @(Get-CimInstance -ClassName Win32_Process -Filter "ParentProcessId = $($supervisor.Id)" -OperationTimeoutSec 2 -ErrorAction Stop)
                foreach ($candidate in $candidates) {
                    if (![string]::Equals($candidate.ExecutablePath, $hostItem.FullName, [StringComparison]::OrdinalIgnoreCase)) { continue }
                    $found = $null
                    try {
                        $found = [Diagnostics.Process]::GetProcessById([int] $candidate.ProcessId)
                        [void] $found.SafeHandle
                        # Retain only a process in our job: never trust a recycled PID.
                        $owned = [LeagueJarvis.OwnedJob]::Contains($ownedJob, $found.SafeHandle)
                        if (!$found.HasExited -and $owned -and [string]::Equals($found.MainModule.FileName, $hostItem.FullName, [StringComparison]::OrdinalIgnoreCase)) {
                            $nativeProcess = $found
                            $found = $null
                            break
                        }
                    } catch {
                        # Short-lived replay hosts may disappear before discovery.
                    } finally {
                        if ($null -ne $found) { $found.Dispose() }
                    }
                }
            } catch { $discoveryAvailable = $false }
        }
        if ($null -ne $nativeProcess) { Add-ProcessSample $nativeProcess $nativeSummary }
        # WaitForExit gives fast completion without a mandatory extra one-second delay.
        [void] $supervisor.WaitForExit(1000)
    }
    $failureStage = 'read_report'
    if (!$stdoutTask.Wait(3000) -or !$stderrTask.Wait(3000)) { $failureCode = 'output_incomplete'; throw 'stop' }
    if ($supervisor.ExitCode -ne 0 -or $stderrTask.Result.Length -ne 0) { $failureCode = 'diagnostic_failed'; throw 'stop' }
    if ($null -ne $nativeProcess -and !$nativeProcess.HasExited) { $failureCode = 'native_still_running'; throw 'stop' }
    $document = [Text.Json.JsonDocument]::Parse([string] $stdoutTask.Result)
    try {
        if ($document.RootElement.ValueKind -ne [Text.Json.JsonValueKind]::Object) { $failureCode = 'invalid_report'; throw 'stop' }
    } finally { $document.Dispose() }
    $diagnostic = ConvertFrom-Json -InputObject $stdoutTask.Result -AsHashtable -Depth 32
    if ($diagnostic.status -notin @('completed', 'stopped')) { $failureCode = 'invalid_report'; throw 'stop' }
    $result = [ordered]@{
        schemaVersion = 1
        status = $diagnostic.status
        origin = $(if ($Replay) { 'replay' } else { 'live' })
        elapsedSeconds = $clock.Elapsed.TotalSeconds
        nominalSamplingIntervalMs = 1000
        cpuMeasurement = 'process_total_cpu_at_last_sample_incomplete_lifetime'
        memoryMeasurement = 'sampled_peak_working_set_not_total_allocations'
        excludedOverhead = 'powershell_wrapper_and_local_cim_sampling'
        nativeDiscoveryAvailable = $discoveryAvailable
        supervisor = $supervisorSummary
        nativeHost = $nativeSummary
        diagnostic = $diagnostic
    }
    $succeeded = $true
} catch {
    # Preserve static failure context before cleanup; never echo exceptions or child output.
    $primaryFailureCode = $failureCode
    $underlying = $_.Exception
    for ($depth = 0; $depth -lt 4 -and $null -ne $underlying; $depth++) {
        if ($underlying -is [ComponentModel.Win32Exception]) { $nativeErrorCode = $underlying.NativeErrorCode; break }
        $underlying = $underlying.InnerException
    }
} finally {
    # Closing this handle terminates only processes assigned to our private job.
    if ($null -ne $ownedJob) { $ownedJob.Dispose() }
    $supervisorStopped = if ($supervisorStarted) { Stop-OwnedProcess $supervisor ($null -ne $ownedJob) } else { $true }
    $nativeStopped = Stop-OwnedProcess $nativeProcess ($null -ne $ownedJob)
    if (!$supervisorStopped -or !$nativeStopped) { $succeeded = $false; $failureCode = 'stop_unconfirmed' }
    if ($null -ne $nativeProcess) { $nativeProcess.Dispose() }
    if ($null -ne $supervisor) { $supervisor.Dispose() }
}

if (!$succeeded) {
    [Console]::Error.WriteLine("league_jarvis_measurement: $failureCode; stage=$failureStage; primary=$primaryFailureCode; nativeError=$nativeErrorCode")
    exit 1
}
$result | ConvertTo-Json -Depth 32 -Compress

# Also set LASTEXITCODE when invoked by another PowerShell script via &.
exit 0
