# What this laptop is playing right now, from Windows' media controls (the same info as the volume flyout):
# one JSON line {title, artist, app, playing}, or {} when nothing reports. Read-only. Live mode uses the title
# as the show's neon sign. Prefers a session that is playing over a paused one.
#   powershell -NoProfile -File tools/now-playing.ps1
$ErrorActionPreference = 'Stop'
try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' } | Select-Object -First 1
  function Wait-Op($op, [type]$type) { $t = $asTask.MakeGenericMethod($type).Invoke($null, @($op)); [void]$t.Wait(3000); $t.Result }
  $null = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime]
  $mgr = Wait-Op ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])
  $best = $null
  foreach ($s in $mgr.GetSessions()) {
    $p = Wait-Op ($s.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])
    if (-not $p -or -not $p.Title) { continue }
    $playing = $s.GetPlaybackInfo().PlaybackStatus -eq [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionPlaybackStatus]::Playing
    $row = [ordered]@{ title = $p.Title; artist = $p.Artist; app = $s.SourceAppUserModelId; playing = $playing }
    if (-not $best -or ($playing -and -not $best.playing)) { $best = $row }
  }
  if ($best) { $best | ConvertTo-Json -Compress } else { '{}' }
} catch { '{}' }
