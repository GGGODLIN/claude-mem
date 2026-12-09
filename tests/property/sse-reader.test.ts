import { expect, test } from 'bun:test';
import fc from 'fast-check';
import {
  iterateByteStream,
  readSseEvents,
  SseEventTooLargeError,
  StreamEndedEarlyError,
  type SseEvent,
} from '../../src/shared/sse-reader.js';

const encoder = new TextEncoder();
const text = fc.string({ unit: fc.constantFrom('a', 'b', ':', ' ', '漢', '🙂', 'é'), maxLength: 16 });
const lineBreak = fc.constantFrom('\r', '\n', '\r\n');

async function* chunks(wire: string, widths: number[]) {
  const bytes = encoder.encode(wire);
  for (let offset = 0, i = 0; offset < bytes.length; i++) {
    const width = widths[i % widths.length];
    yield bytes.subarray(offset, offset + width);
    offset += width;
  }
}

async function collect(events: AsyncIterable<SseEvent>): Promise<SseEvent[]> {
  const output: SseEvent[] = [];
  for await (const event of events) output.push(event);
  return output;
}

test('sse-framing: byte boundaries preserve line breaks, comments and event fields', async () => {
  const record = fc.record({
    name: fc.option(text, { nil: undefined }),
    id: fc.option(text, { nil: undefined }),
    data: fc.array(text, { minLength: 1, maxLength: 4 }),
  });
  await fc.assert(fc.asyncProperty(
    fc.array(record, { minLength: 1, maxLength: 6 }),
    lineBreak,
    fc.array(fc.integer({ min: 1, max: 15 }), { minLength: 1, maxLength: 8 }),
    async (records, newline, widths) => {
      const wire = records.map(({ name, id, data }) => [
        ': keepalive',
        ...(name === undefined ? [] : [`event: ${name}`]),
        ...(id === undefined ? [] : [`id: ${id}`]),
        ...data.map(line => `data: ${line}`),
        '',
        '',
      ].join(newline)).join('') + `data: unfinished${newline}`;
      let pings = 0;
      const output = await collect(readSseEvents(chunks(wire, widths), { onActivity: () => { pings++; } }));
      let lastId: string | undefined;
      expect(output).toEqual(records.map(({ name, id, data }) => {
        lastId = id ?? lastId;
        return { event: name || 'message', data: data.join('\n'), ...(lastId === undefined ? {} : { id: lastId }) };
      }));
      expect(pings).toBe(records.length);
    },
  ));
});

test('sse-comment-cap: splitting a comment does not consume an event byte budget', async () => {
  await fc.assert(fc.asyncProperty(text, fc.integer({ min: 1, max: 30 }), lineBreak, async (value, extra, newline) => {
    const field = `data: ${value}`;
    const maxEventBytes = encoder.encode(field).length;
    const wire = [field, `:${'p'.repeat(maxEventBytes + extra)}`, '', ''].join(newline);
    const parse = (width: number) => collect(readSseEvents(chunks(wire, [width]), { maxEventBytes }));
    const whole = await parse(encoder.encode(wire).length);
    expect(whole).toEqual([{ event: 'message', data: value }]);
    expect(await parse(1)).toEqual(whole);
  }));
});

test('sse-error-prefix: dispatch already completed events before a later event exceeds the cap', async () => {
  await fc.assert(fc.asyncProperty(text, fc.integer({ min: 1, max: 30 }), lineBreak, async (value, extra, newline) => {
    const field = `data: ${value}`;
    const maxEventBytes = encoder.encode(field).length;
    const wire = [field, '', field + 'x'.repeat(extra), '', ''].join(newline);
    const read = async (width: number) => {
      const seen: SseEvent[] = [];
      try {
        for await (const event of readSseEvents(chunks(wire, [width]), { maxEventBytes })) seen.push(event);
        throw new Error('Expected the later event to exceed its budget');
      } catch (error) {
        expect(error).toBeInstanceOf(SseEventTooLargeError);
      }
      return seen;
    };
    expect(await read(1)).toEqual([{ event: 'message', data: value }]);
    expect(await read(encoder.encode(wire).length)).toEqual([{ event: 'message', data: value }]);
  }));
});

test('sse-terminal: EOF is accepted exactly when a terminal event was dispatched', async () => {
  await fc.assert(fc.asyncProperty(text, fc.boolean(), lineBreak, async (value, complete, newline) => {
    const wire = ['event: done', `data: ${value}`, ...(complete ? ['', ''] : [''])].join(newline);
    const output = collect(readSseEvents(chunks(wire, [1, 3, 2]), { terminalEventNames: ['done'] }));
    if (complete) {
      expect(await output).toEqual([{ event: 'done', data: value }]);
    } else {
      await expect(output).rejects.toBeInstanceOf(StreamEndedEarlyError);
    }
  }));
});

test('sse-reader-lock: partial consumers release the cancellation lock even on a rejected cancel', async () => {
  await fc.assert(fc.asyncProperty(text, fc.boolean(), async (value, cancelRejects) => {
    let cancels = 0;
    const error = new Error('in-memory cancel rejected');
    const bytes = encoder.encode(value);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(bytes); },
      cancel() {
        cancels++;
        if (cancelRejects) return Promise.reject(error);
      },
    });
    const iterator = iterateByteStream(stream);
    expect((await iterator.next()).value).toEqual(bytes);
    expect(stream.locked).toBe(true);
    if (cancelRejects) {
      await expect(iterator.return(undefined)).rejects.toBe(error);
    } else {
      expect((await iterator.return(undefined)).done).toBe(true);
    }
    expect(cancels).toBe(1);
    expect(stream.locked).toBe(false);
  }));
});
