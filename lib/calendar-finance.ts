export function calendarFinanceDate(orderDate: string, endDate: string, visibleDate?: string) {
  if (!visibleDate || visibleDate < orderDate || visibleDate > (endDate || orderDate)) return undefined;
  return visibleDate;
}
