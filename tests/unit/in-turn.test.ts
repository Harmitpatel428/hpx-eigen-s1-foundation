import { describe, expect, it } from '@jest/globals';
import { inTurn } from '../../src/utils/in-turn';

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

describe('inTurn', () => {
  it('works on so many at a time and takes the rest in the order they came', async () => {
    const turn = inTurn(2), began: number[] = []; let now = 0, most = 0;
    const said = await Promise.all([1, 2, 3, 4, 5].map((n) => turn(async () => { began.push(n); most = Math.max(most, ++now); await pause(5); now--; return n * 10; })));
    expect({ said, began, most }).toEqual({ said: [10, 20, 30, 40, 50], began: [1, 2, 3, 4, 5], most: 2 });
  });

  it('a failure reaches its own caller and frees the place', async () => {
    const turn = inTurn(1);
    const bad = turn(async () => { throw new Error('no'); });
    const good = turn(async () => 'yes');
    await expect(bad).rejects.toThrow('no');
    await expect(good).resolves.toBe('yes');
    await expect(turn(async () => 'again')).resolves.toBe('again');
  });
});
