import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BankingInformation } from '../bankingInformation.js';
import type { BankTransaction } from '../bankTransaction.js';
import { FinTSConfig } from '../config.js';
import { Dialog } from '../dialog.js';
import { CustomerOrderInteraction } from '../interactions/customerInteraction.js';
import { EndDialogInteraction } from '../interactions/endDialogInteraction.js';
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

		await expect(dialog.start()).rejects.toThrow('Bank sent the same continuation mark again');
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

	it('gives up on a bank that keeps answering with 3040', async () => {
		vi.mocked(dialog.httpClient.sendMessage).mockImplementation(async () =>
			bankMessage(MORE_DATA, hicaz('<Doc>again</Doc>')),
		);

		await expect(dialog.start()).rejects.toThrow(/continuation/i);
		expect(vi.mocked(dialog.httpClient.sendMessage).mock.calls.length).toBeLessThan(200);
	});

	it('ends the dialog at the bank when handling a response fails', async () => {
		order.failWith = new Error('cannot parse statement');
		bankAnswers(
			Message.decode(
				"HNHBK:1:3+000000000100+300+DIALOG42+1'HIRMG:3:2+0020::Abfrage erfolgreich.'" +
					hicaz('<Doc/>'),
				HICAZ.Id,
			),
			bankMessage(DONE),
		);

		await expect(dialog.start()).rejects.toThrow('cannot parse statement');

		expect(sent).toHaveLength(2);
		expect(sent[1].segIds).toContain('HKEND');
		expect(sent[1].dialogId).toBe('DIALOG42');
		expect(dialog.hasEnded).toBe(true);
	});

	it('still reports the original error when ending the dialog fails too', async () => {
		order.failWith = new Error('cannot parse statement');
		bankAnswers(bankMessage(DONE, hicaz('<Doc/>')));

		await expect(dialog.start()).rejects.toThrow('cannot parse statement');
		expect(dialog.hasEnded).toBe(true);
	});
});
