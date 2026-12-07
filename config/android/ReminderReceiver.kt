package cn.peoples.todo

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.PowerManager
import java.util.concurrent.Executors

class ReminderReceiver : BroadcastReceiver() {
    /** 接收提醒或系统变更广播，在后台持有最长九秒的唤醒锁，并安排通知投递或重新调度。 */
    override fun onReceive(context: Context, intent: Intent) {
        val pending = goAsync()
        val power = context.getSystemService(Context.POWER_SERVICE) as PowerManager
        val wakeLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Zhexii:reminder")
        wakeLock.acquire(9_000L)
        executor.execute /* 串行执行广播任务，并在成功或异常后释放唤醒锁、结束异步广播 */ {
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
