package cn.peoples.todo

import org.junit.Assert.*
import org.junit.Test
import java.time.Instant
import java.time.ZoneId

class ReminderTimeTest {
    private val zone = ZoneId.of("Asia/Shanghai")
    private val now = Instant.parse("2026-11-30T04:00:00Z").toEpochMilli()

    @Test fun futureReminderUsesLocalTimezone() {
        assertEquals(Instant.parse("2026-11-30T04:10:00Z").toEpochMilli(), ReminderTime.triggerAt("2026-11-30T12:10", now, zone))
    }

    @Test fun recentDueReminderGetsASmallFutureTrigger() {
        assertEquals(now + 500L, ReminderTime.triggerAt("2026-11-30T11:50", now, zone))
    }

    @Test fun staleAndInvalidRemindersCannotCreateAnAlarmLoop() {
        assertNull(ReminderTime.triggerAt("2026-11-30T11:29", now, zone))
        assertNull(ReminderTime.triggerAt("2026-02-30T12:00", now, zone))
        assertNull(ReminderTime.triggerAt("not-a-date", now, zone))
    }

    @Test fun timezoneChangesRecalculateTheSameLocalReminder() {
        val utc = ReminderTime.triggerAt("2026-11-30T12:10", now, ZoneId.of("UTC"))!!
        val shanghai = ReminderTime.triggerAt("2026-11-30T12:10", now, zone)!!
        assertEquals(8 * 60 * 60 * 1000L, utc - shanghai)
        assertEquals("2026-11-30T12:00", ReminderTime.stamp(now, zone))
    }
}
