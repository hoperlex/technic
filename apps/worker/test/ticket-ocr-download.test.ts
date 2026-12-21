import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { downloadBounded } from '../src/ticket-ocr/download';
import { TicketFileError } from '../src/ticket-ocr/errors';

/**
 * The recognition jobs read a stored upload whose length the presigned PUT never pinned. The
 * download must refuse an oversized object before holding it in memory: by the declared length
 * when storage reports one, and by counting the stream when it does not.
 */

const LIMIT = 1024;

function storage(body: Readable, contentLength?: number) {
  let sent = 0;
  return {
    sent: () => sent,
    deps: {
      bucket: 'test-bucket',
      s3: {
        send: async () => {
          sent += 1;
          return { Body: body, ContentLength: contentLength };
        },
      },
    },
  };
}

/** A stream that counts how much of it was actually read. */
function counted(chunks: number, chunkBytes: number): { stream: Readable; read: () => number } {
  let produced = 0;
  const stream = Readable.from(
    (function* () {
      for (let i = 0; i < chunks; i += 1) {
        produced += chunkBytes;
        yield Buffer.alloc(chunkBytes, 1);
      }
    })(),
  );
  return { stream, read: () => produced };
}

async function refusal(promise: Promise<unknown>): Promise<TicketFileError> {
  return promise.then(
    () => {
      throw new Error('the download was expected to be refused');
    },
    (e: unknown) => e as TicketFileError,
  );
}

describe('downloadBounded', () => {
  it('returns the bytes of an object within the limit', async () => {
    const { deps } = storage(Readable.from([Buffer.from('abc'), Buffer.from('def')]), 6);

    const bytes = await downloadBounded(deps as never, 'key', LIMIT);

    expect(bytes.toString()).toBe('abcdef');
  });

  it('refuses by the declared length without reading the body', async () => {
    const body = counted(100, 512);
    const { deps } = storage(body.stream, 100 * 512);

    const error = await refusal(downloadBounded(deps as never, 'key', LIMIT));

    expect(error).toBeInstanceOf(TicketFileError);
    expect(error.code).toBe('file_too_large');
    expect(error.errorClass).toBe('terminal');
    expect(body.read()).toBe(0);
  });

  it('cuts a stream with no declared length as soon as it passes the limit', async () => {
    const body = counted(100, 512);
    const { deps } = storage(body.stream);

    const error = await refusal(downloadBounded(deps as never, 'key', LIMIT));

    expect(error.code).toBe('file_too_large');
    // The limit plus at most the chunk that crossed it, plus what the stream buffered ahead —
    // never the whole object.
    expect(body.read()).toBeLessThan(100 * 512);
    expect(body.stream.destroyed).toBe(true);
  });

  it('an object exactly at the limit passes', async () => {
    const { deps } = storage(Readable.from([Buffer.alloc(LIMIT)]), LIMIT);

    await expect(downloadBounded(deps as never, 'key', LIMIT)).resolves.toHaveLength(LIMIT);
  });
});
