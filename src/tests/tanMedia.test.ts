import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountType } from '../bankAccount.js';
import type { BankingInformation } from '../bankingInformation.js';
import { FinTSClient } from '../client.js';
import { TanMediaRequirement } from '../codes.js';
import { FinTSConfig } from '../config.js';
import { type CustomerMessage, Message } from '../message.js';
import type { HKTANSegment } from '../segments/HKTAN.js';
import { registerSegments } from '../segments/registry.js';

const { sendMessage } = vi.hoisted(() => ({ sendMessage: vi.fn() }));

vi.mock('../httpClient.js', () => ({
	HttpClient: class MockHttpClient {
		sendMessage = sendMessage;
	},
}));

registerSegments();

function bankingInformation(): BankingInformation {
	return {
		systemId: 'SYSTEM01',
		bankMessages: [],
		bpd: {
			version: 1,
			url: 'https://bank.example.com/fints',
			countryCode: 280,
			bankId: '10020030',
			bankName: 'Example Bank',
			allowedTransactions: [
				{ transId: 'HKTAB', versions: [5], tanRequired: false },
				{ transId: 'HKSPA', versions: [3], tanRequired: false },
			],
			maxTransactionsPerMessage: 1,
			supportedLanguages: [],
			supportedHbciVersions: [300],
			supportedTanMethods: [
				{
					id: 923,
					name: 'pushTAN',
					version: 7,
					isDecoupled: true,
					activeTanMediaCount: 1,
					activeTanMedia: ['iPhone'],
					tanMediaRequirement: TanMediaRequirement.Required,
				},
			],
			availableTanMethodIds: [923],
		},
		upd: {
			version: 1,
			usage: 0,
			bankAccounts: [
				{
					accountNumber: '1234567890',
					bank: { bankId: '10020030', country: 280 },
					iban: 'DE89370400440532013000',
					customerId: 'customer1',
					accountType: AccountType.CheckingAccount,
					currency: 'EUR',
					holder1: 'Test User',
					// Unknown, so that a regular dialog initialisation would add HKSPA
					isSepaAccount: undefined,
				},
			],
		},
	} as unknown as BankingInformation;
}

const INIT_OK =
	"HNHBK:1:3+000000000100+300+DIALOG1+1'HIRMG:2:2+0010::Nachricht entgegengenommen.'HIRMS:3:2:3+0020::Auftrag ausgefuehrt.'";

// Three media: an active one, an available one that is not active yet, and an active follow-up card
const HITAB_ANSWER =
	"HNHBK:1:3+000000000100+300+DIALOG1+2'HIRMG:2:2+0010::Nachricht entgegengenommen.'HIRMS:3:2:3+0020::Auftrag ausgefuehrt.'" +
	"HITAB:4:5:3+0+M:1::::::::::::iPhone::::::::+M:2::::::::::::Old phone::::::::+M:3::::::::::::Follow-up::::::::'";

const END_OK = "HNHBK:1:3+000000000100+300+DIALOG1+3'HIRMG:2:2+0100::Dialog beendet.'";

describe('FinTSClient.getTanMedia', () => {
	let sent: CustomerMessage[];

	beforeEach(() => {
		sent = [];
		const answers = [INIT_OK, HITAB_ANSWER, END_OK];
		sendMessage.mockReset();
		sendMessage.mockImplementation(async (message: CustomerMessage) => {
			sent.push(message);
			const next = answers.shift();
			if (!next) {
				throw new Error('unexpected request to the bank');
			}
			return Message.decode(next);
		});
	});

	function createClient(tanMediaName?: string): FinTSClient {
		return new FinTSClient(
			FinTSConfig.fromBankingInformation(
				'product',
				'1.0',
				bankingInformation(),
				'user',
				'pin',
				923,
				tanMediaName,
			),
		);
	}

	function hktanOf(message: CustomerMessage): HKTANSegment | undefined {
		return message.findSegment<HKTANSegment>('HKTAN');
	}

	it('refers the initialisation to HKTAB without making up a TAN media name', async () => {
		await createClient().getTanMedia();

		const init = sent[0];
		expect(init.findSegment('HKIDN')).toBeDefined();
		expect(hktanOf(init)?.segId).toBe('HKTAB');
		// A TAN method that requires a media name would otherwise send 'default'
		expect(hktanOf(init)?.tanMedia).toBeUndefined();
	});

	it('keeps a known TAN media name in the initialisation', async () => {
		await createClient('iPhone').getTanMedia();

		expect(hktanOf(sent[0])?.tanMedia).toBe('iPhone');
	});

	it('sends only HKTAB after the initialisation, without the orders a regular one adds', async () => {
		await createClient().getTanMedia();

		const orders = sent.map((message) =>
			message.segments
				.map((segment) => segment.header.segId)
				.filter((segId) => /^HK/.test(segId) && segId !== 'HKTAN'),
		);
		expect(orders).toEqual([['HKIDN', 'HKVVB'], ['HKTAB'], ['HKEND']]);
	});

	it('returns only the active TAN media', async () => {
		const response = await createClient().getTanMedia();

		expect(response.success).toBe(true);
		expect(response.tanMediaList).toEqual(['iPhone', 'Follow-up']);
	});

	it('reports a refused request as a failed response', async () => {
		const answers = [
			INIT_OK,
			"HNHBK:1:3+000000000100+300+DIALOG1+2'HIRMG:2:2+9050::Teilweise fehlerhaft.'HIRMS:3:2:3+9010::Auftrag abgelehnt.'",
			END_OK,
		];
		sendMessage.mockReset();
		sendMessage.mockImplementation(async (message: CustomerMessage) => {
			sent.push(message);
			return Message.decode(answers.shift() ?? END_OK);
		});

		const response = await createClient().getTanMedia();

		expect(response.success).toBe(false);
		expect(response.bankAnswers.map((answer) => answer.code)).toContain(9010);
		expect(response.tanMediaList).toBeUndefined();
	});

	it('tells whether the bank supports fetching the TAN media', () => {
		expect(createClient().canGetTanMedia()).toBe(true);

		const withoutHktab = bankingInformation();
		const bpd = withoutHktab.bpd as NonNullable<BankingInformation['bpd']>;
		bpd.allowedTransactions = bpd.allowedTransactions.filter(
			(transaction) => transaction.transId !== 'HKTAB',
		);
		const client = new FinTSClient(
			FinTSConfig.fromBankingInformation('product', '1.0', withoutHktab, 'user', 'pin', 923),
		);
		expect(client.canGetTanMedia()).toBe(false);
	});

	it('refers a regular order dialog initialisation to HKIDN', async () => {
		const client = createClient('iPhone');
		sendMessage.mockReset();
		sendMessage.mockImplementation(async (message: CustomerMessage) => {
			sent.push(message);
			return Message.decode(sent.length === 1 ? INIT_OK : END_OK);
		});

		await client.synchronize();

		expect(hktanOf(sent[0])?.segId).toBe('HKIDN');
	});
});
