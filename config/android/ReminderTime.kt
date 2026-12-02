package cn.peoples.todo

import java.time.Instant
import java.time.LocalDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter

object ReminderTime {
    const val STALE_MILLIS = 30 * 60 * 1000L
    private val stampFormat = DateTimeFormatter.ofPattern("uuuu-MM-dd'T'HH:mm")

    fun stamp(now: Long, zone: ZoneId = ZoneId.systemDefault()): String =
        LocalDateTime.ofInstant(Instant.ofEpochMilli(now), zone).format(stampFormat)

    fun triggerAt(value: String, now: Long, zone: ZoneId = ZoneId.systemDefault()): Long? {
        return try {
            val time = LocalDateTime.parse(value).atZone(zone).toInstant().toEpochMilli()
            if (time < now - STALE_MILLIS) null else maxOf(now + 500L, time)
        } catch (_: Exception) { null }
    }
}
