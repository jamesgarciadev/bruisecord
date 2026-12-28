# Does a call survive a locked Android screen?

A throwaway app that decides how Mist for Android is built (`docs/phase5-clients-design.md`, build step 1). It shows the
server's own page in a WebView and keeps a microphone service running during a call. It isn't the start of the real app.

Build it with PowerShell 7; `build.ps1` lists what it needs. The APK, its signing key and the certificate stay outside the
repository. The app trusts this PC's own certificate, so don't use it for anything but this test.

## The test

One person on the phone, another on a computer with headphones, in different rooms.

1. **Unplug the phone.** Android's deep battery saving never starts while it charges.
2. Open the app, enter the address, log in and join a voice channel. Allow the microphone and notifications.
3. Talk for a minute with the screen on. Both hear each other.
4. Lock the phone, put it on a table and **don't move it**: moving it stops the battery saving too. **For 30 minutes**, say
   something from each side at least every 5 minutes, and note when it fails.
5. Unlock, check the call is still there, and leave the channel.
6. **Send log**, and pass on the text. It holds times, the phone model and sound levels; no names, addresses or codes.
   Or plug the phone in again: `adb -s <phone> pull /sdcard/Android/data/com.bruisecord.locktest/files/log.txt`.

**If that passes, repeat it once for 90 minutes.** Deep battery saving often starts only after half an hour or more.

It passes if both sides were heard the whole time and no line says `THE PAGE WAS KILLED`, `SERVICE REFUSED`, or `PAGE DID
NOT ANSWER`. Each line says `charging` or `battery`, and `battery,deep` while deep battery saving is on (`saver` is the
separate one that people switch on themselves). A pass counts in
full only if `deep` appears, and lines with `charging` don't count. `restarted` is normal when someone leaves. `mic SILENT` while someone is talking on the phone means that Android cut the microphone although the call
still looks connected.

If the call survives but `deep` never appears, make Android start it. This needs USB debugging, so ask the phone's owner
first. During a call, with the phone on USB and its screen locked:

```
adb shell dumpsys battery unplug
adb shell dumpsys deviceidle force-idle
```

Keep talking for 10 minutes and check for `battery,deep`. Afterwards, put the phone back to normal:

```
adb shell dumpsys deviceidle unforce
adb shell dumpsys battery reset
```

If it fails, set the app's battery use to **Unrestricted** in Android's settings and repeat once. That tells whether the
phone's battery saver is the cause.

**Changing from Wi-Fi to mobile data in the middle of a call needs a server on the internet.** Repeat the test then.
