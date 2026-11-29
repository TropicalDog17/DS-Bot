package __PACKAGE__

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.IBinder
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import com.facebook.react.ReactApplication
import com.facebook.react.ReactPackage
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.UiThreadUtil
import com.facebook.react.jstasks.HeadlessJsTaskConfig
import com.facebook.react.jstasks.HeadlessJsTaskContext
import com.facebook.react.uimanager.ViewManager

class PhoneLinkService : Service() {
  private var taskContext: HeadlessJsTaskContext? = null
  private var taskId: Int? = null

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val manager = getSystemService(NotificationManager::class.java)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      manager.createNotificationChannel(NotificationChannel(CHANNEL, "Computer connection", NotificationManager.IMPORTANCE_LOW))
    }
    val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java)
      .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP), PendingIntent.FLAG_IMMUTABLE)
    val notification = NotificationCompat.Builder(this, CHANNEL)
      .setSmallIcon(android.R.drawable.stat_notify_sync_noanim)
      .setPriority(NotificationCompat.PRIORITY_LOW)
      .setContentTitle("DS Bot")
      .setContentText("Listening for updates from your computer")
      .setContentIntent(open)
      .setOngoing(true)
      .build()
    startForeground(NOTIFICATION_ID, notification)

    val react = (application as ReactApplication).reactHost?.currentReactContext
    if (!enabled || !background || react == null) {
      stopSelf(startId)
    } else if (taskId == null) {
      val tasks = HeadlessJsTaskContext.getInstance(react)
      taskContext = tasks
      // React Native pauses JS timers with the Activity unless a headless task is active.
      taskId = tasks.startTask(HeadlessJsTaskConfig("DSBotPhoneLink", Arguments.createMap(), 0, true))
    }
    return START_NOT_STICKY
  }

  override fun onTimeout(startId: Int, fgsType: Int) {
    stopSelf(startId)
  }

  override fun onDestroy() {
    taskId?.let { id -> taskContext?.let { if (it.isTaskRunning(id)) it.finishTask(id) } }
    stopForeground(STOP_FOREGROUND_REMOVE)
    super.onDestroy()
  }

  companion object {
    private const val CHANNEL = "dsbot-computer-link"
    private const val NOTIFICATION_ID = 1
    private var enabled = false
    private var background = false

    fun setEnabled(context: Context, value: Boolean) {
      enabled = value
      if (!value) context.stopService(Intent(context, PhoneLinkService::class.java))
    }

    fun onBackground(context: Context) {
      background = true
      if (enabled) {
        try {
          ContextCompat.startForegroundService(context, Intent(context, PhoneLinkService::class.java))
        } catch (failure: IllegalStateException) {
          Log.w("PhoneLinkService", "Android could not start the computer connection service", failure)
        }
      }
    }

    fun onForeground(context: Context) {
      background = false
      context.stopService(Intent(context, PhoneLinkService::class.java))
    }
  }
}

class PhoneLinkPackage : ReactPackage {
  override fun createNativeModules(context: ReactApplicationContext): List<NativeModule> = listOf(PhoneLinkModule(context))
  override fun createViewManagers(context: ReactApplicationContext): List<ViewManager<*, *>> = emptyList()
}

private class PhoneLinkModule(context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {
  override fun getName() = "DSBotPhoneLink"

  @ReactMethod
  fun setEnabled(enabled: Boolean) {
    UiThreadUtil.runOnUiThread { PhoneLinkService.setEnabled(reactApplicationContext, enabled) }
  }
}
