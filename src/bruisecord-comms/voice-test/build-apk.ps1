# Builds the Android app, and puts it where the test page offers it for download.
# Needs JAVA_HOME, and ANDROID_HOME with an NDK, build tools and a platform installed.
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
Set-Location $PSScriptRoot

function Get-Newest($folder) {
    Get-ChildItem "$env:ANDROID_HOME/$folder" -Directory |
        Sort-Object { [version](($_.Name -replace '[^\d.]', '') + '.0') } | Select-Object -Last 1 -ExpandProperty FullName
}
$ndk = "$(Get-Newest 'ndk')/toolchains/llvm/prebuilt/windows-x86_64/bin"
$tools = Get-Newest 'build-tools'
$platform = "$(Get-Newest 'platforms')/android.jar"
$java = "$env:JAVA_HOME/bin"
$target = 'aarch64-linux-android'
$minSdk = 28

# 1. The Rust library, for 64-bit ARM. That covers practically every phone since 2017.
$clang = "$ndk/$target$minSdk-clang.cmd"
$env:CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER = $clang
$env:CC_aarch64_linux_android = $clang
$env:AR_aarch64_linux_android = "$ndk/llvm-ar.exe"
cargo rustc --release --locked --lib --crate-type cdylib --target $target

# 2. The screen.
$out = "$PSScriptRoot/target/apk"
if (Test-Path $out) { Remove-Item $out -Recurse -Force }
New-Item -ItemType Directory "$out/classes", "$out/lib/arm64-v8a" | Out-Null
& "$ndk/llvm-strip.exe" -o "$out/lib/arm64-v8a/libbruisecord_voice_test.so" "target/$target/release/libbruisecord_voice_test.so"
& "$java/javac.exe" -Xlint:-options -source 11 -target 11 -classpath $platform -d "$out/classes" android/java/com/bruisecord/voicetest/MainActivity.java
$classes = Get-ChildItem "$out/classes" -Recurse -Filter *.class | ForEach-Object FullName
& "$tools/d8.bat" --release --min-api $minSdk --lib $platform --output $out $classes

# 3. Package and sign.
& "$tools/aapt2.exe" compile --dir android/res -o "$out/res.zip"
& "$tools/aapt2.exe" link -o "$out/unsigned.apk" -I $platform --manifest android/AndroidManifest.xml --min-sdk-version $minSdk --target-sdk-version 34 "$out/res.zip"
Push-Location $out
& "$java/jar.exe" --update --file unsigned.apk --no-manifest classes.dex lib
Pop-Location
& "$tools/zipalign.exe" -f -P 16 4 "$out/unsigned.apk" "$out/aligned.apk"

# A test-only key made on this computer. Keep it, or phones will refuse updates.
$key = "$PSScriptRoot/android/test-key.jks"
if (-not (Test-Path $key)) {
    & "$java/keytool.exe" -genkeypair -keystore $key -storepass android -alias test -keyalg RSA -validity 10000 -dname 'CN=Bruisecord voice test'
}
$apk = "$PSScriptRoot/target/release/bruisecord-voice-test.apk"
New-Item -ItemType Directory -Force (Split-Path $apk) | Out-Null
& "$tools/apksigner.bat" sign --ks $key --ks-pass pass:android --out $apk "$out/aligned.apk"
Remove-Item "$apk.idsig" -ErrorAction SilentlyContinue
Write-Output "Built $apk"
