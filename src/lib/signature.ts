import sharp from 'sharp';

/**
 * A signature drawn on a phone: a transparent PNG from the pad, flattened onto
 * white and cropped to the ink. Throws a sentence the person can act on.
 */
export async function signatureJpeg(dataUrl: unknown): Promise<{ jpeg: Buffer; w: number; h: number }> {
  const fail = (m: string): never => { throw Object.assign(new Error(m), { statusCode: 400 }); };
  const sig = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl ?? ''));
  if (!sig) return fail('The customer has not signed.');
  const png = Buffer.from(sig[1], 'base64');
  if (png.length > 1_000_000) return fail('The signature is too large.');
  let blank = false;
  try {
    const meta = await sharp(png).metadata();
    if (!meta.width || !meta.height || meta.width > 3000 || meta.height > 2000) throw new Error('size');
    const stats = await sharp(png).ensureAlpha().stats();
    blank = stats.channels[3].max === 0;
    if (!blank) {
      const flat = await sharp(png).flatten({ background: '#ffffff' }).trim({ threshold: 10 }).extend({
        top: 10, bottom: 10, left: 10, right: 10, background: '#ffffff' }).jpeg({ quality: 90 }).toBuffer({ resolveWithObject: true });
      return { jpeg: flat.data, w: flat.info.width, h: flat.info.height };
    }
  } catch { /* said below */ }
  return fail(blank ? 'The customer has not signed.' : 'The signature could not be read. Clear it and sign again.');
}
