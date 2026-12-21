import { GetObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { unsupportedFile } from './errors';

/**
 * Reads a stored upload for recognition without trusting its size.
 *
 * The browser uploads straight to storage with a presigned PUT that does not pin the length, and the
 * size check in preprocessing ran only after the whole object was already in memory. An object far
 * above the limit therefore cost the worker its full size in RAM before being refused — and the
 * worker holds the database connection and the leased jobs of the whole queue. Here the declared
 * length is refused first, and the stream is cut as soon as it passes the limit, so the worst case
 * is the limit itself, not the object.
 *
 * An oversized file is the uploader's file, not a fault of the subsystem: `file_too_large` is the
 * same terminal, per-item refusal that preprocessing gives (security review 21.12.2026).
 */
export async function downloadBounded(
  deps: { s3: Pick<S3Client, 'send'>; bucket: string },
  objectKey: string,
  maxBytes: number,
): Promise<Buffer> {
  const res = await deps.s3.send(new GetObjectCommand({ Bucket: deps.bucket, Key: objectKey }));
  if (res.ContentLength !== undefined && res.ContentLength > maxBytes) {
    destroyBody(res.Body);
    throw tooLarge(res.ContentLength);
  }
  const body = res.Body as AsyncIterable<Uint8Array> | undefined;
  if (!body || typeof body[Symbol.asyncIterator] !== 'function') {
    throw new Error('S3 вернул пустое тело объекта');
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of body) {
    total += chunk.byteLength;
    if (total > maxBytes) {
      destroyBody(res.Body);
      throw tooLarge(total, true);
    }
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks, total);
}

function tooLarge(bytes: number, partial = false): Error {
  const mb = Math.round(bytes / 1024 / 1024);
  return unsupportedFile(
    'file_too_large',
    `Файл больше допустимого: ${partial ? 'более ' : ''}${mb} МБ.`,
  );
}

/** Stops the transfer instead of letting the rest of an oversized object drain into the socket. */
function destroyBody(body: unknown): void {
  const stream = body as { destroy?: () => void } | undefined;
  stream?.destroy?.();
}
