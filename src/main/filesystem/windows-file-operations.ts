import { spawn } from 'node:child_process';
import path from 'node:path';
import { createInterface } from 'node:readline';
// Node's rename replaces the destination on Windows. Calling the OS without
// REPLACE_EXISTING or COPY_ALLOWED gives us a same-volume, no-replace move.
// Keep one worker for a burst of operations so a FAT clone does not start
// PowerShell or compile the interop each time it writes an original.
const workerScript = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using Microsoft.Win32.SafeHandles;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;

public static class OverlookFilesystem {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
  static extern bool MoveFileExW(string source, string destination, uint flags);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
  static extern bool GetVolumePathNameW(string path, StringBuilder root, uint capacity);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
  static extern bool GetVolumeNameForVolumeMountPointW(string root, StringBuilder name, uint capacity);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
  static extern bool GetVolumeInformationW(string root, System.IntPtr name, uint nameCapacity,
    System.IntPtr serial, System.IntPtr maxComponentLength, System.IntPtr flags, StringBuilder format, uint capacity);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
  static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string sddl, uint revision,
    out System.IntPtr descriptor, System.IntPtr size);
  [DllImport("advapi32.dll", ExactSpelling = true, SetLastError = true)]
  static extern bool GetSecurityDescriptorDacl(System.IntPtr descriptor, out bool present,
    out System.IntPtr acl, out bool defaulted);
  [DllImport("advapi32.dll", ExactSpelling = true)]
  static extern uint SetSecurityInfo(SafeFileHandle handle, uint objectType, uint information,
    System.IntPtr owner, System.IntPtr group, System.IntPtr dacl, System.IntPtr sacl);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
  static extern SafeFileHandle CreateFileW(string path, uint access, uint share, System.IntPtr security,
    uint disposition, uint flags, System.IntPtr template);
  [DllImport("kernel32.dll", ExactSpelling = true)]
  static extern System.IntPtr LocalFree(System.IntPtr memory);

  public static void Move(string source, string destination) {
    const uint MOVEFILE_WRITE_THROUGH = 8;
    if (!MoveFileExW(source, destination, MOVEFILE_WRITE_THROUGH))
      throw new Win32Exception(Marshal.GetLastWin32Error());
  }

  public static void MakePrivate(string directory) {
    const uint DACL_SECURITY_INFORMATION = 0x00000004;
    const uint PROTECTED_DACL_SECURITY_INFORMATION = 0x80000000;
    const uint READ_CONTROL = 0x00020000;
    const uint WRITE_DAC = 0x00040000;
    const uint FILE_SHARE_READ_WRITE_DELETE = 7;
    const uint OPEN_EXISTING = 3;
    const uint FILE_FLAG_BACKUP_SEMANTICS = 0x02000000;
    const uint FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000;
    const uint SE_FILE_OBJECT = 1;
    using (var current = WindowsIdentity.GetCurrent()) {
      // Protect and replace the DACL, granting inheritable full control to this user.
      string sddl = "D:P(A;OICI;FA;;;" + current.User.Value + ")";
      System.IntPtr descriptor;
      if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, out descriptor, System.IntPtr.Zero))
        throw new Win32Exception(Marshal.GetLastWin32Error());
      try {
        bool present, defaulted;
        System.IntPtr dacl;
        if (!GetSecurityDescriptorDacl(descriptor, out present, out dacl, out defaulted))
          throw new Win32Exception(Marshal.GetLastWin32Error());
        if (!present || dacl == System.IntPtr.Zero)
          throw new Win32Exception(1336); // ERROR_INVALID_ACL
        using (var handle = CreateFileW(directory, READ_CONTROL | WRITE_DAC, FILE_SHARE_READ_WRITE_DELETE,
          System.IntPtr.Zero, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, System.IntPtr.Zero)) {
          if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
          uint status = SetSecurityInfo(handle, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            System.IntPtr.Zero, System.IntPtr.Zero, dacl, System.IntPtr.Zero);
          if (status != 0) throw new Win32Exception((int)status);
        }
      } finally {
        LocalFree(descriptor);
      }
    }
  }

  static string VolumeRoot(string path) {
    var root = new StringBuilder(32768);
    if (!GetVolumePathNameW(path, root, (uint)root.Capacity))
      throw new Win32Exception(Marshal.GetLastWin32Error());
    return root.ToString();
  }

  public static string Format(string path) {
    var format = new StringBuilder(260);
    if (!GetVolumeInformationW(VolumeRoot(path), System.IntPtr.Zero, 0, System.IntPtr.Zero,
          System.IntPtr.Zero, System.IntPtr.Zero, format, (uint)format.Capacity))
      throw new Win32Exception(Marshal.GetLastWin32Error());
    return format.ToString();
  }

  public static string Identity(string path) {
    var name = new StringBuilder(260);
    if (!GetVolumeNameForVolumeMountPointW(VolumeRoot(path), name, (uint)name.Capacity))
      throw new Win32Exception(Marshal.GetLastWin32Error());
    return name.ToString();
  }
}
'@
function Decode-Path($encoded) { [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($encoded)) }
while ($null -ne ($line = [Console]::ReadLine())) {
  $id, $operation, $source, $destination = $line.Split(' ')
  try {
    $result = ''
    if ($operation -eq 'move') { [OverlookFilesystem]::Move((Decode-Path $source), (Decode-Path $destination)) }
    elseif ($operation -eq 'format') { $result = [OverlookFilesystem]::Format((Decode-Path $source)) }
    elseif ($operation -eq 'identity') { $result = [OverlookFilesystem]::Identity((Decode-Path $source)) }
    elseif ($operation -eq 'private') { [OverlookFilesystem]::MakePrivate((Decode-Path $source)) }
    else { throw 'Unknown filesystem operation' }
    [Console]::WriteLine("$id OK $result")
  } catch {
    $failure = $_.Exception.GetBaseException()
    $code = if ($failure -is [ComponentModel.Win32Exception]) { $failure.NativeErrorCode } else { 0 }
    [Console]::WriteLine("$id ERROR $code")
  }
}
`;
export class WindowsFileOperationError extends Error {
  override readonly name = 'WindowsFileOperationError';
  readonly code: 'EEXIST' | 'EFBIG' | 'EIO';
  constructor(readonly win32Code: number) {
    super(`Windows filesystem operation failed (${win32Code}).`);
    // ERROR_FILE_EXISTS, ERROR_ALREADY_EXISTS, ERROR_FILE_TOO_LARGE.
    this.code = win32Code === 80 || win32Code === 183 ? 'EEXIST' : win32Code === 223 ? 'EFBIG' : 'EIO';
  }
}
type Request = { readonly resolve: (result: string) => void; readonly reject: (error: Error) => void; readonly timeout: NodeJS.Timeout };

let currentWorker: WindowsFileWorker | undefined;
class WindowsFileWorker {
  private readonly child = spawn(
    path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(workerScript, 'utf16le').toString('base64')],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] },
  );
  private readonly pending = new Map<number, Request>();
  private idle: NodeJS.Timeout | undefined;
  private nextId = 0;
  constructor() {
    createInterface({ input: this.child.stdout }).on('line', (line) => this.reply(line));
    this.child.once('error', () => this.fail());
    this.child.once('exit', () => this.fail());
    this.child.stdin.on('error', () => this.fail());
  }
  run(operation: 'move' | 'format' | 'identity' | 'private', ...paths: string[]): Promise<string> {
    clearTimeout(this.idle);
    const id = ++this.nextId;
    const arguments_ = paths.map((entry) => Buffer.from(path.toNamespacedPath(entry), 'utf8').toString('base64'));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, timeout: setTimeout(() => this.fail(), 30_000) });
      this.child.stdin.write([id, operation, ...arguments_].join(' ') + '\n');
    });
  }
  private reply(line: string): void {
    const [id, status, result] = line.split(' ');
    const request = this.pending.get(Number(id));
    if (request === undefined) return;
    clearTimeout(request.timeout);
    this.pending.delete(Number(id));
    if (status === 'OK') request.resolve(result ?? '');
    else request.reject(new WindowsFileOperationError(Number(result) || 0));
    if (this.pending.size === 0) this.idle = setTimeout(() => this.close(), 2_000).unref();
  }
  private close(): void {
    if (currentWorker === this) currentWorker = undefined;
    this.child.stdin.end();
  }
  private fail(): void {
    clearTimeout(this.idle);
    this.close();
    this.child.kill();
    for (const request of this.pending.values()) {
      clearTimeout(request.timeout);
      request.reject(new WindowsFileOperationError(0));
    }
    this.pending.clear();
  }
}
export async function moveWindowsFileExclusive(source: string, destination: string): Promise<void> {
  await (currentWorker ??= new WindowsFileWorker()).run('move', source, destination);
}
export function windowsVolumeFormat(directory: string): Promise<string> {
  return (currentWorker ??= new WindowsFileWorker()).run('format', directory);
}

export function windowsVolumeIdentity(directory: string): Promise<string> {
  return (currentWorker ??= new WindowsFileWorker()).run('identity', directory);
}
export async function makeWindowsDirectoryPrivate(directory: string): Promise<void> {
  await (currentWorker ??= new WindowsFileWorker()).run('private', directory);
}
