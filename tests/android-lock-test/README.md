# Does a call survive a locked Android screen?

A throwaway app that decides how Mist for Android is built (`docs/phase5-clients-design.md`, build step 1). It shows the
server's own page in a WebView and keeps a microphone service running during a call. It isn't the start of the real app.

Build it with PowerShell 7; `build.ps1` lists what it needs. The APK, its signing key and the certificate stay outside the
repository. The app trusts this PC's own certificate, so don't use it for anything but this test.

## The test

One person on the phone, another on a computer with headphones, in different rooms.

1. Open the app, enter the address, log in and join a voice channel. Allow the microphone and notifications.
2. Talk for a minute with the screen on. Both hear each other.
3. Lock the phone. **For 30 minutes**, say something from each side at least every 5 minutes, and note when it fails.
4. Unlock, check the call is still there, and leave the channel.
5. **Send log**, and pass on the text. It holds times, the phone model and sound levels; no names, addresses or codes.

It passes if both sides were heard the whole time and no line says `THE PAGE WAS KILLED`, `SERVICE REFUSED`, or `PAGE DID
NOT ANSWER`. `mic SILENT` while someone is talking on the phone means that Android cut the microphone although the call
still looks connected.

If it fails, set the app's battery use to **Unrestricted** in Android's settings and repeat once. That tells whether the
phone's battery saver is the cause.

**Changing from Wi-Fi to mobile data in the middle of a call needs a server on the internet.** Repeat the test then.
