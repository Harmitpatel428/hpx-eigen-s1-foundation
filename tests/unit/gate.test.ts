import { describe, expect, it } from '@jest/globals';
import type { Request } from 'express';
import { addressOf } from '../../src/services/auth/gate';

const of = (ip?: string) => addressOf({ ip } as Request);

describe('whose tries these are', () => {
  it('one IPv6 network is one visitor, however many addresses it uses', () => {
    const home = of('2001:db8:1:2:aaaa:bbbb:cccc:1');
    for (const ip of ['2001:db8:1:2::9', '2001:0db8:0001:0002:ffff:ffff:ffff:ffff', '2001:DB8:1:2:0:0:0:0', '2001:db8:1:2::9%eth0']) expect(of(ip)).toBe(home);
    for (const ip of ['2001:db8:1:3::9', '2001:db8:2:2::9', '2001:db8::2:0:0:9']) expect(of(ip)).not.toBe(home);
    expect(of('::1')).toBe(of('::2'));
  });

  it('an IPv4 address stands for itself, also when it is written as IPv6', () => {
    expect(of('203.0.113.7')).toBe('203.0.113.7');
    expect(of('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(of('::ffff:203.0.113.8')).not.toBe(of('::ffff:203.0.113.7'));
    expect(of(undefined)).toBe('unknown');
  });
});
