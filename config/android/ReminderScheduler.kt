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

    /** 获取保存数据库路径、计划触发时间及最近错误的应用私有偏好设置。 */
    private fun preferences(context: Context) = context.getSharedPreferences(STORE, Context.MODE_PRIVATE)
    /** 获取用于安排和取消系统提醒的闹钟服务。 */
    private fun alarms(context: Context) = context.getSystemService(Context.ALARM_SERVICE) as AlarmManager
    /** 获取用于创建和查询提醒渠道的通知服务。 */
    private fun notifications(context: Context) = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

    /** 串行保存规范化数据库路径，仅接受应用私有目录中已存在且名称匹配的数据库文件。 */
    @Synchronized
    fun configure(context: Context, path: String) {
        val file = File(path).canonicalFile
        val privateRoot = File(context.applicationInfo.dataDir).canonicalPath + File.separator
        require(file.path.startsWith(privateRoot) && file.name == "peoples-todo.db" && file.isFile)
        preferences(context).edit().putString("dbPath", file.path).apply()
    }

    /** 重新校验已保存路径后以读写及 WAL 模式打开数据库；路径缺失或不合要求时返回空值。 */
    private fun database(context: Context): SQLiteDatabase? {
        val path = preferences(context).getString("dbPath", null) ?: return null
        val file = File(path).canonicalFile
        val privateRoot = File(context.applicationInfo.dataDir).canonicalPath + File.separator
        if (!file.path.startsWith(privateRoot) || file.name != "peoples-todo.db" || !file.isFile) return null
        return SQLiteDatabase.openDatabase(file.path, null, SQLiteDatabase.OPEN_READWRITE or SQLiteDatabase.NO_LOCALIZED_COLLATORS or SQLiteDatabase.ENABLE_WRITE_AHEAD_LOGGING).also /* 为刚打开的数据库设置两秒锁等待，连接由调用方关闭 */ {
            it.rawQuery("PRAGMA busy_timeout=2000", null).use /* 读取 PRAGMA 结果以应用锁等待设置，并自动关闭游标 */ { cursor -> cursor.moveToFirst() }
        }
    }

    /** 提醒渠道不存在时创建支持振动的高重要性渠道，保留用户对已有渠道的设置。 */
    private fun ensureChannel(context: Context) {
        val manager = notifications(context)
        if (manager.getNotificationChannel(CHANNEL) == null) {
            val channel = NotificationChannel(CHANNEL, "褶隙 · Zhexii", NotificationManager.IMPORTANCE_HIGH)
            channel.enableVibration(true)
            manager.createNotificationChannel(channel)
        }
    }

    /** Android 12 以下直接允许精确调度，较新版本查询当前精确闹钟授权。 */
    fun canScheduleExact(context: Context): Boolean =
        Build.VERSION.SDK_INT < Build.VERSION_CODES.S || alarms(context).canScheduleExactAlarms()

    /** 确保提醒渠道存在，并同时检查应用通知开关和渠道重要性是否允许投递。 */
    private fun canNotify(context: Context): Boolean {
        ensureChannel(context)
        return NotificationManagerCompat.from(context).areNotificationsEnabled() &&
            notifications(context).getNotificationChannel(CHANNEL)?.importance != NotificationManager.IMPORTANCE_NONE
    }

    /** 构造固定动作和数据 URI 的提醒广播，使更新与取消定位到同一个待处理闹钟。 */
    private fun alarmIntent(context: Context): Intent = Intent(context, ReminderReceiver::class.java)
        .setAction(ACTION_FIRE).setData(Uri.parse("zhexii-reminder://next"))

    /** 取消已存在的提醒广播及其系统闹钟，并清除偏好设置中的计划时间。 */
    private fun cancel(context: Context) {
        val pending = PendingIntent.getBroadcast(context, REQUEST, alarmIntent(context), PendingIntent.FLAG_NO_CREATE or PendingIntent.FLAG_IMMUTABLE)
        if (pending != null) { alarms(context).cancel(pending); pending.cancel() }
        preferences(context).edit().remove("scheduledAt").apply()
    }

    /** 以可用精度安排允许空闲唤醒的闹钟并记录时间；通知关闭则取消，精确权限竞态撤销则降级。 */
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

    /** 串行查找有效任务中最近的提醒并更新或取消闹钟；失败记录错误并尝试三十秒后重试。 */
    @Synchronized
    fun refresh(context: Context) {
        try {
            if (!canNotify(context)) { cancel(context); return }
            val now = System.currentTimeMillis()
            var next: Long? = null
            database(context)?.use /* 在连接作用域内查找下一条有效提醒，退出时关闭数据库 */ { db ->
                db.rawQuery("SELECT t.reminder_at $ELIGIBLE ORDER BY t.reminder_at", arrayOf(ReminderTime.stamp(now - ReminderTime.STALE_MILLIS))).use /* 按提醒时间查找首个可触发值，并在扫描结束后关闭游标 */ { cursor ->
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

    /** 串行处理最多三十二条到期提醒，在数据库事务中记录已投递时间；通知不随事务回滚，异常时安排重试。 */
    @SuppressLint("MissingPermission")
    @Synchronized
    fun deliver(context: Context) {
        var retry = false
        try {
            if (!canNotify(context)) { cancel(context); return }
            val now = System.currentTimeMillis()
            database(context)?.use /* 持有数据库连接完成本批投递事务，结束后自动关闭连接 */ { db ->
                db.beginTransactionNonExclusive()
                try {
                    val english = db.rawQuery("SELECT value FROM settings WHERE key = 'language'", null).use /* 读取语言设置以选择通知标题，并自动关闭设置游标 */ { it.moveToFirst() && it.getString(0) == "en-US" }
                    db.rawQuery("SELECT t.id, t.title, l.name, t.reminder_at $ELIGIBLE AND t.reminder_at <= ? ORDER BY t.reminder_at LIMIT 32", arrayOf(ReminderTime.stamp(now - ReminderTime.STALE_MILLIS), ReminderTime.stamp(now))).use /* 遍历本批到期任务，发送通知并按任务及原提醒时间更新投递标记，结束时关闭游标 */ { cursor ->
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

    /** 确保通知渠道存在后，串行读取应用通知、渠道、精确闹钟授权及计划时间和最近错误，供桥接层展示状态。 */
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
