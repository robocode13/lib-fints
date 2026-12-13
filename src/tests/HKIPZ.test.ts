import { describe, expect, it } from 'vitest';
import { decode, encode } from '../segment.js';
import type { HKIPZSegment } from '../segments/HKIPZ.js';
import { registerSegments } from '../segments/registry.js';

registerSegments();

describe('HKIPZ v1', () => {
	it('decode and encode roundtrip matches', () => {
		const text =
			"HKIPZ:3:1+DE02120300000000202051:BYLADEM1001+urn?:iso?:std?:iso?:20022?:tech?:xsd?:pain.001.001.09+@13@<Document/>+:'";
		const segment = decode(text) as HKIPZSegment;

		expect(segment.account).toEqual({ iban: 'DE02120300000000202051', bic: 'BYLADEM1001' });
		expect(segment.sepaDescriptor).toBe('urn:iso:std:iso:20022:tech:xsd:pain.001.001.09');
		expect(segment.sepaPainMessage).toBe('<Document/>+:');
		expect(encode(segment)).toBe(text);
	});
});
