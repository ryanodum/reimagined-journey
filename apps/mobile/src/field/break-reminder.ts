export async function scheduleBreakReminder(_timerId: string, _dueAt: Date): Promise<boolean> {
  // The browser simulator displays the due reminder in the open timesheet.
  return false;
}
export async function cancelBreakReminder(_timerId: string): Promise<void> {}
