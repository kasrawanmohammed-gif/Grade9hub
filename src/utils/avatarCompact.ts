/**
 * Portable avatar URL helpers + client-side canvas compaction.
 * Guarantees avatars never remain local-only blob: URLs and always fit comfortably
 * under Firestore's 200,000-character document field rule so updates sync to all clients.
 */

export const MAX_FIRESTORE_AVATAR_DATA_URL_LENGTH = 175_000;

export function isPortableAvatarUrl(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return true;
  if (/^blob:/i.test(trimmed)) return false;
  return (
    /^data:image\/(png|jpe?g|webp|gif);base64,/i.test(trimmed) ||
    /^https?:\/\//i.test(trimmed) ||
    trimmed.startsWith('/')
  );
}

export function sanitizePortableAvatarUrl(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || /^blob:/i.test(trimmed)) return '';
  if (trimmed.startsWith('data:') && trimmed.length > 200_000) return '';
  return trimmed;
}

function readBlobAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () => reject(new Error('Failed to read image data.'));
    reader.readAsDataURL(blob);
  });
}

function loadFileAsImage(file: File): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const objectUrl = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(objectUrl);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error('Unable to decode image file.'));
    };
    img.src = objectUrl;
  });
}

function canvasToBlob(
  canvas: HTMLCanvasElement,
  mimeType: string,
  quality: number
): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), mimeType, quality);
  });
}

/**
 * Compacts any image File client-side into a WebP or JPEG data URI strictly <= maxDataUrlLen
 * characters (default 175,000 chars) so both Express SQLite and Cloud Firestore persist it cleanly.
 */
export async function compactAvatarFileToDataUrl(
  file: File,
  maxDataUrlLen: number = MAX_FIRESTORE_AVATAR_DATA_URL_LENGTH
): Promise<string> {
  if (/^image\/svg\+xml$/i.test(file.type)) {
    throw new Error('SVG files are not allowed for profile pictures.');
  }

  // If Canvas is unavailable (non-DOM test env), fall back safely for small files
  if (typeof document === 'undefined') {
    const fallback = await readBlobAsDataUrl(file);
    if (fallback.length <= maxDataUrlLen) return fallback;
    throw new Error('Image is too large for offline compaction.');
  }

  const img = await loadFileAsImage(file);
  const attempts: Array<{ size: number; mime: string; quality: number }> = [
    { size: 256, mime: 'image/webp', quality: 0.86 },
    { size: 256, mime: 'image/webp', quality: 0.72 },
    { size: 224, mime: 'image/webp', quality: 0.64 },
    { size: 192, mime: 'image/jpeg', quality: 0.76 },
    { size: 160, mime: 'image/jpeg', quality: 0.66 },
    { size: 128, mime: 'image/jpeg', quality: 0.56 },
  ];

  const natW = Math.max(1, img.naturalWidth);
  const natH = Math.max(1, img.naturalHeight);
  const cropSide = Math.min(natW, natH);
  const sx = Math.max(0, Math.floor((natW - cropSide) / 2));
  const sy = Math.max(0, Math.floor((natH - cropSide) / 2));

  for (const step of attempts) {
    const canvas = document.createElement('canvas');
    canvas.width = step.size;
    canvas.height = step.size;
    const ctx = canvas.getContext('2d');
    if (!ctx) continue;

    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, step.size, step.size);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, sx, sy, cropSide, cropSide, 0, 0, step.size, step.size);

    const blob = await canvasToBlob(canvas, step.mime, step.quality);
    if (!blob) continue;

    const dataUrl = await readBlobAsDataUrl(blob);
    if (dataUrl && dataUrl.length <= maxDataUrlLen) {
      return dataUrl;
    }
  }

  const rawDataUrl = await readBlobAsDataUrl(file);
  if (rawDataUrl && rawDataUrl.length <= maxDataUrlLen) {
    return rawDataUrl;
  }

  throw new Error('Profile picture could not be compressed enough. Please choose a smaller image.');
}
