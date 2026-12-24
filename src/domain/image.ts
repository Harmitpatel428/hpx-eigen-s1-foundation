/** Type and size as written in the bytes themselves. null for anything but a PNG or a JPEG. */
export function readImage(b: Buffer): { contentType: 'image/png' | 'image/jpeg'; width: number; height: number } | null {
  if (b.length > 33 && b.toString('latin1', 0, 8) === '\x89PNG\r\n\x1a\n' && b.toString('latin1', 12, 16) === 'IHDR') {
    return { contentType: 'image/png', width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  }
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  for (let i = 2; i + 9 < b.length && b[i] === 0xff;) {
    const marker = b[i + 1];
    if (marker === 0xff) { i++; continue; } // padding
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { contentType: 'image/jpeg', height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) };
    }
    i += 2 + b.readUInt16BE(i + 2);
  }
  return null;
}
