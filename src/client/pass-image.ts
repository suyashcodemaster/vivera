import jsQR from 'jsqr';

// Decode the saved pass locally. Only its QR payload reaches the normal scan endpoint.
export async function readPassImage(file: File): Promise<string> {
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 8 * 1024 * 1024)
    throw new Error('Choose a PNG, JPEG or WebP image up to 8 MB.');
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const scale = Math.min(1, 1600 / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(image.naturalWidth * scale);
    canvas.height = Math.round(image.naturalHeight * scale);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('This browser cannot read images. Try the camera.');
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    const result = jsQR(
      ctx.getImageData(0, 0, canvas.width, canvas.height).data,
      canvas.width,
      canvas.height,
      { inversionAttempts: 'dontInvert' },
    );
    if (!result?.data.startsWith('VV1.'))
      throw new Error('No Vivera QR found. Choose the original pass PNG or crop to the code.');
    return result.data;
  } finally {
    URL.revokeObjectURL(url);
  }
}
