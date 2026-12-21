# stdin is one image. stdout is one new pixel-only image. No input paths,
# metadata, COM errors or PowerShell diagnostics belong on either stream.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$WarningPreference = 'SilentlyContinue'
$InformationPreference = 'SilentlyContinue'
try {
    if ($args.Count -ne 0 -and $args.Count -ne 2) { exit 1 }
    $detail = $args.Count -eq 2
    if ($detail) {
        $coordinate = '\A(?:0|[1-9][0-9]{0,2}|1000)\z'
        if ($args[0] -cnotmatch $coordinate -or $args[1] -cnotmatch $coordinate) { exit 1 }
        $x = [int]$args[0]
        $y = [int]$args[1]
    }
    Add-Type -AssemblyName System.Runtime.WindowsRuntime
    [void][Windows.Graphics.Imaging.BitmapDecoder,Windows.Foundation,ContentType=WindowsRuntime]
    [void][Windows.Graphics.Imaging.BitmapEncoder,Windows.Foundation,ContentType=WindowsRuntime]
    [void][Windows.Graphics.Imaging.BitmapTransform,Windows.Foundation,ContentType=WindowsRuntime]
    [void][Windows.Graphics.Imaging.SoftwareBitmap,Windows.Foundation,ContentType=WindowsRuntime]
    $asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
        $_.Name -eq 'AsTask' -and $_.GetGenericArguments().Count -eq 1 -and
        $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name.StartsWith('IAsyncOperation')
    } | Select-Object -First 1
    $asAction = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
        $_.Name -eq 'AsTask' -and !$_.IsGenericMethod -and
        $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction'
    } | Select-Object -First 1
    function Wait-BitmapResult($operation, [type]$type) {
        $task = $asTask.MakeGenericMethod($type).Invoke($null, @($operation))
        return $task.GetAwaiter().GetResult()
    }
    $memory = [IO.MemoryStream]::new()
    $source = [Console]::OpenStandardInput()
    $buffer = [byte[]]::new(65536)
    while (($count = $source.Read($buffer, 0, $buffer.Length)) -gt 0) {
        if ($memory.Length + $count -gt 20MB) { exit 1 }
        $memory.Write($buffer, 0, $count)
    }
    $memory.Position = 0
    $stream = [System.IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($memory)
    $decoder = Wait-BitmapResult ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
    $width = [double]$decoder.PixelWidth
    $height = [double]$decoder.PixelHeight
    if (!$width -or !$height -or $width * $height -gt 64000000 -or $decoder.FrameCount -ne 1) { exit 1 }
    $jpeg = [Windows.Graphics.Imaging.BitmapEncoder]::JpegEncoderId
    $png = [Windows.Graphics.Imaging.BitmapEncoder]::PngEncoderId
    $preserveAlpha = $decoder.DecoderInformation.CodecId -ne [Windows.Graphics.Imaging.BitmapDecoder]::JpegDecoderId
    $edges = 2560, 1920, 1440, 1024
    if ($detail) {
        [void][Windows.Graphics.Imaging.BitmapBounds,Windows.Foundation,ContentType=WindowsRuntime]
        [void][Windows.Graphics.Imaging.PixelDataProvider,Windows.Foundation,ContentType=WindowsRuntime]
        # Bounds are applied after rotation/flipping. Coordinates refer to the
        # same oriented page the caller saw in the standard preview.
        # https://learn.microsoft.com/en-us/uwp/api/windows.graphics.imaging.bitmaptransform.bounds
        $w = [double]$decoder.OrientedPixelWidth
        $h = [double]$decoder.OrientedPixelHeight
        if (!$w -or !$h -or $w * $h -ne $width * $height) { exit 1 }
        $edges = 1536, 1280, 1024, 768
    }
    foreach ($edge in $edges) {
        $image = $encoded = $destination = $null
        try {
            $transform = [Windows.Graphics.Imaging.BitmapTransform]::new()
            if ($detail) {
                # On a size retry, shrink only the window. Never scale the pixels.
                $cw = [Math]::Min($w, [double]$edge)
                $ch = [Math]::Min($h, [Math]::Floor($edge * 2.0 / 3.0))
                $bounds = [Windows.Graphics.Imaging.BitmapBounds]::new()
                $bounds.X = [uint32][Math]::Max(0.0, [Math]::Min($w - $cw, [Math]::Floor($w * $x / 1000.0 - $cw / 2.0)))
                $bounds.Y = [uint32][Math]::Max(0.0, [Math]::Min($h - $ch, [Math]::Floor($h * $y / 1000.0 - $ch / 2.0)))
                $bounds.Width = [uint32]$cw
                $bounds.Height = [uint32]$ch
                $transform.Bounds = $bounds
                $pixelFormat = [Windows.Graphics.Imaging.BitmapPixelFormat]::Rgba8
                $alpha = [Windows.Graphics.Imaging.BitmapAlphaMode]::Straight
                $operation = $decoder.GetPixelDataAsync($pixelFormat, $alpha, $transform,
                    [Windows.Graphics.Imaging.ExifOrientationMode]::RespectExifOrientation,
                    [Windows.Graphics.Imaging.ColorManagementMode]::DoNotColorManage)
                $provider = Wait-BitmapResult $operation ([Windows.Graphics.Imaging.PixelDataProvider])
                $pixels = $provider.DetachPixelData()
                if ($pixels.Length -ne $cw * $ch * 4) { exit 1 }
            } else {
                $scale = [Math]::Min(1.0, $edge / [Math]::Max($width, $height))
                $transform.ScaledWidth = [uint32][Math]::Max(1.0, [Math]::Round($width * $scale))
                $transform.ScaledHeight = [uint32][Math]::Max(1.0, [Math]::Round($height * $scale))
                $alpha = if ($preserveAlpha) { [Windows.Graphics.Imaging.BitmapAlphaMode]::Premultiplied } else { [Windows.Graphics.Imaging.BitmapAlphaMode]::Ignore }
                $operation = $decoder.GetSoftwareBitmapAsync([Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8,
                    $alpha, $transform, [Windows.Graphics.Imaging.ExifOrientationMode]::RespectExifOrientation,
                    [Windows.Graphics.Imaging.ColorManagementMode]::ColorManageToSRgb)
                $image = Wait-BitmapResult $operation ([Windows.Graphics.Imaging.SoftwareBitmap])
            }
            $encoded = [IO.MemoryStream]::new()
            $destination = [System.IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($encoded)
            $format = if ($detail -or $preserveAlpha) { $png } else { $jpeg }
            $encoder = Wait-BitmapResult ([Windows.Graphics.Imaging.BitmapEncoder]::CreateAsync($format, $destination)) ([Windows.Graphics.Imaging.BitmapEncoder])
            if ($detail) {
                $encoder.SetPixelData($pixelFormat, $alpha, [uint32]$cw, [uint32]$ch, 96.0, 96.0, $pixels)
            } else {
                $encoder.SetSoftwareBitmap($image)
            }
            $flush = $asAction.Invoke($null, @($encoder.FlushAsync()))
            [void]$flush.GetAwaiter().GetResult()
            if ($encoded.Length -gt 0 -and $encoded.Length -le 2800KB) {
                $data = $encoded.ToArray()
                [Console]::OpenStandardOutput().Write($data, 0, $data.Length)
                exit 0
            }
        } finally {
            if ($image) { $image.Dispose() }
            if ($destination) { $destination.Dispose() }
            if ($encoded) { $encoded.Dispose() }
        }
    }
    exit 1
} catch { exit 1 }
finally {
    if ($stream) { $stream.Dispose() }
    if ($memory) { $memory.Dispose() }
}
