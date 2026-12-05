import { afterEach, describe, expect, it, vi } from 'vitest';
import { BankCommunicationError } from '../bankCommunicationError.js';
import { HttpClient } from '../httpClient.js';
import type { CustomerMessage } from '../message.js';

const message = {
	encode: () => "HNHBK:1:3'",
	toString: () => 'HNHBK',
} as unknown as CustomerMessage;

describe('HttpClient failures', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it('reports a network failure as a BankCommunicationError with the original as cause', async () => {
		const original = new TypeError('fetch failed');
		vi.stubGlobal('fetch', vi.fn().mockRejectedValue(original));

		const error = await new HttpClient('http://bank.example').sendMessage(message).catch((e) => e);

		expect(error).toBeInstanceOf(BankCommunicationError);
		expect(error.message).toBe('fetch failed');
		expect(error.cause).toBe(original);
	});

	it('reports a timeout the same way and keeps the TimeoutError as cause', async () => {
		const original = new DOMException('timed out', 'TimeoutError');
		vi.stubGlobal('fetch', vi.fn().mockRejectedValue(original));

		const error = await new HttpClient('http://bank.example').sendMessage(message).catch((e) => e);

		expect(error).toBeInstanceOf(BankCommunicationError);
		expect(error.cause.name).toBe('TimeoutError');
	});

	it('reports a failing HTTP status as a BankCommunicationError', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => new Response('down', { status: 503 })),
		);

		const error = await new HttpClient('http://bank.example').sendMessage(message).catch((e) => e);

		expect(error).toBeInstanceOf(BankCommunicationError);
		expect(error.message).toBe('Request failed with status code 503');
	});

	it('does not wrap an error in our own message (it is not a communication failure)', async () => {
		const fetchMock = vi.fn();
		vi.stubGlobal('fetch', fetchMock);
		const broken = {
			...message,
			encode: () => {
				throw new Error('a Text value must not exceed its maximum length');
			},
		} as unknown as CustomerMessage;

		const error = await new HttpClient('http://bank.example').sendMessage(broken).catch((e) => e);

		expect(error).not.toBeInstanceOf(BankCommunicationError);
		expect(error.message).toBe('a Text value must not exceed its maximum length');
		expect(fetchMock).not.toHaveBeenCalled();
	});
});
