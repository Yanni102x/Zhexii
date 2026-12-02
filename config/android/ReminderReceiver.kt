package cn.peoples.todo

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.PowerManager
import java.util.concurrent.Executors

class ReminderReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val pending = goAsync()
        val power = context.getSystemService(Context.POWER_SERVICE) as PowerManager
        val wakeLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Zhexii:reminder")
        wakeLock.acquire(9_000L)
        executor.execute {
            try {
                if (intent.action == ReminderScheduler.ACTION_FIRE) ReminderScheduler.deliver(context)
                else ReminderScheduler.refresh(context)
            } finally {
                if (wakeLock.isHeld) wakeLock.release()
                pending.finish()
            }
        }
    }

    companion object { private val executor = Executors.newSingleThreadExecutor() }
}
