import jsQR from 'jsqr';

interface DecodeRequest {
  id: number;
  width: number;
  height: number;
  buffer: ArrayBuffer;
}

self.onmessage = (ev: MessageEvent<DecodeRequest>) => {
  const { id, width, height, buffer } = ev.data;
  try {
    const data = new Uint8ClampedArray(buffer);
    const code = jsQR(data, width, height, { inversionAttempts: 'dontInvert' });
    (self as unknown as Worker).postMessage({ id, text: code?.data ?? null });
  } catch {
    (self as unknown as Worker).postMessage({ id, text: null });
  }
};
