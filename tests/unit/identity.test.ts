import { check, parse, prefixFrom, slugsFrom, splitName } from '../../src/domain/identity';
import cases from './identity.cases.json';

type Field = keyof typeof parse;

describe('what we accept in public forms', () => {
  for (const field of ['companyName', 'name', 'email', 'phone', 'age', 'color', 'casePrefix'] as Field[]) {
    it.each(cases[field as keyof typeof cases] as unknown[][])(`${field}: %j becomes %j`, (typed, kept) => {
      expect(parse[field](typed)).toBe(kept);
    });
  }

  it('stops at the length limits, counted in characters people see', () => {
    expect(parse.companyName('क'.repeat(100))).toBe('क'.repeat(100));
    expect(parse.companyName('क'.repeat(101))).toBeNull();
    expect(parse.name('a'.repeat(81))).toBeNull();
    expect(parse.email(`${'a'.repeat(65)}@b.com`)).toBeNull();
  });

  it('refuses a huge input quickly instead of working through it', () => {
    const started = Date.now();
    for (const field of Object.keys(parse) as Field[]) expect(parse[field]('a '.repeat(500_000))).toBeNull();
    expect(Date.now() - started).toBeLessThan(200);
  });
});

describe('check', () => {
  it('reports every missing or wrong field at once, in words a person can act on', () => {
    const { values, errors } = check({ name: 'Meera Nair', phone: '12', companyName: undefined }, ['name', 'phone', 'companyName']);
    expect(values.name).toBe('Meera Nair');
    expect(Object.keys(errors)).toEqual(['phone', 'companyName']);
    expect(errors.phone).toMatch(/country code/);
  });

  it('ignores fields nobody asked for, such as a role or a firm ID', () => {
    const { values } = check({ name: 'Meera Nair', tenantId: 'x', role: 'admin' }, ['name']);
    expect(values).toEqual({ name: 'Meera Nair' });
  });
});

describe('a firm may take any name', () => {
  it.each(['State Bank of India', 'Government of Gujarat', 'HPX Eigen Technologies', 'HDFC Bank Helpdesk', 'भारत सरकार'])('%s is taken as typed', (name) => {
    expect(parse.companyName(name)).toBe(name);
  });

  it('gets a portal address made from that name', () => {
    expect(slugsFrom('HPX Eigen Technologies')[0]).toBe('hpx-eigen-technologies');
    expect(parse.slug('state-bank-of-india')).toBe('state-bank-of-india');
  });
});

describe('what a name suggests', () => {
  it.each([
    ['V4UB Solutions', 'V4UB'], ['Saral Filings', 'SARAL'], ['Consolidated Tax Advisers', 'CTA'], ['Internationalisation', 'INTERN'],
    ["O'Brien & Søn A/S", 'OBRIEN'], ['Élan Vital', 'ELAN'], ['3M', '3M'], ['24/7 Services', '27S'], ['HPX Traders', 'HT'], ['श्री गणेश', 'CASE'],
  ])('%s suggests the Case ID prefix %s', (name, prefix) => {
    expect(prefixFrom(name)).toBe(prefix);
    expect(parse.casePrefix(prefix)).toBe(prefix);
  });

  it.each([
    ['V4UB Solutions', ['v4ub', 'v4ub-solutions']],
    ['Sharma & Associates Pvt. Ltd.', ['sharma', 'sharma-associates-pvt-ltd']],
    ['Saral Filings', ['saral-filings']],
    ['Café Søn', ['cafe-son']],
    ['श्री गणेश', []],
    ['Support', []], // reserved for us
  ])('%s suggests the portal addresses %j', (name, slugs) => expect(slugsFrom(name)).toEqual(slugs));

  it.each([['Meera Nair', 'Meera', 'Nair'], ['A. P. J. Abdul Kalam', 'A.', 'P. J. Abdul Kalam'], ['Priya', 'Priya', null]])('%s is stored as %s and %s', (name, firstName, lastName) => {
    expect(splitName(name)).toEqual({ firstName, lastName });
  });
});

describe('a portal address', () => {
  it.each([['V4UB', 'v4ub'], ['v4ub-solutions', 'v4ub-solutions'], ['ab', null], ['-ab', null], ['a--b', null], ['login', null], ['state-bank', 'state-bank'], ['hpx-eigen', 'hpx-eigen'], ['v4ub/../admin', null], ['v4ub.com', null]])('%s becomes %s', (typed, kept) => {
    expect(parse.slug(typed)).toBe(kept);
  });
});
