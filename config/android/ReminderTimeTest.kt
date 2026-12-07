package cn.peoples.todo

import org.junit.Assert.*
import org.junit.Test
import java.time.Instant
import java.time.ZoneId

class ReminderTimeTest {
    private val zone = ZoneId.of("Asia/Shanghai")
    private val now = Instant.parse("2026-11-30T04:00:00Z").toEpochMilli()

    /** 验证未来提醒按上海本地时区换算成正确的 UTC 触发时刻。 */
    @Test fun futureReminderUsesLocalTimezone() {
        assertEquals(Instant.parse("2026-11-30T04:10:00Z").toEpochMilli(), ReminderTime.triggerAt("2026-11-30T12:10", now, zone))
    }

    /** 验证仍在补发窗口内的已到期提醒，其触发时间推至当前时间五百毫秒后。 */
    @Test fun recentDueReminderGetsASmallFutureTrigger() {
        assertEquals(now + 500L, ReminderTime.triggerAt("2026-11-30T11:50", now, zone))
    }

    /** 验证过期及无效的提醒时间均返回空值。 */
    @Test fun staleAndInvalidRemindersCannotCreateAnAlarmLoop() {
        assertNull(ReminderTime.triggerAt("2026-11-30T11:29", now, zone))
        assertNull(ReminderTime.triggerAt("2026-02-30T12:00", now, zone))
        assertNull(ReminderTime.triggerAt("not-a-date", now, zone))
    }

    /** 验证相同本地提醒在 UTC 与上海时区相差八小时，并校验上海时区的分钟格式化结果。 */
    @Test fun timezoneChangesRecalculateTheSameLocalReminder() {
        val utc = ReminderTime.triggerAt("2026-11-30T12:10", now, ZoneId.of("UTC"))!!
        val shanghai = ReminderTime.triggerAt("2026-11-30T12:10", now, zone)!!
        assertEquals(8 * 60 * 60 * 1000L, utc - shanghai)
        assertEquals("2026-11-30T12:00", ReminderTime.stamp(now, zone))
    }
}
