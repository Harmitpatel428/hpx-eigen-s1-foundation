/** Works on at most `most` things at a time; the others wait, first come first served. */
export function inTurn(most: number) {
  const line: (() => void)[] = [];
  let busy = 0;
  return async <T>(work: () => Promise<T>): Promise<T> => {
    if (busy < most) busy++;
    else await new Promise<void>((go) => line.push(go)); // whoever finishes hands over the place
    try { return await work(); } finally {
      const next = line.shift();
      if (next) next(); else busy--;
    }
  };
}
