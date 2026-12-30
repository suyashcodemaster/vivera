interface ScheduleSlot {
  readonly time: string;
  readonly iso: string;
  readonly label: string;
  readonly detail: string;
}

const venue = 'VIT Vellore · Main Auditorium';

export const EVENT = {
  slug: 'vivera-v1',
  name: 'Vivera',
  venue,
  doors: '2027-02-20T17:30:00+05:30',
  start: '2027-02-20T18:30:00+05:30',
  end: '2027-02-20T20:30:00+05:30',
  timeZone: 'Asia/Kolkata',
  directionsUrl:
    'https://www.google.com/maps/search/?api=1&query=' +
    encodeURIComponent(venue.replace(' · ', ', ')),
  pricePaise: 19900,
  priceDisplay: '₹199',
  currency: 'INR',
  totalSeats: 100,
  holdSeconds: 300,
  verifyWindowSeconds: 90,
  disclaimer: 'Razorpay Test Mode · No real money is charged',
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
      label: 'Opening set',
      detail:
        'The first half hour belongs to the opening act. Arriving late? Slip in between songs.',
    },
    {
      time: '19:00',
      iso: '2027-02-20T19:00:00+05:30',
      label: 'Headline set',
      detail: 'Ninety minutes of live music, from the first riff to the last chorus.',
    },
    {
      time: '20:30',
      iso: '2027-02-20T20:30:00+05:30',
      label: 'Final bow',
      detail: 'Exit via your nearest aisle. Help desk stays open for 20 minutes.',
    },
  ] as readonly ScheduleSlot[],
} as const;

export const EVENT_SLUG = EVENT.slug;
