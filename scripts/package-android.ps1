[CmdletBinding()]
param(
    [string] $OutputRoot,
    [string] $KeystorePath,
    [string] $InputApk
)

$ErrorActionPreference = 'Stop'
$repository = Split-Path -Parent $PSScriptRoot
$expectedPackage = 'com.poloqp.tradingai.paper'
$expectedCertificate = 'd1c6a296f21d8fed3e81557f095ad6b8eb084ce7d2687d697f3ac9ae0b619e87'
if (!$OutputRoot) { $OutputRoot = Join-Path $repository 'dist/android' }
if (!$KeystorePath) {
    $KeystorePath = Join-Path ([Environment]::GetFolderPath('UserProfile')) '.android/poloqp-trading-ai.keystore'
}

$sdk = $env:ANDROID_HOME
if (!$sdk) { $sdk = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Android/Sdk' }
$env:ANDROID_HOME = (Resolve-Path -LiteralPath $sdk).Path
$tools = Get-ChildItem -LiteralPath (Join-Path $env:ANDROID_HOME 'build-tools') -Directory |
    Where-Object { $_.Name -match '^\d+\.\d+\.\d+$' -and (Test-Path -LiteralPath (Join-Path $_.FullName 'apksigner.bat')) } |
    Sort-Object { [version]$_.Name } -Descending | Select-Object -First 1
if (!$tools) { throw 'Zainstaluj Android SDK Build Tools.' }
$signer = Join-Path $tools.FullName 'apksigner.bat'
$aapt = Join-Path $tools.FullName 'aapt.exe'

$staging = $null
try {
    if ($InputApk) {
        $apk = (Resolve-Path -LiteralPath $InputApk).Path
    } else {
        $store = (Resolve-Path -LiteralPath $KeystorePath).Path
        if (!$env:POLOQP_ANDROID_STORE_PASSWORD -or !$env:POLOQP_ANDROID_KEY_PASSWORD) {
            throw 'Ustaw lokalnie POLOQP_ANDROID_STORE_PASSWORD i POLOQP_ANDROID_KEY_PASSWORD.'
        }
        Push-Location (Join-Path $repository 'android')
        try {
            & .\gradlew.bat :assembleDebug --no-daemon --console=plain
            if ($LASTEXITCODE) { throw 'Kompilacja Androida nie powiodła się.' }
            $apkDirectory = 'build/outputs/apk/debug'
            $metadata = Get-Content -LiteralPath (Join-Path $apkDirectory 'output-metadata.json') -Raw | ConvertFrom-Json
            if (@($metadata.elements).Count -ne 1 -or $metadata.applicationId -cne $expectedPackage) {
                throw 'Kompilacja ma zwrócić dokładnie jedno APK PoloqP.'
            }
            $builtApk = (Resolve-Path -LiteralPath (Join-Path $apkDirectory $metadata.elements[0].outputFile)).Path
        } finally { Pop-Location }

        $staging = Join-Path ([IO.Path]::GetTempPath()) ('poloqp-signed-' + [Guid]::NewGuid().ToString('N') + '.apk')
        $signArguments = @('sign', '--ks', $store, '--ks-key-alias', 'androiddebugkey',
            '--ks-pass', 'env:POLOQP_ANDROID_STORE_PASSWORD', '--key-pass', 'env:POLOQP_ANDROID_KEY_PASSWORD',
            '--v4-signing-enabled', 'false', '--out', $staging, $builtApk)
        & $signer @signArguments
        if ($LASTEXITCODE) { throw 'Podpisanie APK aktualizacji nie powiodło się.' }
        $apk = $staging
    }

    $verified = & $signer verify --print-certs $apk
    if ($LASTEXITCODE) { throw 'APK nie ma poprawnego podpisu.' }
    $certificates = @($verified | Select-String '^(?:Signer #\d+|V\d+\.\d+ Signer:) certificate SHA-256 digest: ([a-fA-F0-9]{64})$')
    if ($certificates.Count -ne 1 -or $certificates[0].Matches[0].Groups[1].Value -ne $expectedCertificate) {
        throw 'Certyfikat nie pasuje do podpisu aktualizacji PoloqP. Paczka nie została przygotowana.'
    }
    $badging = & $aapt dump badging $apk
    if ($LASTEXITCODE) { throw 'Nie udało się odczytać danych APK.' }
    $app = $badging | Select-String "^package: name='$([regex]::Escape($expectedPackage))' versionCode='[1-9]\d*' versionName='(\d+\.\d+\.\d+)'"
    if (!$app) { throw 'APK ma nieprawidłowy identyfikator lub wersję aplikacji.' }
    $version = $app.Matches[0].Groups[1].Value
    $directory = Join-Path $OutputRoot $version
    $null = New-Item -ItemType Directory -Force -Path $directory
    $filename = "PoloqP-Trading-AI-$version.apk"
    $others = @(Get-ChildItem -LiteralPath $directory -File -Filter '*.apk' | Where-Object Name -ne $filename)
    if ($others.Count) { throw "Katalog $directory zawiera już APK pod inną nazwą." }
    $target = Join-Path $directory $filename
    $checksum = (Get-FileHash -LiteralPath $apk).Hash
    if (Test-Path -LiteralPath $target) {
        if ((Get-FileHash -LiteralPath $target).Hash -ne $checksum) {
            throw 'Ta wersja ma już inną paczkę. Przed kolejnym wydaniem podnieś numer wersji.'
        }
    } else { Copy-Item -LiteralPath $apk -Destination $target -ErrorAction Stop }
    if ((Get-FileHash -LiteralPath $target).Hash -ne $checksum) { throw 'Niezgodna suma pliku aktualizacji.' }
    [pscustomobject]@{ Apk = (Resolve-Path -LiteralPath $target).Path; SHA256 = $checksum; Version = $version }
} finally {
    if ($staging -and (Test-Path -LiteralPath $staging -PathType Leaf)) { Remove-Item -LiteralPath $staging }
}
