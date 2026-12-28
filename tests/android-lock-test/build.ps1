# Builds the throwaway Android app for the locked-screen test (see README.md). Needs PowerShell 7.
# Set JAVA_HOME (17 or newer) and ANDROID_HOME, with a platform and build tools installed.
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
Set-Location $PSScriptRoot
$java = "$env:JAVA_HOME/bin"
$tools = "$env:ANDROID_HOME/build-tools/36.0.0"
$platform = "$env:ANDROID_HOME/platforms/android-36/android.jar"
$private = "$env:LOCALAPPDATA/bruisecord-dev"   # the signing key and the result stay out of the repository
$out = "$private/android-lock-test"

if (Test-Path $out) { Remove-Item $out -Recurse -Force }
New-Item -ItemType Directory "$out/classes", "$out/res/raw" | Out-Null
Copy-Item res/* "$out/res" -Recurse -Force
Copy-Item "$env:LOCALAPPDATA/mkcert/rootCA.pem" "$out/res/raw/dev_ca.pem"   # the public half only, never rootCA-key.pem

& "$java/javac.exe" -Xlint:all,-options,-deprecation -Werror -source 11 -target 11 -classpath $platform -d "$out/classes" (Get-ChildItem java -Recurse -Filter *.java).FullName
& "$tools/d8.bat" --release --min-api 30 --lib $platform --output $out (Get-ChildItem "$out/classes" -Recurse -Filter *.class).FullName
& "$tools/aapt2.exe" compile --dir "$out/res" -o "$out/res.zip"
& "$tools/aapt2.exe" link -o "$out/unsigned.apk" -I $platform --manifest AndroidManifest.xml --min-sdk-version 30 --target-sdk-version 34 "$out/res.zip"
Push-Location $out
& "$java/jar.exe" --update --file unsigned.apk --no-manifest classes.dex
Pop-Location
& "$tools/zipalign.exe" -f 4 "$out/unsigned.apk" "$out/aligned.apk"

# A test-only key made on this computer. Keep it, or phones will refuse updates.
$key = "$private/android-test-key.jks"
if (-not (Test-Path $key)) {
    & "$java/keytool.exe" -genkeypair -keystore $key -storepass android -alias test -keyalg RSA -validity 10000 -dname 'CN=Mist test'
}
& "$tools/apksigner.bat" sign --ks $key --ks-pass pass:android --out "$out/mist-lock-test.apk" "$out/aligned.apk"
& "$tools/apksigner.bat" verify --verbose "$out/mist-lock-test.apk"
Write-Output "Built $out/mist-lock-test.apk"
