package cn.peoples.todo

import android.os.Bundle
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import kotlin.math.max

class MainActivity : TauriActivity() {
    /** 活动恢复前台后重新读取任务并刷新系统提醒调度。 */
    override fun onResume() {
        super.onResume()
        ReminderScheduler.refresh(this)
    }

    /** 活动停止前刷新原生提醒调度；是否精确触发及实际投递仍受系统授权与通知设置影响。 */
    override fun onStop() {
        ReminderScheduler.refresh(this)
        super.onStop()
    }

    /** 创建活动并配置系统栏、屏幕切口和软键盘留白，让 WebView 内的操作区域保持可见。 */
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        // Android 15+ enforces edge-to-edge. Keep the WebView inside system bars
        // and resize it for the IME so sheets and their save button stay reachable.
        val content = findViewById<android.view.View>(android.R.id.content)
        ViewCompat.setOnApplyWindowInsetsListener(content) /* 合并系统栏与键盘底部留白并消费 Insets，避免 WebView 控件被遮挡 */ { view, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            val keyboard = insets.getInsets(WindowInsetsCompat.Type.ime())
            view.setPadding(bars.left, bars.top, bars.right, max(bars.bottom, keyboard.bottom))
            WindowInsetsCompat.CONSUMED
        }
        ViewCompat.requestApplyInsets(content)
    }
}
