package cn.peoples.todo

import java.time.Instant
import java.time.LocalDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter

object ReminderTime {
    const val STALE_MILLIS = 30 * 60 * 1000L
    private val stampFormat = DateTimeFormatter.ofPattern("uuuu-MM-dd'T'HH:mm")

    /** 将毫秒时间戳按指定时区格式化为分钟精度的本地时间，供提醒查询边界使用。 */
    fun stamp(now: Long, zone: ZoneId = ZoneId.systemDefault()): String =
        LocalDateTime.ofInstant(Instant.ofEpochMilli(now), zone).format(stampFormat)

    /** 将本地提醒时间换算为触发毫秒值；无效或过旧则返回空值，其余至少延后到当前时间五百毫秒。 */
    fun triggerAt(value: String, now: Long, zone: ZoneId = ZoneId.systemDefault()): Long? {
        return try {
            val time = LocalDateTime.parse(value).atZone(zone).toInstant().toEpochMilli()
            if (time < now - STALE_MILLIS) null else maxOf(now + 500L, time)
        } catch (_: Exception) { null }
    }
}
