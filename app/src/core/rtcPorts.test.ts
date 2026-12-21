import { describe, expect, it } from 'vitest';
import { parsePortRange, samePorts } from './rtcPorts';

describe('WebRTC UDP ports', () => {
  it('allows inclusive endpoints, including a single port', () => {
    expect(parsePortRange('1025', '65535')).toEqual({ min: 1025, max: 65535 });
    expect(parsePortRange('7800', '7800')).toEqual({ min: 7800, max: 7800 });
  });

  it.each([
    ['', '7899'], ['7800', ''], ['1024', '7800'], ['1025', '65536'],
    ['7801', '7800'], ['2e3', '7800'], ['7800.5', '7899'], ['+7800', '7899']
  ])('rejects invalid input %s–%s', (first, last) => {
    expect(parsePortRange(first, last)).toBeNull();
  });

  it('distinguishes automatic selection and pending manual changes', () => {
    const range = { min: 7800, max: 7899 };
    expect(samePorts(null, null)).toBe(true);
    expect(samePorts(range, null)).toBe(false);
    expect(samePorts(null, range)).toBe(false);
    expect(samePorts(range, { ...range })).toBe(true);
    expect(samePorts(range, { ...range, max: 7900 })).toBe(false);
  });
});
