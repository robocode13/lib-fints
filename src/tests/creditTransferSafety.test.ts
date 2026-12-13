import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FinTSClient } from '../client.js';
import { FinTSConfig } from '../config.js';
import { Message } from '../message.js';
import { HNHBK, type HNHBKSegment } from '../segments/HNHBK.js';
import {
	ACCOUNT,
	APPROVAL_VOIDED,
	answer,
	bank,
	CHECK_RESULT,
	createBankingInformation,
	DIALOG_ID,
	endOk,
	hirms,
	hitan,
	hivppPending,
	hivppReport,
	hivppSingle,
	initOk,
	NO_HKVPA_NEEDED,
	OK,
	ORDER_MESSAGE_ID,
	pain002,
	REPORT_FORMAT,
	sentOrders,
	TAN_REQUIRED,
	TRANSFER,
	WARNINGS,
} from './creditTransferBank.js';

vi.mock('../httpClient.js', async () => ({
	HttpClient: (await import('./creditTransferBank.js')).MockHttpClient,
}));

/**
 * What a transfer must never do whatever the bank answers: send its payment again while
 * the bank may execute the first one, count an answer to another segment as the payment's,
 * or call a payment not executed that the bank may have executed. Each case asserts what
 * matters for the money: how many orders went out, `success` and `outcomeUncertain`.
 */
describe('FinTSClient SEPA credit transfer safety', () => {
	let config: FinTSConfig;
	let client: FinTSClient;

	const EXECUTED = '0020::Auftrag ausgefuehrt.';
	const RECEIVED = '0010::Auftrag entgegengenommen.';
	const NO_SCA = '3076::Keine starke Kundenauthentifizierung notwendig.';
	const MORE = '3040::Weitere Daten folgen.:TP-1';
	const DECOUPLED = '3955::Bitte bestaetigen Sie den Auftrag in Ihrer App.';
	const UNCERTAIN = {
		success: false,
		requiresTan: false,
		requiresVopConfirmation: false,
		outcomeUncertain: true,
	};
	const payments = () => sentOrders().filter((segments) => segments.includes('HKCCS')).length;
	/** A match that needs only the TAN (3091), with a challenge for the order */
	const matchWithTan = () =>
		answer(OK, hirms(3, NO_HKVPA_NEEDED), hirms(5, TAN_REQUIRED), hivppSingle('RCVC'), hitan());

	beforeEach(() => {
		bank.responses = [];
		bank.sent = [];
		bank.orderMessageId = '';
		config = FinTSConfig.fromBankingInformation(
			'product',
			'1.0',
			createBankingInformation(),
			'user',
			'pin',
			912,
		);
		client = new FinTSClient(config);
		vi.spyOn(
			FinTSClient.prototype as unknown as { sleep: (milliseconds: number) => Promise<void> },
			'sleep',
		).mockResolvedValue();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	describe('the payment goes out once', () => {
		it('ends uncertain when the waiver pair comes with a voided approval', async () => {
			bank.responses.push(
				initOk(),
				answer(
					WARNINGS,
					hirms(3, NO_HKVPA_NEEDED),
					hirms(5, NO_SCA, APPROVAL_VOIDED),
					hivppSingle('RCVC'),
				),
				endOk(),
			);

			const response = await client.transfer(ACCOUNT, TRANSFER);

			expect(response).toMatchObject(UNCERTAIN);
			await expect(client.confirmTransfer(response.transferId)).rejects.toThrow();
			expect(payments()).toBe(1);
		});

		it('offers no confirmation once the waiver pair has arrived over a poll', async () => {
			bank.responses.push(
				initOk(),
				answer(WARNINGS, hirms(3, MORE), hivppPending()),
				answer(WARNINGS, hirms(3, NO_HKVPA_NEEDED), hirms(3, NO_SCA), hivppSingle('RCVC')),
				endOk(),
			);

			expect(await client.transfer(ACCOUNT, TRANSFER)).toMatchObject(UNCERTAIN);
			expect(payments()).toBe(1);
		});

		it('offers no confirmation once the waiver pair is split over a pending check', async () => {
			bank.responses.push(
				initOk(),
				answer(WARNINGS, hirms(3, MORE), hirms(5, NO_SCA), hivppPending()),
				answer(OK, hirms(3, NO_HKVPA_NEEDED), hivppSingle('RCVC')),
				endOk(),
			);

			expect(await client.transfer(ACCOUNT, TRANSFER)).toMatchObject(UNCERTAIN);
			expect(payments()).toBe(1);
		});

		it('offers no confirmation while a decoupled approval of the order is open', async () => {
			client.selectTanMethod(946);
			bank.responses.push(
				initOk(),
				answer(OK, hirms(5, DECOUPLED), hitan(), hivppSingle('RVNM')),
				endOk(),
			);

			expect(await client.transfer(ACCOUNT, TRANSFER)).toMatchObject(UNCERTAIN);
			expect(payments()).toBe(1);
		});

		it('sends no third order after the bank received the confirmed one', async () => {
			bank.responses.push(
				initOk(),
				answer(WARNINGS, hirms(5, APPROVAL_VOIDED), hivppSingle('RVNM')),
				answer(WARNINGS, hirms(4, RECEIVED), hivppSingle('RVNM').replace('VOP-01', 'VOP-02')),
				endOk(),
			);
			const first = await client.transfer(ACCOUNT, TRANSFER);

			const confirmed = await client.confirmTransfer(first.transferId);

			expect(confirmed).toMatchObject(UNCERTAIN);
			await expect(client.confirmTransfer(confirmed.transferId)).rejects.toThrow();
			expect(payments()).toBe(2);
		});

		it('refuses to repeat the order, on any path, such as for a parted answer', async () => {
			// The dialog repeats a message for the rest of a parted answer (3040); the order in
			// it would go out again
			const parted = Message.decode(
				`HNHBK:1:3+000000000000+300+${DIALOG_ID}+2'${WARNINGS}${hirms(3, MORE)}${hivppPending()}`,
				'HIVPP',
			);
			bank.responses.push(initOk(), parted, endOk());

			const response = await client.transfer(ACCOUNT, TRANSFER);

			expect(response).toMatchObject(UNCERTAIN);
			expect(payments()).toBe(1);
			expect(sentOrders().at(-1)).toEqual(['HKEND']);
			// The refused message took no message number: HKEND follows the transfer as message 3
			expect(bank.sent).toHaveLength(3);
			expect(bank.sent.at(-1)?.findSegment<HNHBKSegment>(HNHBK.Id)?.msgNr).toBe(3);
		});

		it('reads a TAN answer against the message it references', async () => {
			// The final answer references the first transfer message, whose HKCCS is segment 4
			const executedOriginal = Message.decode(
				`HNHBK:1:3+000000000000+300+${DIALOG_ID}+3+${DIALOG_ID}:2'${OK}${hirms(4, EXECUTED)}`,
			);
			bank.responses.push(initOk(), matchWithTan(), executedOriginal, endOk());
			await client.transfer(ACCOUNT, TRANSFER);

			const response = await client.transferWithTan('TAN-REF-1', '123456');

			expect(sentOrders()[2]).toEqual(['HKTAN']);
			expect(response).toMatchObject({ success: true, outcomeUncertain: false });
			expect(payments()).toBe(1);
		});
	});

	describe('evidence before branching', () => {
		it.each([
			['an error to the check', [hirms(3, NO_HKVPA_NEEDED, '9210::Abgelehnt.'), hirms(5, NO_SCA)]],
			[
				'a TAN challenge',
				[hirms(3, NO_HKVPA_NEEDED), hirms(5, NO_SCA, TAN_REQUIRED), hivppSingle('RCVC'), hitan()],
			],
			[
				'an unfinished check',
				[
					hirms(3, NO_HKVPA_NEEDED, MORE, '3093::Pruefung laeuft.'),
					hirms(5, NO_SCA),
					hivppPending(),
				],
			],
		])('ends uncertain on the waiver pair with %s', async (_title, segments) => {
			bank.responses.push(initOk(), answer(WARNINGS, ...segments), endOk());

			expect(await client.transfer(ACCOUNT, TRANSFER)).toMatchObject(UNCERTAIN);
			expect(payments()).toBe(1);
		});

		it('takes no acknowledgment of a poll for the payment', async () => {
			const hkvpp = config.bankingInformation.bpd?.allowedTransactions.find(
				(transaction) => transaction.transId === 'HKVPP',
			);
			if (hkvpp) hkvpp.tanRequired = true;
			bank.responses.push(
				initOk(),
				answer(WARNINGS, hirms(3, MORE), hivppPending()),
				// 0020 to the HKTAN of the poll, segment 4
				answer(OK, hirms(4, EXECUTED), hirms(3, CHECK_RESULT), hivppSingle('RVNM')),
			);

			const response = await client.transfer(ACCOUNT, TRANSFER);

			expect(sentOrders()[2]).toEqual(['HKVPP', 'HKTAN']);
			expect(response).toMatchObject({
				success: true,
				requiresVopConfirmation: true,
				vop: { result: 'noMatch' },
			});
		});

		it('ends uncertain on an acknowledged HKVPA whose required approval failed', async () => {
			client.selectTanMethod(946);
			bank.responses.push(
				initOk(),
				answer(OK, hirms(5, TAN_REQUIRED), hivppSingle('RCVC'), hitan()),
				answer(WARNINGS, hirms(3, EXECUTED), hirms(4, '3958::Freigabe nicht unterstuetzt.')),
				endOk(),
			);
			await client.transfer(ACCOUNT, TRANSFER);

			const response = await client.transferWithTan('TAN-REF-1');

			expect(sentOrders()[2]).toEqual(['HKVPA', 'HKTAN']);
			expect(response).toMatchObject(UNCERTAIN);
		});
	});

	describe('a decision binds to its result', () => {
		it('is not undone by a change to the returned result', async () => {
			client.selectTanMethod(946);
			bank.responses.push(
				initOk(),
				matchWithTan(),
				answer(
					OK,
					hirms(3, '3956::Freigabe noch ausstehend.'),
					hivppSingle('RVNM'),
					hitan('TAN-REF-2', 'S'),
				),
				endOk(),
			);
			const first = await client.transfer(ACCOUNT, TRANSFER);
			if (first.vop) first.vop.code = 'RVNM';

			const response = await client.transferWithTan('TAN-REF-1');

			// The approval the bank still waits for may go through all the same
			expect(response).toMatchObject({ ...UNCERTAIN, vop: { code: 'RVNM' } });
			expect(sentOrders().filter((segments) => segments.join() === 'HKTAN')).toHaveLength(1);
		});

		it('ends the transfer on a changed payee name under the same VoP ID and code', async () => {
			bank.responses.push(
				initOk(),
				answer(
					WARNINGS,
					hirms(5, APPROVAL_VOIDED),
					hivppSingle('RVMC', { closeMatchName: 'Company A' }),
				),
				answer(
					OK,
					hirms(5, TAN_REQUIRED),
					hivppSingle('RVMC', { closeMatchName: 'Company B' }),
					hitan(),
				),
				endOk(),
			);
			const first = await client.transfer(ACCOUNT, TRANSFER);

			const later = await client.confirmTransfer(first.transferId);

			expect(later).toMatchObject({
				success: false,
				requiresTan: false,
				requiresVopConfirmation: false,
				vop: { suggestedName: 'Company B' },
			});
			expect(payments()).toBe(2);
		});

		it('ends the transfer on a later result, so a late confirmation authorises nothing', async () => {
			// The reviewer expected a new prompt for the later result; it ends the transfer
			// instead, which leaves no stale confirmation that could authorise it
			bank.responses.push(
				initOk(),
				answer(
					WARNINGS,
					hirms(5, APPROVAL_VOIDED),
					hivppSingle('RVMC', { closeMatchName: 'Company A' }),
				),
				answer(
					WARNINGS,
					hirms(5, APPROVAL_VOIDED),
					hivppSingle('RVNM').replace('VOP-01', 'VOP-02'),
				),
				answer(OK, hirms(4, EXECUTED)),
				endOk(),
			);
			const old = await client.transfer(ACCOUNT, TRANSFER);

			const newer = await client.confirmTransfer(old.transferId);

			// The bank voided the approval of the order it holds (3945): nothing can execute
			expect(newer).toMatchObject({
				success: false,
				requiresVopConfirmation: false,
				outcomeUncertain: false,
				vop: { result: 'noMatch' },
			});
			await expect(client.confirmTransfer(old.transferId)).rejects.toThrow();
			expect(payments()).toBe(2);
		});
	});

	describe('a report counts only for the order', () => {
		const counted = (count: number, status = 'RCVC') =>
			`<NbOfTxsPerSts><DtldNbOfTxs>${count}</DtldNbOfTxs><DtldSts>${status}</DtldSts></NbOfTxsPerSts>`;
		const inGroup = (xml: string, element: string) =>
			xml.replace('</OrgnlGrpInfAndSts>', `${element}</OrgnlGrpInfAndSts>`);
		const countsOnly = (xml: string, status = 'RCVC') =>
			xml.replace(/<TxInfAndSts>.*?<\/TxInfAndSts>/, counted(1, status));
		/** A HIVPP with a part of a report and no VoP ID yet */
		const part = (xml: string) => `HIVPP:5:1:3+++@1@P+${REPORT_FORMAT}+@${xml.length}@${xml}'`;
		const MORE = '3040::Weitere Daten folgen.:TP-1';

		it.each([
			['counts no match', inGroup(pain002('RCVC'), counted(0))],
			['is pending as a whole', inGroup(pain002('RCVC'), '<GrpSts>PDNG</GrpSts>')],
			['names another payment block', pain002('RCVC').replace('PMT-1', 'OTHER-BLOCK')],
			['names two transactions', inGroup(pain002('RCVC'), '<OrgnlNbOfTxs>2</OrgnlNbOfTxs>')],
			['gives another total', inGroup(pain002('RCVC'), '<OrgnlCtrlSum>4250</OrgnlCtrlSum>')],
		])('opens no TAN with a match whose report %s', async (_title, xml) => {
			bank.responses.push(
				initOk(),
				answer(WARNINGS, hirms(5, TAN_REQUIRED), hivppReport(xml), hitan()),
				endOk(),
			);

			expect(await client.transfer(ACCOUNT, TRANSFER)).toMatchObject({
				success: false,
				requiresTan: false,
				requiresVopConfirmation: false,
			});
			expect(payments()).toBe(1);
		});

		it('takes the total of the transfer', async () => {
			const xml = inGroup(
				pain002('RCVC'),
				'<OrgnlNbOfTxs>1</OrgnlNbOfTxs><OrgnlCtrlSum>42.5</OrgnlCtrlSum>',
			);
			bank.responses.push(
				initOk(),
				answer(WARNINGS, hirms(5, TAN_REQUIRED), hivppReport(xml), hitan()),
			);

			expect(await client.transfer(ACCOUNT, TRANSFER)).toMatchObject({
				success: true,
				requiresTan: true,
			});
		});

		it('takes no details from a report about another order', async () => {
			const before = pain002('RCVC').replace(ORDER_MESSAGE_ID, 'UNRELATED-ORDER');
			bank.responses.push(
				initOk(),
				answer(WARNINGS, hirms(3, MORE), part(before)),
				answer(OK, hivppReport(countsOnly(pain002('RCVC')))),
				endOk(),
			);

			expect(await client.transfer(ACCOUNT, TRANSFER)).toMatchObject({
				success: false,
				requiresVopConfirmation: false,
			});
		});

		it('keeps the reasons of every delivery of the check', async () => {
			const summary = countsOnly(pain002('RVMC'), 'RVMC');
			const warning = inGroup(summary, '<StsRsnInf><AddtlInf>RVMC Warnung.</AddtlInf></StsRsnInf>');
			bank.responses.push(
				initOk(),
				answer(WARNINGS, hirms(3, MORE), part(pain002('RVMC', 'Company A'))),
				answer(WARNINGS, hirms(3, MORE), part(warning)),
				answer(OK, hivppReport(summary)),
			);

			const response = await client.transfer(ACCOUNT, TRANSFER);

			expect(response.vop).toMatchObject({ result: 'closeMatch', suggestedName: 'Company A' });
			expect(response.vop?.paymentStatusReport?.groupReasons).toContain('RVMC Warnung.');
		});
	});

	describe('nothing goes out that the bank cannot take', () => {
		it('sends no part of the answer to a challenge whose TAN method is gone', async () => {
			// A match without 3091: HKVPA goes with the TAN
			bank.responses.push(
				initOk(),
				answer(OK, hirms(5, TAN_REQUIRED), hivppSingle('RCVC'), hitan()),
				answer(OK, hirms(4, EXECUTED)),
				endOk(),
			);
			await client.transfer(ACCOUNT, TRANSFER);
			config.tanMethodId = undefined;

			await expect(client.transferWithTan('TAN-REF-1', '123456')).rejects.toThrow(/TAN method/);
			expect(bank.sent).toHaveLength(2);

			// The challenge still waits: with its method selected again, the answer goes out whole
			client.selectTanMethod(912);
			const response = await client.transferWithTan('TAN-REF-1', '123456');

			expect(sentOrders()[2]).toEqual(['HKVPA', 'HKTAN']);
			expect(response).toMatchObject({ success: true, outcomeUncertain: false });
		});

		it('answers a challenge only with the TAN method it was issued for', async () => {
			bank.responses.push(initOk(), matchWithTan(), endOk());
			await client.transfer(ACCOUNT, TRANSFER);
			client.selectTanMethod(946);

			await expect(client.transferWithTan('TAN-REF-1')).rejects.toThrow(/TAN method/);
			expect(bank.sent).toHaveLength(2);
		});

		it('keeps the transfer for a confirmation refused for want of a TAN method', async () => {
			bank.responses.push(initOk(), answer(WARNINGS, hirms(3, CHECK_RESULT), hivppSingle('RVNM')));
			const first = await client.transfer(ACCOUNT, TRANSFER);
			config.tanMethodId = undefined;

			await expect(client.confirmTransfer(first.transferId)).rejects.toThrow(/TAN method/);
			client.selectTanMethod(912);
			bank.responses.push(answer(OK, hirms(5, TAN_REQUIRED), hitan('TAN-REF-2')));

			expect(await client.confirmTransfer(first.transferId)).toMatchObject({ requiresTan: true });
			expect(payments()).toBe(2);
		});

		it('offers no TAN step for a challenge without its reference', async () => {
			bank.responses.push(
				initOk(),
				answer(WARNINGS, hirms(5, TAN_REQUIRED), hivppSingle('RCVC'), hitan('')),
				endOk(),
			);

			const response = await client.transfer(ACCOUNT, TRANSFER);

			expect(response).toMatchObject({ success: false, requiresTan: false });
			expect(sentOrders().at(-1)).toEqual(['HKEND']);
		});

		it('polls only with a touchdown point the bank gives the payee check', async () => {
			// 3040 to HKCCS, segment 4, is no continuation of the check
			bank.responses.push(
				initOk(),
				answer(WARNINGS, hirms(4, '3040::Weitere Daten folgen.:TP-1'), hivppPending()),
				answer(OK, hirms(3, CHECK_RESULT), hivppSingle('RVNM')),
				endOk(),
			);

			expect(await client.transfer(ACCOUNT, TRANSFER)).toMatchObject({ success: false });
			expect(sentOrders()).not.toContainEqual(['HKVPP']);
		});

		it('sends the payment fields a getter provides', async () => {
			class PaymentForm {
				name = TRANSFER.name;
				iban = TRANSFER.iban;
				amount = TRANSFER.amount;
				get endToEndId() {
					return 'INVOICE-42';
				}
			}
			const bpd = config.bankingInformation.bpd;
			if (bpd)
				bpd.allowedTransactions = bpd.allowedTransactions.filter((t) => t.transId !== 'HKVPP');
			bank.responses.push(initOk(), answer(OK, hirms(3, EXECUTED)), endOk());

			const response = await client.transfer(ACCOUNT, new PaymentForm());

			expect(response).toMatchObject({ success: true, endToEndId: 'INVOICE-42' });
		});
	});

	describe('errors that allow an earlier execution', () => {
		it('reports an order that got no answer as uncertain, because the bank may have it', async () => {
			bank.responses.push(initOk(), new Error('connection lost'));

			const response = await client.transfer(ACCOUNT, TRANSFER);

			expect(response).toMatchObject({
				...UNCERTAIN,
				retrySafe: false,
				endToEndId: TRANSFER.endToEndId,
				error: { message: 'connection lost' },
			});
			expect(response.error?.cause).toBeInstanceOf(Error);
			expect(response.failureReason).toMatch(/did not arrive.*connection lost/);
			expect(payments()).toBe(1);
			// No HKEND over a connection that just failed
			expect(sentOrders().at(-1)).toContain('HKCCS');
			// The transfer is over: nothing continues it
			await expect(client.transferWithTan('TAN-REF-1', '123456')).rejects.toThrow(
				/no transfer is waiting/,
			);
		});

		it('reports a poll that got no answer as uncertain', async () => {
			bank.responses.push(
				initOk(),
				answer(WARNINGS, hirms(3, MORE), hivppPending()),
				new Error('connection lost'),
			);

			const response = await client.transfer(ACCOUNT, TRANSFER);

			expect(response).toMatchObject({ ...UNCERTAIN, retrySafe: false });
			expect(sentOrders().at(-1)).toEqual(['HKVPP']);
			expect(payments()).toBe(1);
		});

		it('ends a dialog whose login challenge cannot be read with the bank dialog ID', async () => {
			bank.responses.push(answer(OK, hirms(5, TAN_REQUIRED)), endOk());

			await expect(client.transfer(ACCOUNT, TRANSFER)).rejects.toThrow(/HITAN/);
			expect(sentOrders().at(-1)).toEqual(['HKEND']);
			expect(bank.sent.at(-1)?.findSegment<HNHBKSegment>(HNHBK.Id)?.dialogId).toBe(DIALOG_ID);
		});

		it('reports a cancellation whose end of the dialog got no answer', async () => {
			client.selectTanMethod(946);
			bank.responses.push(
				initOk(),
				answer(
					OK,
					hirms(4, TAN_REQUIRED),
					hirms(5, DECOUPLED),
					hirms(3, NO_HKVPA_NEEDED),
					hitan(),
					hivppSingle('RCVC'),
				),
				new Error('connection lost'),
			);
			const pending = await client.transfer(ACCOUNT, TRANSFER);

			expect(pending.requiresTan).toBe(true);
			expect(await client.cancelTransfer(pending.transferId)).toMatchObject({
				...UNCERTAIN,
				retrySafe: false,
				transferId: pending.transferId,
				error: { message: 'connection lost' },
			});
			expect(sentOrders().at(-1)).toEqual(['HKEND']);
			expect(payments()).toBe(1);
		});

		it('reports a cancellation the bank answered as safe to send again', async () => {
			bank.responses.push(initOk(), matchWithTan(), endOk());
			const pending = await client.transfer(ACCOUNT, TRANSFER);

			expect(await client.cancelTransfer(pending.transferId)).toMatchObject({
				success: false,
				outcomeUncertain: false,
				retrySafe: true,
				failureReason: expect.stringMatching(/cancelled/),
				endToEndId: TRANSFER.endToEndId,
			});
			expect(await client.cancelTransfer(pending.transferId)).toBeUndefined();
			expect(sentOrders().at(-1)).toEqual(['HKEND']);
		});

		it('reports a cancellation while an approval in the app is open as uncertain', async () => {
			// The user may approve in the app before the end of the dialog reaches the bank
			client.selectTanMethod(946);
			bank.responses.push(initOk(), matchWithTan(), endOk());
			const pending = await client.transfer(ACCOUNT, TRANSFER);

			expect(await client.cancelTransfer(pending.transferId)).toMatchObject({
				...UNCERTAIN,
				retrySafe: false,
			});
		});

		it('reports a cancellation whose end of the dialog the bank refused as uncertain', async () => {
			bank.responses.push(initOk(), matchWithTan(), answer("HIRMG:2:2+9800::Dialog abgebrochen.'"));
			const pending = await client.transfer(ACCOUNT, TRANSFER);

			expect(await client.cancelTransfer(pending.transferId)).toMatchObject({
				...UNCERTAIN,
				retrySafe: false,
			});
		});

		it('reports a cancellation whose end of the dialog the bank answered with an error and a challenge as uncertain', async () => {
			bank.responses.push(
				initOk(),
				matchWithTan(),
				answer("HIRMG:2:2+9050::Teilweise fehlerhaft.'", hirms(3, TAN_REQUIRED), hitan('END-REF')),
			);
			const pending = await client.transfer(ACCOUNT, TRANSFER);

			expect(await client.cancelTransfer(pending.transferId)).toMatchObject({
				...UNCERTAIN,
				retrySafe: false,
			});
		});

		it('reports a poll answered without a result or a refusal as uncertain', async () => {
			bank.responses.push(
				initOk(),
				answer(WARNINGS, hirms(3, MORE), hivppPending()),
				answer(OK),
				endOk(),
			);

			expect(await client.transfer(ACCOUNT, TRANSFER)).toMatchObject({
				...UNCERTAIN,
				retrySafe: false,
			});
			expect(payments()).toBe(1);
		});

		it('reports a cancellation whose end of the dialog cannot be read, with its reference', async () => {
			bank.responses.push(initOk(), matchWithTan(), answer(OK, hirms(3, TAN_REQUIRED)));
			const pending = await client.transfer(ACCOUNT, TRANSFER);

			expect(await client.cancelTransfer(pending.transferId)).toMatchObject({
				...UNCERTAIN,
				retrySafe: false,
				transferId: pending.transferId,
				endToEndId: TRANSFER.endToEndId,
				error: { message: expect.stringMatching(/HITAN/) },
			});
			expect(await client.cancelTransfer(pending.transferId)).toBeUndefined();
		});

		it('reports a cancellation before the order was sent as safe, even without an answer', async () => {
			bank.responses.push(
				answer(OK, "HIRMS:3:2:5+0030::Sicherheitsfreigabe erforderlich.'", hitan('INIT-REF')),
				new Error('connection lost'),
			);
			const pending = await client.transfer(ACCOUNT, TRANSFER);

			expect(pending.requiresTan).toBe(true);
			expect(await client.cancelTransfer(pending.transferId)).toMatchObject({
				success: false,
				outcomeUncertain: false,
				retrySafe: true,
				error: { message: 'connection lost' },
			});
			expect(payments()).toBe(0);
		});

		it('reports an order answered without a result or a refusal as uncertain', async () => {
			bank.responses.push(initOk(), answer(OK), endOk());

			expect(await client.transfer(ACCOUNT, TRANSFER)).toMatchObject({
				...UNCERTAIN,
				retrySafe: false,
			});
		});

		it('reports a duplicate in answer to the first order as uncertain', async () => {
			// The bank may have the same order from an earlier dialog, and executed it
			bank.responses.push(
				initOk(),
				answer("HIRMG:2:2+9050::Teilweise fehlerhaft.'", hirms(4, '9390::Doppeleinreichung.')),
				endOk(),
			);

			expect(await client.transfer(ACCOUNT, TRANSFER)).toMatchObject({
				...UNCERTAIN,
				retrySafe: false,
			});
			expect(payments()).toBe(1);
		});

		it('reports a transfer as not sent when the dialog initialisation got no answer', async () => {
			bank.responses.push(new Error('connection lost'));

			const response = await client.transfer(ACCOUNT, TRANSFER);

			expect(response).toMatchObject({
				success: false,
				outcomeUncertain: false,
				retrySafe: true,
				error: { message: 'connection lost' },
			});
			expect(payments()).toBe(0);
		});

		it('ends uncertain on a duplicate after the bank received the order', async () => {
			bank.responses.push(
				initOk(),
				answer(WARNINGS, hirms(3, CHECK_RESULT), hirms(4, RECEIVED), hivppSingle('RVNM')),
				answer(WARNINGS, hirms(4, '9390::Doppeleinreichung.')),
				endOk(),
			);
			const first = await client.transfer(ACCOUNT, TRANSFER);

			expect(await client.confirmTransfer(first.transferId)).toMatchObject(UNCERTAIN);
			expect(payments()).toBe(2);
		});

		it('ends uncertain when the bank says the order may have been executed already', async () => {
			bank.responses.push(
				initOk(),
				answer(WARNINGS, hirms(3, CHECK_RESULT), hivppSingle('RVNM')),
				answer(WARNINGS, hirms(3, '9210::Auftrag existiert nicht bzw. wurde bereits ausgefuehrt.')),
				endOk(),
			);
			const first = await client.transfer(ACCOUNT, TRANSFER);

			expect(await client.confirmTransfer(first.transferId)).toMatchObject(UNCERTAIN);
		});

		it('ends uncertain when a status query fails while the approval is open', async () => {
			client.selectTanMethod(946);
			bank.responses.push(
				initOk(),
				answer(
					OK,
					hirms(4, TAN_REQUIRED),
					hirms(5, DECOUPLED),
					hirms(3, NO_HKVPA_NEEDED),
					hitan(),
					hivppSingle('RCVC'),
				),
				answer(WARNINGS, hirms(3, '9210::Referenz der Statusabfrage unbekannt.')),
				endOk(),
			);
			await client.transfer(ACCOUNT, TRANSFER);

			expect(await client.transferWithTan('TAN-REF-1')).toMatchObject(UNCERTAIN);
		});

		it('answers with the uncertainty when a poll after the receipt gets no answer', async () => {
			bank.responses.push(
				initOk(),
				answer(WARNINGS, hirms(4, RECEIVED), hirms(3, MORE), hivppPending()),
				new Error('connection lost'),
			);

			const response = await client.transfer(ACCOUNT, TRANSFER);

			expect(response).toMatchObject(UNCERTAIN);
			expect(response.bankAnswers.map((bankAnswer) => bankAnswer.code)).toContain(10);
			// No HKEND over a connection that just failed
			expect(sentOrders().at(-1)).toEqual(['HKVPP']);
		});
	});
});
