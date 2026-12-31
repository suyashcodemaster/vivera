import { reviewing } from './booking-path.ts';
import { EVENT } from '../event.ts';
import type { TicketDto } from '../shared/contract.ts';
import { seatIndexLabel } from '../shared/seat.ts';

export async function renderQrToCanvas(
  canvas: HTMLCanvasElement,
  qr: string,
  sizePx = 256,
): Promise<void> {
  const QRCode = (await import('qrcode')).default;
  await QRCode.toCanvas(canvas, qr, {
    errorCorrectionLevel: 'M',
    margin: 4,
    width: sizePx,
    color: {
      dark: '#000000',
      light: '#FFFFFF',
    },
  });
}

export async function exportTicketPng(ticket: TicketDto): Promise<void> {
  if (!ticket.qr) throw new Error('NO_USABLE_QR');
  const QRCode = (await import('qrcode')).default;

  const width = 1080;
  const height = 1600;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('CANVAS_UNAVAILABLE');

  // Paper base
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, width, height);

  // Dark poster top band
  ctx.fillStyle = '#1D31A4';
  ctx.fillRect(0, 0, width, 460);

  // Accent bar
  ctx.fillStyle = '#FFDA4A';
  ctx.fillRect(0, 460, width, 16);

  // Header metadata
  ctx.fillStyle = '#FFD589';
  ctx.font = '700 28px "DM Sans Variable", system-ui, sans-serif';
  ctx.fillText(reviewing ? 'VIVERA · TEST PASS' : 'VIVERA · ADMIT ONE', 64, 86);

  // Seat hero
  ctx.fillStyle = '#FFDA4A';
  ctx.font = '700 180px Anton, Impact, sans-serif';
  ctx.fillText(ticket.seat, 64, 275);

  ctx.fillStyle = '#F6F1E5';
  ctx.font = '700 54px "DM Sans Variable", system-ui, sans-serif';
  ctx.fillText(`GATE ${ticket.gate}`, 64, 355);

  ctx.fillStyle = '#CBDCFF';
  ctx.font = '500 30px "DM Sans Variable", system-ui, sans-serif';
  ctx.fillText(`${EVENT.dateDisplay} · Doors ${EVENT.doorsDisplay}`, 64, 412);

  // Index label on top right
  ctx.fillStyle = '#F6F1E5';
  ctx.font = '600 24px "DM Sans Variable", system-ui, sans-serif';
  ctx.textAlign = 'right';
  ctx.fillText(seatIndexLabel(ticket.seatNumber), width - 64, 86);
  ctx.fillText(EVENT.venue, width - 64, 350);
  ctx.textAlign = 'left';

  // QR code (680x680 with >=4 module quiet zone, pure black on white)
  const qrCanvas = document.createElement('canvas');
  await QRCode.toCanvas(qrCanvas, ticket.qr, {
    errorCorrectionLevel: 'M',
    margin: 4,
    width: 680,
    color: { dark: '#000000', light: '#FFFFFF' },
  });
  const qrX = Math.floor((width - qrCanvas.width) / 2);
  const qrY = 556;
  ctx.strokeStyle = '#111412';
  ctx.lineWidth = 4;
  ctx.strokeRect(qrX - 18, qrY - 18, qrCanvas.width + 36, qrCanvas.height + 36);
  ctx.drawImage(qrCanvas, qrX, qrY);

  // Lookup ref + warning footer
  ctx.textAlign = 'center';
  ctx.fillStyle = '#515851';
  ctx.font = '700 24px "DM Sans Variable", system-ui, sans-serif';
  ctx.fillText('BOOKING REFERENCE · FOR THE HELP DESK', width / 2, 1320);

  ctx.fillStyle = '#111412';
  ctx.font = '700 58px monospace';
  ctx.fillText(ticket.ref, width / 2, 1390);

  ctx.fillStyle = '#922B32';
  ctx.font = '700 28px "DM Sans Variable", system-ui, sans-serif';
  ctx.fillText(
    reviewing
      ? 'TEST ONLY · NOT VALID FOR ENTRY'
      : 'PRIVATE PASS · DO NOT POST OR SHARE THIS SCREEN',
    width / 2,
    1468,
  );

  ctx.fillStyle = '#515851';
  ctx.font = '500 24px "DM Sans Variable", system-ui, sans-serif';
  ctx.fillText(EVENT.disclaimer, width / 2, 1528);

  await new Promise<void>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (!blob) {
        reject(new Error('PNG_EXPORT_FAILED'));
        return;
      }
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `vivera-${reviewing ? 'test-' : ''}pass-${ticket.seat}-gate${ticket.gate}.png`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      resolve();
    }, 'image/png');
  });
}
