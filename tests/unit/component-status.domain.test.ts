import { ComponentProcessStatus as C } from '@prisma/client';
import { ComponentAction, nextComponentStatus } from '../../src/domain/component-status';

const STATUSES = [C.NOT_STARTED, C.IN_PROGRESS, C.COMPLETED];
const ACTIONS: ComponentAction[] = ['start', 'complete', 'reopen'];

const LEGAL: Record<string, C> = {
  'start:NOT_STARTED': C.IN_PROGRESS,
  'complete:IN_PROGRESS': C.COMPLETED,
  'reopen:COMPLETED': C.IN_PROGRESS,
};

describe('nextComponentStatus transition grid', () => {
  it('start: NOT_STARTED → IN_PROGRESS', () => {
    expect(nextComponentStatus('start', C.NOT_STARTED)).toBe(C.IN_PROGRESS);
  });
  it('complete: IN_PROGRESS → COMPLETED', () => {
    expect(nextComponentStatus('complete', C.IN_PROGRESS)).toBe(C.COMPLETED);
  });
  it('reopen: COMPLETED → IN_PROGRESS', () => {
    expect(nextComponentStatus('reopen', C.COMPLETED)).toBe(C.IN_PROGRESS);
  });

  for (const action of ACTIONS) {
    for (const from of STATUSES) {
      const key = `${action}:${from}`;
      if (LEGAL[key]) continue;
      it(`${key} → null`, () => {
        expect(nextComponentStatus(action, from)).toBeNull();
      });
    }
  }
});
