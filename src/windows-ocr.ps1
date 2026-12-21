# In-memory WinRT OCR. One ASCII Base64 image per input line, one prefixed
# UTF-8 Base64 transcription per output line. Never print an exception.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$WarningPreference = 'SilentlyContinue'
$InformationPreference = 'SilentlyContinue'
try {
    Add-Type -AssemblyName System.Runtime.WindowsRuntime
    [void][Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime]
    [void][Windows.Media.Ocr.OcrResult,Windows.Foundation,ContentType=WindowsRuntime]
    [void][Windows.Graphics.Imaging.BitmapDecoder,Windows.Foundation,ContentType=WindowsRuntime]
    [void][Windows.Graphics.Imaging.SoftwareBitmap,Windows.Foundation,ContentType=WindowsRuntime]
    $asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
        $_.Name -eq 'AsTask' -and $_.GetGenericArguments().Count -eq 1 -and
        $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name.StartsWith('IAsyncOperation')
    } | Select-Object -First 1
    function Wait-ImageOperation($operation, [type]$resultType) {
        $task = $asTask.MakeGenericMethod($resultType).Invoke($null, @($operation))
        return $task.GetAwaiter().GetResult()
    }
    $language = [Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages |
        Where-Object { $_.LanguageTag -like 'zh-Hans*' } | Select-Object -First 1
    $engine = if ($language) {
        [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($language)
    } else {
        [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
    }
    if (!$engine -or !$asTask) { exit 11 }
} catch { exit 11 }

$count = 0
$inputSize = 0
$length = 0
try {
    while ($null -ne ($encoded = [Console]::In.ReadLine())) {
        $count++
        $inputSize += $encoded.Length
        if ($count -gt 6 -or !$encoded.Length -or $encoded.Length -gt 7MB -or $inputSize -gt 24MB) { exit 13 }
        $memory = $stream = $bitmap = $null
        try {
            $memory = [IO.MemoryStream]::new([Convert]::FromBase64String($encoded), $false)
            $stream = [System.IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($memory)
            $decoder = Wait-ImageOperation ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
            if ($decoder.FrameCount -ne 1 -or $decoder.PixelWidth -gt 4096 -or $decoder.PixelHeight -gt 4096 -or
                $decoder.PixelWidth * $decoder.PixelHeight -gt 9000000) { exit 12 }
            $operation = $decoder.GetSoftwareBitmapAsync([Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8,
                [Windows.Graphics.Imaging.BitmapAlphaMode]::Premultiplied)
            $bitmap = Wait-ImageOperation $operation ([Windows.Graphics.Imaging.SoftwareBitmap])
            $result = Wait-ImageOperation ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
            $lines = foreach ($line in $result.Lines) {
                if ($line.Text.Trim()) { $line.Text.Trim() }
            }
            $text = $lines -join [char]10
            if ($text.Length -and $length) { $length += 2 }
            $length += $text.Length
            if ($length -gt 50000) { exit 13 }
            [Console]::Out.WriteLine('P' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($text)))
        } finally {
            if ($bitmap) { $bitmap.Dispose() }
            if ($stream) { $stream.Dispose() }
            if ($memory) { $memory.Dispose() }
        }
    }
    if (!$count) { exit 12 }
} catch { exit 12 }
