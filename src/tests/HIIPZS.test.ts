import { describe, expect, it } from 'vitest';
import { decode, encode } from '../segment.js';
import type { HIIPZSSegment } from '../segments/HIIPZS.js';
import { registerSegments } from '../segments/registry.js';

registerSegments();

describe('HIIPZS v1', () => {
	it('decode and encode roundtrip matches', () => {
		const text =
			"HIIPZS:80:1:4+1+1+1+SALA;PENS:urn?:iso?:std?:iso?:20022?:tech?:xsd?:pain.001.001.03:urn?:iso?:std?:iso?:20022?:tech?:xsd?:pain.001.001.09'";
		const segment = decode(text) as HIIPZSSegment;

		expect(segment.params).toEqual({
			purposeCodes: 'SALA;PENS',
			supportedSepaFormats: [
				'urn:iso:std:iso:20022:tech:xsd:pain.001.001.03',
				'urn:iso:std:iso:20022:tech:xsd:pain.001.001.09',
			],
		});
		expect(encode(segment)).toBe(text);
	});

	it.each([
		["HIIPZS:80:1:4+1+1+1'"],
		["HIIPZS:80:1:4+1+1+1+'"],
		["HIIPZS:80:1:4+1+1+1+:'"],
	])('reads parameters that list nothing: %s', (text) => {
		const segment = decode(text) as HIIPZSSegment;

		expect(segment.maxTrans).toBe(1);
		expect(segment.params).toBeUndefined();
	});
});
