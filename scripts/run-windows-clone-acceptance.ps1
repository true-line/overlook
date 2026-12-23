param(
    [ValidateSet('Run', 'Attach', 'Detach')][string]$Operation = 'Run',
    [ValidateSet('NTFS', 'exFAT', 'FAT32')][string]$FileSystem = 'NTFS',
    [string]$ImagePath,
    [string]$MountPath
)

$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:RUNNER_OS -ne 'Windows') {
    throw 'Clone acceptance requires a disposable GitHub-hosted Windows runner.'
}

function Get-FixturePartition([string]$Path) {
    $disk = Get-DiskImage -ImagePath $Path | Get-Disk
    Get-Partition -DiskNumber $disk.Number | Where-Object GptType -eq '{ebd0a0a2-b9e5-4433-87c0-68b6b72699c7}'
}

function Add-FixtureMount([string]$Path, [string]$Destination) {
    $partition = Get-FixturePartition $Path
    if (@($partition).Count -ne 1) { throw 'Expected one data partition on the fixture disk image.' }
    $access = $Destination.TrimEnd('\') + '\'
    if ($access -notin $partition.AccessPaths) {
        $partition | Add-PartitionAccessPath -AccessPath $access
    }
}

if ($Operation -ne 'Run') {
    $fixtureRoot = Split-Path -Parent $ImagePath
    if ((Split-Path -Parent $fixtureRoot) -ne $env:RUNNER_TEMP -or
        (Split-Path -Leaf $fixtureRoot) -notmatch '^overlook-clone-[a-f0-9]{32}$' -or
        (Split-Path -Leaf $ImagePath) -ne 'fixture.vhd' -or $MountPath -ne (Join-Path $fixtureRoot 'mount')) {
        throw 'Refusing to mount or detach a disk outside the clone fixture.'
    }
    if ($Operation -eq 'Attach') {
        Mount-DiskImage -ImagePath $ImagePath -NoDriveLetter | Out-Null
        Add-FixtureMount $ImagePath $MountPath
    } else {
        Dismount-DiskImage -ImagePath $ImagePath | Out-Null
    }
    exit 0
}

$fixtureRoot = Join-Path $env:RUNNER_TEMP ("overlook-clone-" + [Guid]::NewGuid().ToString('N'))
$ImagePath = Join-Path $fixtureRoot 'fixture.vhd'
$MountPath = Join-Path $fixtureRoot 'mount'
$diskpartScript = Join-Path $fixtureRoot 'create-vhd.txt'
New-Item -ItemType Directory -Path $fixtureRoot, $MountPath | Out-Null
try {
    Set-Content -LiteralPath $diskpartScript -Value "create vdisk file=`"$ImagePath`" maximum=256 type=expandable" -Encoding Ascii
    & diskpart.exe /s $diskpartScript
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $ImagePath -PathType Leaf)) {
        throw 'Could not create the disposable VHD.'
    }
    $disk = Mount-DiskImage -ImagePath $ImagePath -NoDriveLetter -PassThru | Get-Disk
    if (@($disk).Count -ne 1 -or $disk.PartitionStyle -ne 'RAW') { throw 'The fixture did not mount as a new RAW disk.' }
    Initialize-Disk -InputObject $disk -PartitionStyle GPT
    $partition = New-Partition -DiskNumber $disk.Number -UseMaximumSize
    Format-Volume -Partition $partition -FileSystem $FileSystem -NewFileSystemLabel OVLCLONE -Confirm:$false | Out-Null
    Add-FixtureMount $ImagePath $MountPath

    $env:OVERLOOK_CLONE_DISK_IMAGE = $ImagePath
    $env:OVERLOOK_CLONE_DISK_MOUNT = $MountPath
    $env:OVERLOOK_CLONE_DISK_FORMAT = $FileSystem
    Write-Output "Running clone acceptance on a disposable $FileSystem image."
    if ($FileSystem -eq 'NTFS') {
        npm run test:e2e:inner -- tests/e2e/library-clone.spec.ts
    } else {
        npm run test:e2e:inner -- tests/e2e/library-clone.spec.ts --grep 'mounted disk image|credential storage|FAT atomic publication'
    }
    exit $LASTEXITCODE
} finally {
    if ((Test-Path -LiteralPath $ImagePath) -and (Get-DiskImage -ImagePath $ImagePath).Attached) {
        Dismount-DiskImage -ImagePath $ImagePath | Out-Null
    }
    $resolvedFixture = (Resolve-Path -LiteralPath $fixtureRoot).Path
    $resolvedParent = (Resolve-Path -LiteralPath $env:RUNNER_TEMP).Path
    if ((Split-Path -Parent $resolvedFixture) -ne $resolvedParent -or (Split-Path -Leaf $resolvedFixture) -notmatch '^overlook-clone-[a-f0-9]{32}$') {
        throw 'Refusing to delete a path outside the disposable clone fixture.'
    }
    Remove-Item -LiteralPath $resolvedFixture -Recurse -Force
}
