function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

function isValidTimestamp(ts: number | undefined | null): ts is number {
  return typeof ts === 'number' && Number.isFinite(ts) && ts > 0
}

function sameDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  )
}

/** 消息时间：当天显示 HH:mm，昨天 / 今年 / 更早依次补充日期 */
export function formatMessageTime(ts: number | undefined | null, now = new Date()): string {
  if (!isValidTimestamp(ts)) return ''
  const date = new Date(ts)
  if (Number.isNaN(date.getTime())) return ''
  const hm = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
  if (sameDay(date, now)) return hm
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)
  if (sameDay(date, yesterday)) return `昨天 ${hm}`
  if (date.getFullYear() === now.getFullYear()) {
    return `${date.getMonth() + 1}月${date.getDate()}日 ${hm}`
  }
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日 ${hm}`
}

/** 完整时间，用于 hover 提示 */
export function formatMessageFullTime(ts: number | undefined | null): string {
  if (!isValidTimestamp(ts)) return ''
  const date = new Date(ts)
  if (Number.isNaN(date.getTime())) return ''
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(
    date.getHours()
  )}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
}
