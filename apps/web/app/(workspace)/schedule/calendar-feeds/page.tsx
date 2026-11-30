import { redirect } from 'next/navigation';
export default function CalendarToolPage() {
  redirect('/schedule?tools=calendar-feeds');
}
