import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BankCommunicationError } from '../bankCommunicationError.js';
import type { BankingInformation } from '../bankingInformation.js';
import type { BankTransaction } from '../bankTransaction.js';
import { FinTSConfig } from '../config.js';
import { Dialog } from '../dialog.js';
import {
	CustomerOrderInteraction,
	type StatementResponse,
} from '../interactions/customerInteraction.js';
import { EndDialogInteraction } from '../interactions/endDialogInteraction.js';
import { StatementInteractionCAMT } from '../interactions/statementInteractionCAMT.js';
import { type CustomerMessage, Message } from '../message.js';
import type { Segment } from '../segment.js';
import { HICAZ, type HICAZSegment } from '../segments/HICAZ.js';
import { HKCAZ, type HKCAZSegment } from '../segments/HKCAZ.js';
import { HNHBK, type HNHBKSegment } from '../segments/HNHBK.js';
import { HNHBS, type HNHBSSegment } from '../segments/HNHBS.js';
import { registerSegments } from '../segments/registry.js';

vi.mock('../httpClient.js', () => ({
	HttpClient: class MockHttpClient {
		constructor(
			public url: string,
			public debug = false,
			public debugRaw = false,
		) {}
		sendMessage = vi.fn();
	},
}));

registerSegments();

const CAMT_DESCRIPTOR = 'urn?:iso?:std?:iso?:20022?:tech?:xsd?:camt.052.001.08';

function hicaz(document: string): string {
	return `HICAZ:5:1+DE991234567123456:BANK12+${CAMT_DESCRIPTOR}+@${document.length}@${document}'`;
}

function bankMessage(answers: string, data = ''): Message {
	return Message.decode(`${answers}${data}`, HICAZ.Id);
}

/** The response to a TAN message: the client does not expect parted segments there. */
function bankTanMessage(answers: string, data = ''): Message {
	return Message.decode(`${answers}${data}`);
}

const APPROVAL =
	"HIRMG:3:2+0010::Entgegengenommen.'HIRMS:4:2:5+3955::Sicherheitsfreigabe erforderlich.'HITAN:5:7:5+4++ORDERREF1+Bitte in der App freigeben'";

const MORE_DATA = "HIRMG:3:2+0010::Entgegengenommen.+3040::Es liegen weitere Umsaetze vor.:A1'";
/** The next portion's continuation mark differs from the one before. */
const EVEN_MORE_DATA = MORE_DATA.replace(':A1', ':A2');
const DONE = "HIRMG:3:2+0010::Entgegengenommen.+0020::Abfrage erfolgreich.'";

/** A customer order that collects the CAMT documents of every HICAZ segment. */
class CollectingOrder extends CustomerOrderInteraction {
	documents: string[] = [];
	failWith?: Error;

	constructor() {
		super(HKCAZ.Id, HICAZ.Id);
	}

	protected createSegments(): Segment[] {
		return [
			{
				header: { segId: HKCAZ.Id, segNr: 0, version: 1 },
				account: { iban: 'DE991234567123456', bic: 'BANK12' },
				acceptedCamtFormats: ['urn:iso:std:iso:20022:tech:xsd:camt.052.001.08'],
				allAccounts: false,
			} as HKCAZSegment,
		];
	}

	protected handleResponse(response: Message): void {
		if (this.failWith) {
			throw this.failWith;
		}
		this.documents = response
			.findAllSegments<HICAZSegment>(HICAZ.Id)
			.flatMap((segment) => segment.bookedTransactions ?? []);
	}
}

describe('dialog with a response spread over several messages (3040)', () => {
	let dialog: Dialog;
	let order: CollectingOrder;
	let sent: {
		headerMsgNr: number;
		trailerMsgNr: number;
		hasContinuation: boolean;
		segIds: string[];
		dialogId: string;
	}[];

	beforeEach(() => {
		const bankingInformation = {
			systemId: 'MOCK_SYSTEM_ID',
			bankMessages: [],
			bpd: {
				version: 1,
				bankId: '12030000',
				bankName: 'Mock Bank',
				countryCode: 280,
				url: 'http://mock.bank.url',
				allowedTransactions: [
					{ transId: 'HKCAZ', tanRequired: false, versions: [1] } as BankTransaction,
				],
				supportedTanMethods: [],
				availableTanMethodIds: [],
				maxTransactionsPerMessage: 1,
				supportedLanguages: [],
				supportedHbciVersions: [300],
			},
		} as unknown as BankingInformation;

		const config = FinTSConfig.fromBankingInformation(
			'PRODUCT',
			'1.0',
			bankingInformation,
			'user',
			'pin',
		);
		dialog = new Dialog(config);
		order = new CollectingOrder();
		dialog.interactions = [order, new EndDialogInteraction()];
		order.dialog = dialog;
		sent = [];
	});

	/** Answers each request with the next scripted response and records what was sent. */
	function bankAnswers(...responses: Message[]) {
		const queue = [...responses];
		vi.mocked(dialog.httpClient.sendMessage).mockImplementation(async (message) => {
			const customerMessage = message as CustomerMessage;
			sent.push({
				headerMsgNr: customerMessage.findSegment<HNHBKSegment>(HNHBK.Id)?.msgNr ?? -1,
				trailerMsgNr: customerMessage.findSegment<HNHBSSegment>(HNHBS.Id)?.msgNr ?? -1,
				segIds: customerMessage.segments.map((s) => s.header.segId),
				dialogId: customerMessage.findSegment<HNHBKSegment>(HNHBK.Id)?.dialogId ?? '',
				hasContinuation: customerMessage.segments.some(
					(s) => (s as { continuationMark?: string }).continuationMark !== undefined,
				),
			});
			const next = queue.shift();
			if (!next) {
				throw new Error('unexpected request to the bank');
			}
			return next;
		});
	}

	it('numbers the message end segment like the message header on every follow-up (#54)', async () => {
		bankAnswers(
			bankMessage(MORE_DATA, hicaz('<Doc>one</Doc>')),
			bankMessage(EVEN_MORE_DATA, hicaz('<Doc>two</Doc>')),
			bankMessage(DONE, hicaz('<Doc>three</Doc>')),
			bankMessage(DONE),
		);

		await dialog.start();

		const orderMessages = sent.slice(0, 3);
		expect(orderMessages.map((m) => m.headerMsgNr)).toEqual([1, 2, 3]);
		expect(orderMessages.map((m) => m.trailerMsgNr)).toEqual([1, 2, 3]);
		expect(order.documents).toEqual(['<Doc>one</Doc>', '<Doc>two</Doc>', '<Doc>three</Doc>']);
	});

	it('fails when the bank repeats a continuation mark instead of sending the next portion', async () => {
		bankAnswers(
			bankMessage(MORE_DATA, hicaz('<Doc>one</Doc>')),
			bankMessage(MORE_DATA, hicaz('<Doc>one</Doc>')),
		);

		const response = (await dialog.start()).get(HKCAZ.Id);

		expect(response?.success).toBe(false);
		expect(response?.error?.message).toBe(
			'Bank sent the same continuation mark again instead of the next portion',
		);
		expect(response?.error?.cause).toBeInstanceOf(BankCommunicationError);
		expect(dialog.hasEnded).toBe(true);
		// the bank broke the protocol, so no HKEND is attempted, as after a communication failure
		expect(sent).toHaveLength(2);
	});

	it('fails the order when a follow-up part is answered with an error (#53)', async () => {
		bankAnswers(
			bankMessage(MORE_DATA, hicaz('<Doc>one</Doc>')),
			bankMessage(
				"HIRMG:3:2+9050::Die Nachricht enthielt Fehler.'HIRMS:4:2:5+9010::Verarbeitung nicht moeglich.'",
			),
		);

		const responses = await dialog.start();
		const response = responses.get(HKCAZ.Id);

		expect(response?.success).toBe(false);
		expect(response?.bankAnswers.map((a) => a.code)).toContain(9010);
		expect(order.documents).toEqual([]);
	});

	it('ends the dialog without HKEND when a follow-up part aborts it (#53)', async () => {
		bankAnswers(
			bankMessage(MORE_DATA, hicaz('<Doc>one</Doc>')),
			bankMessage("HIRMG:3:2+9800::Dialog abgebrochen.'"),
		);

		const responses = await dialog.start();

		expect(responses.get(HKCAZ.Id)?.success).toBe(false);
		expect(responses.get(HKCAZ.Id)?.bankAnswers.map((a) => a.code)).toContain(9800);
		expect(dialog.hasEnded).toBe(true);
		expect(sent).toHaveLength(2);
	});

	it('surfaces an approval request on a follow-up part as requiresTan (#53)', async () => {
		bankAnswers(
			bankMessage(MORE_DATA, hicaz('<Doc>one</Doc>')),
			bankMessage(
				"HIRMG:3:2+0010::Entgegengenommen.'HIRMS:4:2:5+3955::Sicherheitsfreigabe erforderlich.'HITAN:5:7:5+4++ORDERREF1+Bitte in der App freigeben'",
			),
		);

		const responses = await dialog.start();
		const response = responses.get(HKCAZ.Id);

		expect(response?.requiresTan).toBe(true);
		expect(response?.tanReference).toBe('ORDERREF1');
		expect(sent).toHaveLength(2);
	});

	it('collects the remaining parts when the approved order is answered in parts (#52)', async () => {
		bankAnswers(
			bankMessage(APPROVAL),
			bankTanMessage(MORE_DATA, hicaz('<Doc>one</Doc>')),
			bankMessage(DONE, hicaz('<Doc>two</Doc>')),
			bankMessage(DONE),
		);

		const first = (await dialog.start()).get(HKCAZ.Id);
		expect(first?.requiresTan).toBe(true);

		const responses = await dialog.continue('ORDERREF1', '123456');

		expect(responses.get(HKCAZ.Id)?.success).toBe(true);
		expect(order.documents).toEqual(['<Doc>one</Doc>', '<Doc>two</Doc>']);
		expect(sent.map((m) => m.headerMsgNr)).toEqual([1, 2, 3, 4]);
		expect(sent.map((m) => m.trailerMsgNr)).toEqual([1, 2, 3, 4]);
		expect(sent.map((m) => m.hasContinuation)).toEqual([false, false, true, false]);
	});

	it('keeps the parts received before a follow-up needed approval (#53)', async () => {
		bankAnswers(
			bankMessage(MORE_DATA, hicaz('<Doc>one</Doc>')),
			bankMessage(APPROVAL),
			bankTanMessage(DONE, hicaz('<Doc>two</Doc>')),
			bankMessage(DONE),
		);

		const first = (await dialog.start()).get(HKCAZ.Id);
		expect(first?.requiresTan).toBe(true);

		const responses = await dialog.continue('ORDERREF1', '123456');

		expect(responses.get(HKCAZ.Id)?.success).toBe(true);
		expect(order.documents).toEqual(['<Doc>one</Doc>', '<Doc>two</Doc>']);
	});

	it('does not carry parts over into a later failure (#53)', async () => {
		bankAnswers(
			bankMessage(MORE_DATA, hicaz('<Doc>one</Doc>')),
			bankMessage(APPROVAL),
			bankTanMessage("HIRMG:3:2+9800::Dialog abgebrochen.'"),
		);

		await dialog.start();
		const responses = await dialog.continue('ORDERREF1', '123456');

		expect(responses.get(HKCAZ.Id)?.success).toBe(false);
		expect(order.documents).toEqual([]);
	});

	it('gives up on a bank that keeps answering with 3040, as a failed response', async () => {
		// a new mark every time, so that only the limit on continuations stops it
		let mark = 0;
		vi.mocked(dialog.httpClient.sendMessage).mockImplementation(async () =>
			bankMessage(MORE_DATA.replace(':A1', `:A${++mark}`), hicaz('<Doc>again</Doc>')),
		);

		const response = (await dialog.start()).get(HKCAZ.Id);

		expect(response?.success).toBe(false);
		expect(response?.error?.message).toMatch(/after 100 continuation messages/);
		expect(response?.error?.cause).toBeInstanceOf(BankCommunicationError);
		expect(vi.mocked(dialog.httpClient.sendMessage).mock.calls.length).toBeLessThan(200);
	});

	it('reports a 3040 without a continuation mark as a failed response', async () => {
		bankAnswers(
			bankMessage(
				"HIRMG:3:2+0010::Entgegengenommen.+3040::Es liegen weitere Umsaetze vor.'",
				hicaz('<Doc>one</Doc>'),
			),
		);

		const response = (await dialog.start()).get(HKCAZ.Id);

		expect(response?.success).toBe(false);
		expect(response?.error?.message).toMatch(/continuation mark/i);
	});

	it('reports a communication failure as a failed response and ends the dialog', async () => {
		const original = new TypeError('fetch failed');
		vi.mocked(dialog.httpClient.sendMessage).mockRejectedValue(
			new BankCommunicationError('fetch failed', { cause: original }),
		);

		const responses = await dialog.start();
		const response = responses.get(HKCAZ.Id);

		expect(response?.success).toBe(false);
		expect(response?.error?.message).toBe('fetch failed');
		expect(response?.error?.cause).toBe(original);
		expect(response?.bankAnswers).toEqual([]);
		expect(dialog.hasEnded).toBe(true);
		// the connection is not trusted any more, so no HKEND is attempted
		expect(vi.mocked(dialog.httpClient.sendMessage)).toHaveBeenCalledTimes(1);
	});

	it('reports a communication failure after the TAN message as a failed response', async () => {
		bankAnswers(bankMessage(APPROVAL));
		await dialog.start();
		vi.mocked(dialog.httpClient.sendMessage).mockRejectedValue(
			new BankCommunicationError('timed out'),
		);

		const responses = await dialog.continue('ORDERREF1', '123456');

		expect(responses.get(HKCAZ.Id)?.success).toBe(false);
		expect(responses.get(HKCAZ.Id)?.error?.message).toBe('timed out');
	});

	it('still throws errors that are not communication failures', async () => {
		vi.mocked(dialog.httpClient.sendMessage).mockRejectedValue(
			new Error('a Text value must not exceed its maximum length'),
		);

		await expect(dialog.start()).rejects.toThrow('a Text value must not exceed');
	});

	it('gives a statement interaction an empty result when the exchange fails', async () => {
		class TestCamt extends StatementInteractionCAMT {
			createSegments(): Segment[] {
				return [
					{
						header: { segId: HKCAZ.Id, segNr: 0, version: 1 },
						account: { iban: 'DE991234567123456', bic: 'BANK12' },
						acceptedCamtFormats: ['urn:iso:std:iso:20022:tech:xsd:camt.052.001.08'],
						allAccounts: false,
					} as HKCAZSegment,
				];
			}
		}
		dialog.interactions = [new TestCamt('123'), new EndDialogInteraction()];
		dialog.interactions[0].dialog = dialog;
		vi.mocked(dialog.httpClient.sendMessage).mockRejectedValue(
			new BankCommunicationError('timed out'),
		);

		const response = (await dialog.start()).get(HKCAZ.Id) as StatementResponse;

		expect(response.success).toBe(false);
		expect(response.statements).toEqual([]);
		expect(response.rawDocuments).toEqual([]);
	});

	it('reports a portion of a parted response that cannot be decoded as a failed response', async () => {
		bankAnswers(
			bankMessage(MORE_DATA, hicaz('<Doc>one</Doc>')),
			// the bank's second portion is cut off: mandatory elements are missing
			bankMessage(DONE, "HICAZ:5:1+DE991234567123456:BANK12'"),
		);

		const response = (await dialog.start()).get(HKCAZ.Id);

		expect(response?.success).toBe(false);
		expect(response?.error?.cause).toBeInstanceOf(Error);
		expect(order.documents).toEqual([]);
	});
});
