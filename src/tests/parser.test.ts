import { describe, expect, it } from 'vitest';
import { splitBySeparator } from '../parser.js';

describe('splitBySeparator', () => {
	it('works with binary elements', () => {
		const text =
			"HNVSD:999:1+@105@HNSHK:2:4+PIN:1+999+6506545+1+1+1::0+1+1:20240121:120140+1:999:1+6:10:16+280:12030000:1234567890_p:S:0:0''HNHBS:7:1+1'";

		const segments = splitBySeparator(text, "'");

		expect(segments.length).toBe(2);
		expect(segments[0].slice(0, 5)).toBe('HNVSD');
		expect(segments[1].slice(0, 5)).toBe('HNHBS');
	});

	it('ignores escaped separators', () => {
		const text = 'HNSHK:2:4+PIN:1+999+hello?+world??+3+2+1';

		const segments = splitBySeparator(text, '+');

		expect(segments.length).toBe(7);
		expect(segments[0]).toBe('HNSHK:2:4');
		expect(segments[1]).toBe('PIN:1');
		expect(segments[3]).toBe('hello?+world??');
		expect(segments[6]).toBe('1');
	});

	it('does not take a binary value ending in ? as escaping the next separator', () => {
		const segments = splitBySeparator("HIVPP:5:1:3+@3@AB?'HNHBS:7:1+1'", "'");

		expect(segments).toEqual(['HIVPP:5:1:3+@3@AB?', 'HNHBS:7:1+1']);
	});

	describe('an "@" that does not start binary data', () => {
		it('stays a character of the text and does not hang', () => {
			expect(splitBySeparator('x@1 ', "'")).toEqual(['x@1 ']);
			expect(
				splitBySeparator("HIRMG:2:2+0010::Hilfe unter info@24bank.de.'HNHBS:3:1+1'", "'"),
			).toEqual(['HIRMG:2:2+0010::Hilfe unter info@24bank.de.', 'HNHBS:3:1+1']);
		});

		it('keeps the segments behind it when a later segment has binary data', () => {
			expect(
				splitBySeparator(
					"HIRMG:2:2+0010::info@24bank.de.'HITAN:3:7:4+4++ref+Text+@5@abcde'HNHBS:4:1+1'",
					"'",
				),
			).toEqual([
				'HIRMG:2:2+0010::info@24bank.de.',
				'HITAN:3:7:4+4++ref+Text+@5@abcde',
				'HNHBS:4:1+1',
			]);
		});

		it('skips empty binary data as a whole', () => {
			expect(splitBySeparator("HITAN:2:7:3+4+@0@+7 Tage'HNHBS:3:1+1'", "'")).toEqual([
				'HITAN:2:7:3+4+@0@+7 Tage',
				'HNHBS:3:1+1',
			]);
		});

		it('does not read a sign or trailing text as a length', () => {
			for (const text of ['a@-3@b', 'a@+5@b', 'a@24bank@b', 'a@@b']) {
				expect(splitBySeparator(`${text}'c`, "'")).toEqual([text, 'c']);
			}
		});

		it('still skips real binary data, including a separator inside it', () => {
			expect(splitBySeparator("A+@3@a'b'C'D", "'")).toEqual(["A+@3@a'b", 'C', 'D']);
		});
	});
});
