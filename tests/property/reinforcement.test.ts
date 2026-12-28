import { expect, test } from 'bun:test';
import fc from 'fast-check';
import { appendReinforcement, isoDay } from '../../src/services/reinforcement/strength.js';
import { blendedScore, rankByStrength, recencyHeadSize } from '../../src/services/reinforcement/rank.js';

const today = new Date('2026-09-30T12:00:00Z');
const DAY_MS = 86_400_000;
const dayAgo = (age: number) => new Date(today.getTime() - age * DAY_MS);
const age = fc.integer({ min: 0, max: 180 });

test('reinforcement-append: repeated same-day append is idempotent and overflow is FIFO', () => {
  fc.assert(fc.property(
    fc.array(age, { minLength: 1, maxLength: 60 }), fc.integer({ min: 1, max: 13 }),
    (ages, maxHistory) => {
      let actual: string[] = [];
      const queue: string[] = [];
      for (const ageInDays of ages) {
        const date = dayAgo(ageInDays);
        const day = isoDay(date);
        const before = actual.slice();
        const next = appendReinforcement(actual, date, maxHistory);
        if (queue.includes(day)) {
          expect(next).toBe(actual);
        } else {
          queue.push(day);
          if (queue.length > maxHistory) queue.shift();
        }
        expect(actual).toEqual(before);
        expect(next).toEqual(queue);
        expect(appendReinforcement(next, date, maxHistory)).toBe(next);
        actual = next;
      }
    },
  ));
});

test('reinforcement-valid-history: malformed dates do not boost an observation', () => {
  const malformed = fc.oneof(
    fc.nat().map(number => `undated-${number}`),
    fc.integer({ min: 13, max: 99 }).map(month => `2026-${month}-01`),
    fc.integer({ min: 32, max: 99 }).map(day => `2026-06-${day}`),
    fc.constantFrom('2026-02-30', '2026-06-31', '2026-6-1'),
  );
  fc.assert(fc.property(
    fc.array(age, { maxLength: 8 }), fc.array(malformed, { minLength: 1, maxLength: 5 }),
    fc.integer({ min: 1, max: 10 }), (ages, malformedDates, alpha) => {
      const validDates = ages.map(day => isoDay(dayAgo(day)));
      const item = { created_at_epoch: dayAgo(181).getTime(), reinforcement_dates: JSON.stringify(validDates) };
      const mixed = { ...item, reinforcement_dates: JSON.stringify([...validDates, ...malformedDates]) };
      expect(blendedScore(mixed, today, alpha)).toBeCloseTo(blendedScore(item, today, alpha), 12);
    },
  ));
});

test('reinforcement-trim: the creation seed has no score effect before or after FIFO eviction', () => {
  const recentDays = fc.uniqueArray(age, { minLength: 2, maxLength: 15 });
  fc.assert(fc.property(recentDays, fc.integer({ min: 1, max: 10 }), (ages, alpha) => {
    const created = dayAgo(181);
    const seed = isoDay(created);
    const retained = ages.map(day => isoDay(dayAgo(day)));
    const withSeed = [retained[0], seed, ...retained.slice(1)];
    const scoreFor = (dates: string[]) => blendedScore({
      created_at_epoch: created.getTime(), reinforcement_dates: JSON.stringify(dates),
    }, today, alpha);
    expect(scoreFor(withSeed)).toBeCloseTo(scoreFor(retained), 12);
    expect(scoreFor(retained)).toBeGreaterThan(scoreFor(retained.slice(1)));
  }));
});
