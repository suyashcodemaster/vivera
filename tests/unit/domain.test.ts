import { describe, expect, it } from 'vitest';
import {
  csvCell,
  isEmailEligible,
  maskEmail,
  normalizeDomain,
  parseCanonicalQr,
  sanitizeDisplayName,
  sanitizeNextPath,
} from '../../src/shared/validation.ts';

describe('domain eligibility and validation', () => {
  it('normalizes valid domains and rejects unsafe values', () => {
    expect(normalizeDomain(' @VITStudent.ac.in ')).toBe('vitstudent.ac.in');
    expect(normalizeDomain('')).toBeNull();
    expect(normalizeDomain(null)).toBeNull();
    expect(() => normalizeDomain('*.vitstudent.ac.in')).toThrow();
    expect(() => normalizeDomain('https://vitstudent.ac.in')).toThrow();
    expect(() => normalizeDomain('vitstudent.ac.in.')).toThrow();
    expect(() => normalizeDomain('localhost')).toThrow();
    expect(() => normalizeDomain('vit student.ac.in')).toThrow();
  });

  it('enforces exact domain equality rejecting lookalikes and subdomains', () => {
    expect(isEmailEligible('alice@vitstudent.ac.in', 'vitstudent.ac.in')).toBe(true);
    expect(isEmailEligible('ALICE@VITSTUDENT.AC.IN', 'vitstudent.ac.in')).toBe(true);
    expect(isEmailEligible('alice@sub.vitstudent.ac.in', 'vitstudent.ac.in')).toBe(false);
    expect(isEmailEligible('alice@evilvitstudent.ac.in', 'vitstudent.ac.in')).toBe(false);
    expect(isEmailEligible('alice@vit.ac.in', 'vitstudent.ac.in')).toBe(false);
    expect(isEmailEligible('anyone@example.com', null)).toBe(true);
  });

  it('masks emails, sanitizes next paths, names, QR syntax, and CSV formula prefixes', () => {
    expect(maskEmail('aarav@vitstudent.ac.in')).toBe('a***v@vitstudent.ac.in');
    expect(maskEmail('ab@vit.ac.in')).toBe('a***@vit.ac.in');

    expect(sanitizeNextPath('/checkout')).toBe('/checkout');
    expect(sanitizeNextPath('https://evil.test')).toBe('/seats');
    expect(sanitizeNextPath('//evil.test')).toBe('/seats');

    expect(sanitizeDisplayName('  Aarav Rao  ')).toBe('Aarav Rao');
    expect(sanitizeDisplayName('Bad\nName')).toBeNull();
    expect(sanitizeDisplayName('x'.repeat(61))).toBeNull();

    const validTag = 'A'.repeat(43);
    const tid = '123e4567-e89b-42d3-a456-426614174000';
    expect(parseCanonicalQr(`VV1.2.${tid}.${validTag}`)).toEqual({
      gate: 2,
      ticketId: tid,
      tag: validTag,
    });
    expect(parseCanonicalQr(`VV1.3.${tid}.${validTag}`)).toBeNull();
    expect(parseCanonicalQr(`https://evil/${tid}`)).toBeNull();

    expect(csvCell('=SUM(A1:A2)')).toBe("'=SUM(A1:A2)");
    expect(csvCell('+cmd|calc')).toBe("'+cmd|calc");
    expect(csvCell('\t=1+1')).toBe("'\t=1+1");
    expect(csvCell('He said "hi"')).toBe('"He said ""hi"""');
  });
});
