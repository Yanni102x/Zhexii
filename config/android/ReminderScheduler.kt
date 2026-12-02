package cn.peoples.todo

import android.annotation.SuppressLint
import android.app.AlarmManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.database.sqlite.SQLiteDatabase
import android.net.Uri
import android.os.Build
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import app.tauri.plugin.JSObject
import java.io.File
import java.time.Instant
import java.time.temporal.ChronoUnit

/** Runs without a Tauri Activity, WebView, JavaScript timer or Rust worker. */
object ReminderScheduler {
    const val ACTION_FIRE = "cn.peoples.todo.REMINDER"
    private const val STORE = "zhexii-reminders"
    private const val CHANNEL = "zhexii-task-reminders"
    private const val REQUEST = 21001
    private const val ELIGIBLE = """
        FROM tasks t INNER JOIN lists l ON l.id = t.list_id
        WHERE t.deleted_at IS NULL AND l.deleted_at IS NULL
          AND t.completed_at IS NULL AND t.reminder_at IS NOT NULL
          AND t.reminder_fired_at IS NULL AND t.reminder_at >= ?
    """

    private fun preferences(context: Context) = context.getSharedPreferences(STORE, Context.MODE_PRIVATE)
    private fun alarms(context: Context) = context.getSystemService(Context.ALARM_SERVICE) as AlarmManager
    private fun notifications(context: Context) = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

    @Synchronized
    fun configure(context: Context, path: String) {
        val file = File(path).canonicalFile
        val privateRoot = File(context.applicationInfo.dataDir).canonicalPath + File.separator
        require(file.path.startsWith(privateRoot) && file.name == "peoples-todo.db" && file.isFile)
        preferences(context).edit().putString("dbPath", file.path).apply()
    }

    private fun database(context: Context): SQLiteDatabase? {
        val path = preferences(context).getString("dbPath", null) ?: return null
        val file = File(path).canonicalFile
        val privateRoot = File(context.applicationInfo.dataDir).canonicalPath + File.separator
        if (!file.path.startsWith(privateRoot) || file.name != "peoples-todo.db" || !file.isFile) return null
        return SQLiteDatabase.openDatabase(file.path, null, SQLiteDatabase.OPEN_READWRITE or SQLiteDatabase.NO_LOCALIZED_COLLATORS or SQLiteDatabase.ENABLE_WRITE_AHEAD_LOGGING).also {
            it.rawQuery("PRAGMA busy_timeout=2000", null).use { cursor -> cursor.moveToFirst() }
        }
    }

    private fun ensureChannel(context: Context) {
        val manager = notifications(context)
        if (manager.getNotificationChannel(CHANNEL) == null) {
            val channel = NotificationChannel(CHANNEL, "褶隙 · Zhexii", NotificationManager.IMPORTANCE_HIGH)
            channel.enableVibration(true)
            manager.createNotificationChannel(channel)
        }
    }

    fun canScheduleExact(context: Context): Boolean =
        Build.VERSION.SDK_INT < Build.VERSION_CODES.S || alarms(context).canScheduleExactAlarms()

    private fun canNotify(context: Context): Boolean {
        ensureChannel(context)
        return NotificationManagerCompat.from(context).areNotificationsEnabled() &&
            notifications(context).getNotificationChannel(CHANNEL)?.importance != NotificationManager.IMPORTANCE_NONE
    }

    private fun alarmIntent(context: Context): Intent = Intent(context, ReminderReceiver::class.java)
        .setAction(ACTION_FIRE).setData(Uri.parse("zhexii-reminder://next"))

    private fun cancel(context: Context) {
        val pending = PendingIntent.getBroadcast(context, REQUEST, alarmIntent(context), PendingIntent.FLAG_NO_CREATE or PendingIntent.FLAG_IMMUTABLE)
        if (pending != null) { alarms(context).cancel(pending); pending.cancel() }
        preferences(context).edit().remove("scheduledAt").apply()
    }

    @SuppressLint("ScheduleExactAlarm")
    private fun schedule(context: Context, at: Long) {
        if (!canNotify(context)) { cancel(context); return }
        val pending = PendingIntent.getBroadcast(context, REQUEST, alarmIntent(context), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val manager = alarms(context)
        try {
            if (canScheduleExact(context)) manager.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pending)
            else manager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pending)
        } catch (_: SecurityException) {
            // The permission may be revoked between the check and the system call.
            manager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pending)
        }
        preferences(context).edit().putLong("scheduledAt", at).apply()
    }

    @Synchronized
    fun refresh(context: Context) {
        try {
            if (!canNotify(context)) { cancel(context); return }
            val now = System.currentTimeMillis()
            var next: Long? = null
            database(context)?.use { db ->
                db.rawQuery("SELECT t.reminder_at $ELIGIBLE ORDER BY t.reminder_at", arrayOf(ReminderTime.stamp(now - ReminderTime.STALE_MILLIS))).use { cursor ->
                    while (cursor.moveToNext()) {
                        next = ReminderTime.triggerAt(cursor.getString(0), now)
                        if (next != null) break
                    }
                }
            }
            if (next == null) cancel(context) else schedule(context, next!!)
            preferences(context).edit().remove("lastError").apply()
        } catch (error: Exception) {
            Log.w("ZhexiiReminder", "Could not refresh reminders", error)
            preferences(context).edit().putString("lastError", "scheduling-failed").apply()
            try { schedule(context, System.currentTimeMillis() + 30_000L) } catch (_: Exception) { }
        }
    }

    @SuppressLint("MissingPermission")
    @Synchronized
    fun deliver(context: Context) {
        var retry = false
        try {
            if (!canNotify(context)) { cancel(context); return }
            val now = System.currentTimeMillis()
            database(context)?.use { db ->
                db.beginTransactionNonExclusive()
                try {
                    val english = db.rawQuery("SELECT value FROM settings WHERE key = 'language'", null).use { it.moveToFirst() && it.getString(0) == "en-US" }
                    db.rawQuery("SELECT t.id, t.title, l.name, t.reminder_at $ELIGIBLE AND t.reminder_at <= ? ORDER BY t.reminder_at LIMIT 32", arrayOf(ReminderTime.stamp(now - ReminderTime.STALE_MILLIS), ReminderTime.stamp(now))).use { cursor ->
                        while (cursor.moveToNext()) {
                            val id = cursor.getString(0)
                            val title = cursor.getString(1)
                            val list = cursor.getString(2)
                            val reminder = cursor.getString(3)
                            if (ReminderTime.triggerAt(reminder, now) == null) continue
                            val open = Intent(context, MainActivity::class.java).setAction(Intent.ACTION_MAIN)
                                .setData(Uri.Builder().scheme("zhexii-reminder").authority("task").appendPath(id).build())
                                .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
                            val content = PendingIntent.getActivity(context, 0, open, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
                            val notification = NotificationCompat.Builder(context, CHANNEL)
                                .setSmallIcon(R.drawable.ic_reminder_notification)
                                .setContentTitle(if (english) "Zhexii" else "褶隙")
                                .setContentText(if (list.isEmpty()) title else "$title · $list")
                                .setStyle(NotificationCompat.BigTextStyle().bigText(if (list.isEmpty()) title else "$title · $list"))
                                .setContentIntent(content).setAutoCancel(true).setOnlyAlertOnce(true)
                                .setPriority(NotificationCompat.PRIORITY_HIGH).setCategory(NotificationCompat.CATEGORY_REMINDER).build()
                            // Tag by the full task ID: unrelated tasks cannot collide on an integer hash.
                            NotificationManagerCompat.from(context).notify(id, 1, notification)
                            db.execSQL("UPDATE tasks SET reminder_fired_at = ? WHERE id = ? AND reminder_at = ? AND reminder_fired_at IS NULL", arrayOf(Instant.now().truncatedTo(ChronoUnit.SECONDS).toString(), id, reminder))
                        }
                    }
                    db.setTransactionSuccessful()
                } finally { db.endTransaction() }
            }
        } catch (error: Exception) {
            retry = true
            Log.w("ZhexiiReminder", "Could not deliver reminders", error)
            preferences(context).edit().putString("lastError", "delivery-failed").apply()
        } finally {
            if (retry) {
                try { schedule(context, System.currentTimeMillis() + 30_000L) } catch (_: Exception) { }
            } else refresh(context)
        }
    }

    @Synchronized
    fun status(context: Context): JSObject {
        ensureChannel(context)
        val result = JSObject()
        result.put("notificationsEnabled", NotificationManagerCompat.from(context).areNotificationsEnabled())
        result.put("channelEnabled", notifications(context).getNotificationChannel(CHANNEL)?.importance != NotificationManager.IMPORTANCE_NONE)
        result.put("exactAlarmsAllowed", canScheduleExact(context))
        result.put("scheduledAt", preferences(context).getLong("scheduledAt", 0))
        result.put("lastError", preferences(context).getString("lastError", null))
        return result
    }
}
