// "Today" for Stockroom's customers, who are in Pakistan (UTC+5, no daylight saving).
// Used by create_order (a missing date means today) and by the import consumer (step 12).
export function todayInPakistan(): string {
  return new Date(Date.now() + 5 * 60 * 60 * 1000).toISOString().slice(0, 10);
}
