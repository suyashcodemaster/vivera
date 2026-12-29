import { EVENT } from '../event.ts';
import type { APIRoute } from 'astro';

const utc = (date: string) => new Date(date).toISOString().replace(/[-:]/g, '').replace('.000', '');

export const GET: APIRoute = () =>
  new Response(
    [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Vivera//Show Guide//EN',
      'BEGIN:VEVENT',
      `UID:${EVENT.slug}@vit-vellore`,
      'DTSTAMP:20261229T000000Z',
      `DTSTART:${utc(EVENT.doors)}`,
      `DTEND:${utc(EVENT.end)}`,
      `SUMMARY:${EVENT.name} at VIT Vellore`,
      `LOCATION:${EVENT.venue}`,
      `DESCRIPTION:Doors ${EVENT.schedule[0].time} IST. Music ${EVENT.schedule[1].time}. Headliner ${EVENT.schedule[2].time}.`,
      'END:VEVENT',
      'END:VCALENDAR',
      '',
    ].join('\r\n'),
    { headers: { 'Content-Type': 'text/calendar;charset=utf-8' } },
  );
