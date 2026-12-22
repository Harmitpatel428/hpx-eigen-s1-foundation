import { describe, it, expect } from '@jest/globals';
import { planBulkAssign, caseAssignBlock } from '../../src/domain/bulk-assign';

const rows = [{ id: 'a', assignedTo: null }, { id: 'b', assignedTo: 'old' }, { id: 'c', assignedTo: 'target' }];

describe('caseAssignBlock', () => {
  it.each([
    ['TRANSFERRED_TO_PROCESS', 'ACCEPTED', null],
    ['TRANSFERRED_TO_PROCESS', 'COMPLETED', 'CASE_FROZEN'],
    ['PENDING_PROCESS_REVIEW', 'PENDING_REVIEW', 'OUT_OF_WINDOW'],
    ['RETURNED_TO_DOCUMENTATION', 'RETURNED', 'OUT_OF_WINDOW'],
    ['TRANSFERRED_TO_PROCESS', 'NONE', 'OUT_OF_WINDOW'],
  ] as const)('%s + %s -> %s', (status, state, expected) => {
    expect(caseAssignBlock(status, state)).toBe(expected);
  });
});

describe('planBulkAssign', () => {
  it('splits rows into changed and unchanged, keeping the previous assignee', () => {
    const plan = planBulkAssign(['a', 'b', 'c'], rows, null, 'target');
    expect(plan).toEqual({ rejected: [], changed: [rows[0], rows[1]], unchanged: [rows[2]] });
  });

  it('collapses duplicate ids', () => {
    expect(planBulkAssign(['a', 'a', 'a'], rows, null, 'target').changed).toEqual([rows[0]]);
    expect(planBulkAssign(['x', 'x'], rows, null, 'target').rejected).toEqual([{ selectionId: 'x', reason: 'NOT_ON_CASE' }]);
  });

  it('any rejected item empties the write set (atomic)', () => {
    expect(planBulkAssign(['a', 'x'], rows, null, 'target')).toEqual({
      rejected: [{ selectionId: 'x', reason: 'NOT_ON_CASE' }], changed: [], unchanged: [],
    });
  });

  it('a blocked case rejects every item; an unknown id stays NOT_ON_CASE', () => {
    expect(planBulkAssign(['a', 'x'], rows, 'CASE_FROZEN', 'target').rejected).toEqual([
      { selectionId: 'a', reason: 'CASE_FROZEN' }, { selectionId: 'x', reason: 'NOT_ON_CASE' },
    ]);
  });
});
