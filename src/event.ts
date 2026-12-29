export interface ScheduleSlot {
  readonly time: string;
  readonly iso: string;
  readonly label: string;
  readonly detail: string;
}

export const EVENT = {
  slug: 'vivera-v1',
  name: 'Vivera',
  venue: 'VIT Vellore · Main Auditorium (demo)',
  doors: '2027-02-20T17:30:00+05:30',
  start: '2027-02-20T18:30:00+05:30',
  end: '2027-02-20T20:30:00+05:30',
  timeZone: 'Asia/Kolkata',
  demo: true,
  directionsUrl: null as string | null,
  pricePaise: 19900,
  priceDisplay: '₹199',
  currency: 'INR',
  totalSeats: 100,
  holdSeconds: 300,
  verifyWindowSeconds: 90,
  disclaimer: 'Student project · Demo event · Test payments only',
  dateDisplay: 'Saturday, 20 February 2027',
  shortDate: '20 Feb 2027',
  doorsDisplay: '17:30 IST',
  schedule: [
    {
      time: '17:30',
      iso: '2027-02-20T17:30:00+05:30',
      label: 'Doors open',
      detail: 'Gate 1 for rows A–E. Gate 2 for rows F–J. Have your saved pass ready.',
    },
    {
      time: '18:30',
      iso: '2027-02-20T18:30:00+05:30',
      label: 'Support act',
      detail: 'Thirty-minute opening set. Late arrivals admitted quietly between songs.',
    },
    {
      time: '19:00',
      iso: '2027-02-20T19:00:00+05:30',
      label: 'Headline set',
      detail: 'Ninety-minute full room performance. One hundred numbered seats.',
    },
    {
      time: '20:30',
      iso: '2027-02-20T20:30:00+05:30',
      label: 'Close',
      detail: 'Exit via your nearest aisle. Help desk stays open for 20 minutes.',
    },
  ] as readonly ScheduleSlot[],
} as const;

export const EVENT_SLUG = EVENT.slug;
