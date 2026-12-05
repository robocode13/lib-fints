import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BankingInformation } from '../bankingInformation.js';
import { FinTSConfig } from '../config.js';
import { Dialog } from '../dialog.js';
import { HttpClient } from '../httpClient.js';
import type { CustomerMessage } from '../message.js';
import { HKIDN } from '../segments/HKIDN.js';
import { registerSegments } from '../segments/registry.js';

registerSegments();

const message = {
	encode: () => "HNHBK:1:3'",
	toString: () => 'HNHBK',
} as unknown as CustomerMessage;

function bankReply(text: string, init?: ResponseInit): Response {
	return new Response(Buffer.from(text, 'latin1').toString('base64'), init);
}

describe('HttpClient checks on the bank reply', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it('fails on a reply without the bank answer to the message', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => bankReply("HNHBK:1:3+000000000100+300+DIALOG1+1'")),
		);

		await expect(new HttpClient('http://bank.example').sendMessage(message)).rejects.toThrow(
			'The bank reply carried no answer',
		);
	});

	it('accepts a reply with the bank answer to the message', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async () =>
				bankReply("HNHBK:1:3+000000000100+300+DIALOG1+1'HIRMG:2:2+0010::Entgegengenommen.'"),
			),
		);

		const reply = await new HttpClient('http://bank.example').sendMessage(message);

		expect(reply.getBankAnswers().map((answer) => answer.code)).toEqual([10]);
	});

	it('accepts a reply that answers only the orders', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async () =>
				bankReply("HNHBK:1:3+000000000100+300+DIALOG1+1'HIRMS:2:2:3+0020::Auftrag ausgefuehrt.'"),
			),
		);

		const reply = await new HttpClient('http://bank.example').sendMessage(message);

		expect(reply.getBankAnswers().map((answer) => answer.code)).toEqual([20]);
	});

	it('does not follow a redirect', async () => {
		const fetch = vi.fn(
			async () =>
				new Response(null, { status: 302, headers: { location: 'http://elsewhere.example' } }),
		);
		vi.stubGlobal('fetch', fetch);

		await expect(new HttpClient('http://bank.example').sendMessage(message)).rejects.toThrow(
			'Request failed with status code 302',
		);
		expect(fetch).toHaveBeenCalledWith(
			'http://bank.example',
			expect.objectContaining({ redirect: 'manual' }),
		);
	});
});

describe('Dialog with a bank reply that carries no answer', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it('resolves with a failed response and ends the dialog', async () => {
		const fetch = vi.fn(async () => bankReply("HNHBK:1:3+000000000100+300+DIALOG1+1'"));
		vi.stubGlobal('fetch', fetch);
		const config = FinTSConfig.fromBankingInformation(
			'PRODUCT',
			'1.0',
			{
				systemId: 'SYSTEM1',
				bankMessages: [],
				bpd: {
					version: 1,
					bankId: '12030000',
					bankName: 'Mock Bank',
					countryCode: 280,
					url: 'http://bank.example',
					allowedTransactions: [],
					supportedTanMethods: [],
					availableTanMethodIds: [],
					maxTransactionsPerMessage: 1,
					supportedLanguages: [],
					supportedHbciVersions: [300],
				},
			} as unknown as BankingInformation,
			'user',
			'pin',
		);
		const dialog = new Dialog(config);

		const response = (await dialog.start()).get(HKIDN.Id);

		expect(response?.success).toBe(false);
		expect(response?.error?.message).toBe('The bank reply carried no answer');
		expect(dialog.hasEnded).toBe(true);
		expect(fetch).toHaveBeenCalledTimes(1);
	});
});
