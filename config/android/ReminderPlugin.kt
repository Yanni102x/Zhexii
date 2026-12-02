package cn.peoples.todo

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin

@InvokeArg
class ReminderArgs { var dbPath: String = "" }

@TauriPlugin
class ReminderPlugin(private val activity: Activity) : Plugin(activity) {
    @Command
    fun refresh(invoke: Invoke) {
        try {
            val args = invoke.parseArgs(ReminderArgs::class.java)
            ReminderScheduler.configure(activity, args.dbPath)
            ReminderScheduler.refresh(activity)
            invoke.resolve(ReminderScheduler.status(activity))
        } catch (error: Exception) {
            invoke.reject("Could not schedule Android reminders")
        }
    }

    @Command
    fun requestExact(invoke: Invoke) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && !ReminderScheduler.canScheduleExact(activity)) {
            try {
                activity.startActivity(Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM, Uri.parse("package:" + activity.packageName)))
            } catch (error: Exception) {
                invoke.reject("Could not open alarm permissions")
                return
            }
        }
        invoke.resolve(ReminderScheduler.status(activity))
    }
}
