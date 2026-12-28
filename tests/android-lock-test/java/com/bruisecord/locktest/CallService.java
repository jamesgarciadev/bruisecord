package com.bruisecord.locktest;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.IBinder;
import android.os.PowerManager;

/** Tells Android that a call is going on, so it keeps the app and the microphone alive behind the lock screen. */
public class CallService extends Service {
    private PowerManager.WakeLock awake;

    @Override
    public int onStartCommand(Intent intent, int flags, int id) {
        NotificationManager manager = getSystemService(NotificationManager.class);
        manager.createNotificationChannel(new NotificationChannel("call", "Call", NotificationManager.IMPORTANCE_LOW));
        PendingIntent open = PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class), PendingIntent.FLAG_IMMUTABLE);
        Notification notice = new Notification.Builder(this, "call")
                .setSmallIcon(android.R.drawable.ic_btn_speak_now)
                .setContentTitle("Mist lock test: microphone in use")
                .setContentIntent(open)
                .setOngoing(true)
                .build();
        startForeground(1, notice, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE);
        if (awake == null) {
            awake = getSystemService(PowerManager.class).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "mist:call");
            awake.acquire(2 * 60 * 60 * 1000L);
        }
        return START_NOT_STICKY; // Android doesn't allow restarting the microphone from the background anyway
    }

    @Override
    public void onTaskRemoved(Intent intent) {
        stopSelf();
    }

    @Override
    public void onDestroy() {
        if (awake != null && awake.isHeld()) awake.release();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
