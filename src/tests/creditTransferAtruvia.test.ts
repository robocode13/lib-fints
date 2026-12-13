import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FinTSClient } from '../client.js';
import { FinTSConfig } from '../config.js';
import type { HKIPZSegment } from '../segments/HKIPZ.js';
import type { HKTANSegment } from '../segments/HKTAN.js';
import type { HKVPASegment } from '../segments/HKVPA.js';
import type { HKVPPSegment } from '../segments/HKVPP.js';
import {
	ACCOUNT,
	answer,
	bank,
	createBankingInformation,
	endOk,
	hivppReport,
	initOk,
	pain002,
	REPORT_FORMAT,
	sentOrders,
	TRANSFER,
} from './creditTransferBank.js';

vi.mock('../httpClient.js', async () => ({
	HttpClient: (await import('./creditTransferBank.js')).MockHttpClient,
}));

/**
 * How the answers of an Atruvia bank (Volksbanken, SecureGo plus) are handled, as recorded in
 * phpFinTS' tests (Tests/Unit/Integration/Atruvia/SendTransferVoPTest.php), which
 * robocode13/lib-fints#51 replays as well. Codes, texts and segments are as recorded; only
 * the segment numbers the answers refer to are those of this library's messages (HKVPP 3,
 * HKCCS 4, HKTAN 5 in the order, HKVPA 3, HKCCS 4, HKTAN 5 in the confirmation, as the DK
 * VoP specification draws them; phpFinTS sends HKCCS, HKTAN, HKVPP and HKCCS, HKVPA, HKTAN),
 * and the payment status report is about the order sent here instead of phpFinTS' one.
 * Whether Atruvia accepts this order of segments only a live bank can tell.
 */
describe('FinTSClient SEPA credit transfer against recorded Atruvia answers', () => {
	let client: FinTSClient;

	const POLLING_ID = 'c0f5c2a4-ebb7-4e72-be44-c68742177a2b';
	const VOP_ID = '5e3b5c99-df27-4d42-835b-18b35d0c66ff';
	const TAN_REFERENCE = '1234567890123456789012345678';

	/** The answer to the order: no result yet, poll again in 2 seconds */
	const pollingNeeded = () =>
		answer(
			"HIRMG:2:2+3060::Bitte beachten Sie die enthaltenen Warnungen/Hinweise.+3905::Es wurde keine Challenge erzeugt.'",
			"HIRMS:3:2:3+3040::Es liegen weitere Informationen vor.:staticscrollref'",
			"HIRMS:4:2:5+3945::Freigabe ohne VOP-Bestätigung nicht möglich.'",
			`HIVPP:5:1:3+++@36@${POLLING_ID}+++++2'`,
		);
	/** The answer to the poll: a match, which the bank still wants confirmed */
	const matchToConfirm = () =>
		answer(
			"HIRMG:2:2+0010::Nachricht entgegengenommen.'",
			"HIRMS:3:2:3+0020::Auftrag ausgeführt.+0025::Keine Namensabweichung.'",
			hivppReport(pain002('RCVC'), VOP_ID),
		);
	/** The answer to the confirmation: approve in the app */
	const confirmed = () =>
		answer(
			"HIRMG:2:2+3060::Bitte beachten Sie die enthaltenen Warnungen/Hinweise.'",
			"HIRMS:3:2:3+0020::Ausführungsbestätigung nach Namensabgleich erhalten.'",
			"HIRMS:4:2:5+3955::Sicherheitsfreigabe erfolgt über anderen Kanal.'",
			`HITAN:5:7:5+4++${TAN_REFERENCE}+Bitte bestätigen Sie den Vorgang in Ihrer SecureGo plus App'`,
		);
	/** The answer to the status request once approved in the app */
	const executed = () =>
		answer(
			"HIRMG:2:2+0010::Nachricht entgegengenommen.'",
			"HIRMS:3:2:3+0020::*SEPA-Einzelüberweisung erfolgreich+0900::Freigabe erfolgreich'",
			`HITAN:4:7:3+S++${TAN_REFERENCE}'`,
		);

	beforeEach(() => {
		bank.responses = [];
		bank.sent = [];
		bank.orderMessageId = '';
		const config = FinTSConfig.fromBankingInformation(
			'product',
			'1.0',
			createBankingInformation(),
			'user',
			'pin',
			946,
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

	it('polls, hands the match back for confirmation, then waits for the approval in the app', async () => {
		bank.responses.push(initOk(), pollingNeeded(), matchToConfirm());

		const first = await client.transfer(ACCOUNT, TRANSFER);

		expect(first).toMatchObject({
			success: true,
			requiresTan: false,
			requiresVopConfirmation: true,
			vop: { result: 'match' },
		});
		expect(bank.sent[2].findSegment<HKVPPSegment>('HKVPP')).toMatchObject({
			pollingId: POLLING_ID,
			touchdownPoint: 'staticscrollref',
		});

		bank.responses.push(confirmed());
		const pending = await client.confirmTransfer(first.transferId);

		expect(pending).toMatchObject({
			success: true,
			requiresTan: true,
			tanReference: TAN_REFERENCE,
		});
		expect(bank.sent[3].findSegment<HKVPASegment>('HKVPA')?.vopId).toBe(VOP_ID);

		bank.responses.push(executed(), endOk());
		const done = await client.transferWithTan(TAN_REFERENCE);

		expect(done).toMatchObject({ success: true, requiresTan: false, outcomeUncertain: false });
		expect(sentOrders()).toEqual([
			['HKIDN', 'HKVVB', 'HKTAN'],
			['HKVPP', 'HKCCS', 'HKTAN'],
			['HKVPP'],
			['HKVPA', 'HKCCS', 'HKTAN'],
			['HKTAN'],
			['HKEND'],
		]);
	});

	it('goes straight to the approval when the bank needs no confirmation (3091) after polling', async () => {
		// phpFinTS constructs this one from the specification (E.8.1.1.1), with a challenge that
		// no 0030 or 3955 flags
		bank.responses.push(
			initOk(),
			pollingNeeded(),
			answer(
				"HIRMG:2:2+0010::Nachricht entgegengenommen.'",
				"HIRMS:3:2:3+3091::VOP-Ausführungsauftrag nicht benötigt.+0025::Keine Namensabweichung.'",
				hivppReport(pain002('RCVC'), VOP_ID),
				`HITAN:6:7:5+4++${TAN_REFERENCE}+Bitte bestätigen Sie den Vorgang in Ihrer SecureGo plus App'`,
			),
		);

		const pending = await client.transfer(ACCOUNT, TRANSFER);

		expect(pending).toMatchObject({
			success: true,
			requiresTan: true,
			requiresVopConfirmation: false,
			tanReference: TAN_REFERENCE,
			vop: { result: 'match' },
		});

		bank.responses.push(executed(), endOk());
		const done = await client.transferWithTan(TAN_REFERENCE);

		expect(done).toMatchObject({ success: true, requiresTan: false, outcomeUncertain: false });
		// No HKVPA after 3091, and the order went out once
		expect(sentOrders()).toEqual([
			['HKIDN', 'HKVVB', 'HKTAN'],
			['HKVPP', 'HKCCS', 'HKTAN'],
			['HKVPP'],
			['HKTAN'],
			['HKEND'],
		]);
	});

	it('takes an order the bank executed at once (3091 with 3076) as executed', async () => {
		// Constructed by phpFinTS from the specification (E.8.1 rule 2)
		bank.responses.push(
			initOk(),
			answer(
				"HIRMG:2:2+3060::Bitte beachten Sie die enthaltenen Warnungen/Hinweise.+3905::Es wurde keine Challenge erzeugt.'",
				"HIRMS:3:2:3+3091::VOP-Ausführungsauftrag nicht benötigt.+0025::Keine Namensabweichung.'",
				"HIRMS:4:2:5+3076::Keine starke Authentifizierung erforderlich.'",
				`HIVPP:5:1:3+@36@${VOP_ID}+++${REPORT_FORMAT}'`,
				"HITAN:6:7:5+4++noref+nochallenge'",
				"HIRMS:7:2:4+0020::*SEPA-Einzelüberweisung erfolgreich+0900::Freigabe erfolgreich'",
			),
			endOk(),
		);

		const done = await client.transfer(ACCOUNT, TRANSFER);

		expect(done).toMatchObject({
			success: true,
			requiresTan: false,
			requiresVopConfirmation: false,
			outcomeUncertain: false,
		});
		expect(sentOrders()).toEqual([
			['HKIDN', 'HKVVB', 'HKTAN'],
			['HKVPP', 'HKCCS', 'HKTAN'],
			['HKEND'],
		]);
	});

	it('sends HKVPA with the approval when the bank asks for it with a polled match, without 3091', async () => {
		bank.responses.push(
			initOk(),
			pollingNeeded(),
			answer(
				"HIRMG:2:2+0010::Nachricht entgegengenommen.'",
				"HIRMS:3:2:3+0025::Keine Namensabweichung.+3955::Sicherheitsfreigabe erfolgt über anderen Kanal.'",
				hivppReport(pain002('RCVC'), VOP_ID),
				`HITAN:6:7:5+4++${TAN_REFERENCE}+Bitte bestätigen Sie den Vorgang in Ihrer SecureGo plus App'`,
			),
		);

		const pending = await client.transfer(ACCOUNT, TRANSFER);

		expect(pending).toMatchObject({ requiresTan: true, tanReference: TAN_REFERENCE });

		bank.responses.push(executed(), endOk());
		const done = await client.transferWithTan(TAN_REFERENCE);

		expect(done).toMatchObject({ success: true, requiresTan: false });
		expect(sentOrders()[3]).toEqual(['HKVPA', 'HKTAN']);
		expect(bank.sent[3].findSegment<HKVPASegment>('HKVPA')?.vopId).toBe(VOP_ID);
	});

	it('hands a partial match back for the decision', async () => {
		bank.responses.push(
			initOk(),
			pollingNeeded(),
			answer(
				"HIRMG:2:2+3060::Bitte beachten Sie die enthaltenen Warnungen/Hinweise.'",
				"HIRMS:3:2:3+3090::Ergebnis des Namensabgleichs prüfen.'",
				hivppReport(pain002('RVNM'), VOP_ID),
			),
		);

		const response = await client.transfer(ACCOUNT, TRANSFER);

		expect(response).toMatchObject({
			success: true,
			requiresTan: false,
			requiresVopConfirmation: true,
			vop: { result: 'noMatch' },
		});
	});

	describe('instant (HKIPZ)', () => {
		const INSTANT = { ...TRANSFER, instant: true };

		/** The order up to the challenge, with the same answers as for HKCCS */
		async function untilApproval() {
			bank.responses.push(initOk(), pollingNeeded(), matchToConfirm(), confirmed());
			const first = await client.transfer(ACCOUNT, INSTANT);
			expect(first).toMatchObject({ requiresVopConfirmation: true, vop: { result: 'match' } });
			expect(await client.confirmTransfer(first.transferId)).toMatchObject({ requiresTan: true });
		}

		it('runs through the same flow, with HKIPZ in place of HKCCS', async () => {
			await untilApproval();
			bank.responses.push(executed(), endOk());
			const done = await client.transferWithTan(TAN_REFERENCE);

			expect(done).toMatchObject({ success: true, requiresTan: false, outcomeUncertain: false });
			expect(sentOrders()).toEqual([
				['HKIDN', 'HKVVB', 'HKTAN'],
				['HKVPP', 'HKIPZ', 'HKTAN'],
				['HKVPP'],
				['HKVPA', 'HKIPZ', 'HKTAN'],
				['HKTAN'],
				['HKEND'],
			]);
			// The TAN is for the instant order, and the confirmation sends the identical one
			expect(bank.sent[1].findSegment<HKTANSegment>('HKTAN')?.segId).toBe('HKIPZ');
			const pain = bank.sent[1].findSegment<HKIPZSegment>('HKIPZ')?.sepaPainMessage;
			expect(pain).toContain('<LclInstrm><Cd>INST</Cd></LclInstrm>');
			expect(bank.sent[3].findSegment<HKIPZSegment>('HKIPZ')?.sepaPainMessage).toBe(pain);
		});

		it.each([
			'3001::Auftrag fehlgeschlagen.',
			'3045::SEPA-Instant Payment Statusabfrage HKIPS veranlassen.',
			'3046::Überprüfen Sie Ihre Umsätze.',
		])('does not take 0020 next to %s for an execution', async (code) => {
			await untilApproval();
			bank.responses.push(
				answer(
					"HIRMG:2:2+3060::Bitte beachten Sie die enthaltenen Warnungen/Hinweise.'",
					`HIRMS:3:2:3+0020::Auftrag ausgeführt.+${code}'`,
					`HITAN:4:7:3+S++${TAN_REFERENCE}'`,
				),
				endOk(),
			);

			expect(await client.transferWithTan(TAN_REFERENCE)).toMatchObject({
				success: false,
				outcomeUncertain: true,
				retrySafe: false,
			});
		});

		it('leaves the outcome open when the bank is executing the order after the approval in the app', async () => {
			// Recorded live at an Atruvia bank on 2026-12-13; the identifiers are replaced
			const inExecution = (...codes: string[]) =>
				answer(
					"HIRMG:3:2+0010::Nachricht entgegengenommen.'",
					`HIRMS:4:2:3+${codes.join('+')}'`,
					`HITAN:5:7:3+S++${TAN_REFERENCE}'`,
					"HIIPZ:6:1:3+ORDER-REFERENCE-0001'",
				);
			const APPROVED = '0900::Freigabe erfolgreich';

			await untilApproval();
			bank.responses.push(
				inExecution(
					'0010::*Ihr SEPA-Auftrag befindet sich in Ausführung - Bitte Umsätze prüfen.',
					APPROVED,
				),
				endOk(),
			);
			const response = await client.transferWithTan(TAN_REFERENCE);

			expect(response).toMatchObject({
				success: false,
				outcomeUncertain: true,
				orderReference: 'ORDER-REFERENCE-0001',
			});
			// The approval has been given, so the reason must not ask for it
			expect(response.failureReason).toContain('was sent the authorisation');

			// Constructed: an error next to the approval does not make it safe to send again
			bank.sent = [];
			await untilApproval();
			bank.responses.push(inExecution('9010::Fehler', APPROVED), endOk());
			expect(await client.transferWithTan(TAN_REFERENCE)).toMatchObject({
				success: false,
				outcomeUncertain: true,
				retrySafe: false,
			});
		});

		it('does not take 0020 next to the status of a rejected order (HIIPZ) for an execution', async () => {
			await untilApproval();
			bank.responses.push(
				answer(
					"HIRMG:2:2+0010::Nachricht entgegengenommen.'",
					"HIRMS:3:2:3+0020::Auftrag ausgeführt.'",
					"HIIPZ:4:1:3+ORDER-REFERENCE-0001++9'",
				),
				endOk(),
			);

			expect(await client.transferWithTan(TAN_REFERENCE)).toMatchObject({
				success: false,
				outcomeUncertain: true,
				orderReference: 'ORDER-REFERENCE-0001',
			});
		});

		it('leaves the outcome open when the bank only says that it is executing the order', async () => {
			// Recorded live at an Atruvia bank on 2026-12-13, a close match without a TAN; the
			// identifiers are replaced
			bank.responses.push(
				initOk(),
				pollingNeeded(),
				answer(
					"HIRMG:3:2+3060::Bitte beachten Sie die enthaltenen Warnungen/Hinweise.'",
					"HIRMS:4:2:3+3090::Ergebnis des Namensabgleichs prüfen.'",
					hivppReport(pain002('RVMC'), VOP_ID),
				),
			);
			const first = await client.transfer(ACCOUNT, INSTANT);
			expect(first).toMatchObject({ requiresVopConfirmation: true, vop: { result: 'closeMatch' } });

			bank.responses.push(
				answer(
					"HIRMG:3:2+3060::Bitte beachten Sie die enthaltenen Warnungen/Hinweise.'",
					"HIRMS:4:2:3+0020::Ausführungsbestätigung nach Namensabgleich erhalten.'",
					"HIRMS:5:2:4+0010::*Ihr SEPA-Auftrag befindet sich in Ausführung - Bitte Umsätze prüfen.'",
					"HIRMS:6:2:5+3076::Starke Kundenauthentifizierung nicht notwendig.'",
					"HITAN:7:7:5+4++noref+nochallenge'",
					"HIIPZ:8:1:4+ORDER-REFERENCE-0001'",
				),
				endOk(),
			);

			// The 0020 is to HKVPA, not to the order
			expect(await client.confirmTransfer(first.transferId)).toMatchObject({
				success: false,
				outcomeUncertain: true,
				retrySafe: false,
				orderReference: 'ORDER-REFERENCE-0001',
			});
		});

		it('leaves the outcome open when the answer to the order gets lost', async () => {
			bank.responses.push(initOk(), new Error('connection reset'));

			expect(await client.transfer(ACCOUNT, INSTANT)).toMatchObject({
				success: false,
				outcomeUncertain: true,
				retrySafe: false,
			});
			expect(sentOrders()[1]).toEqual(['HKVPP', 'HKIPZ', 'HKTAN']);
		});
	});
});
