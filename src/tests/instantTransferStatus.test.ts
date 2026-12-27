import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FinTSClient } from '../client.js';
import { FinTSConfig } from '../config.js';
import { instantTransferStatus } from '../interactions/instantTransferStatusInteraction.js';
import { decode, encode } from '../segment.js';
import type { HIIPSSegment } from '../segments/HIIPS.js';
import type { HIIPSSSegment } from '../segments/HIIPSS.js';
import type { HIIPZSegment } from '../segments/HIIPZ.js';
import type { HKIPSSegment } from '../segments/HKIPS.js';
import {
	ACCOUNT,
	answer,
	bank,
	createBankingInformation,
	endOk,
	hirms,
	initOk,
	OK,
	sentOrders,
} from './creditTransferBank.js';

vi.mock('../httpClient.js', async () => ({
	HttpClient: (await import('./creditTransferBank.js')).MockHttpClient,
}));

describe('segments', () => {
	it.each([
		["HIIPZ:8:1:4+ORDER-0001'", { orderReference: 'ORDER-0001' }],
		[
			"HIIPZ:8:1:4+ORDER-0001+4+7'",
			{ orderReference: 'ORDER-0001', cancellationCode: '4', status: '7' },
		],
	])('HIIPZ roundtrip: %s', (text, expected) => {
		const segment = decode(text) as HIIPZSegment;
		expect(segment).toMatchObject(expected);
		expect(encode(segment)).toBe(text);
	});

	it('HKIPS roundtrip', () => {
		const text =
			"HKIPS:3:1+DE89370400440532013000:COBADEFFXXX+sepade?:xsd?:pain.001.001.03.xsd:sepade?:xsd?:pain.001.001.09.xsd+ORDER-0001'";
		const segment = decode(text) as HKIPSSegment;
		expect(segment.supportedSepaFormats).toEqual([
			'sepade:xsd:pain.001.001.03.xsd',
			'sepade:xsd:pain.001.001.09.xsd',
		]);
		expect(segment.orderReference).toBe('ORDER-0001');
		expect(encode(segment)).toBe(text);
	});

	it.each([
		["HIIPS:5:1:3+DE89370400440532013000+++ORDER-0001++7'", undefined],
		[
			"HIIPS:5:1:3+DE89370400440532013000+sepade?:xsd?:pain.001.001.09.xsd+@13@<Document/>+:+ORDER-0001++7'",
			'<Document/>+:',
		],
	])('HIIPS roundtrip: %s', (text, pain) => {
		const segment = decode(text) as HIIPSSegment;
		expect(segment).toMatchObject({ orderReference: 'ORDER-0001', status: '7' });
		expect(segment.sepaPainMessage).toBe(pain);
		expect(encode(segment)).toBe(text);
	});

	it('HIIPSS roundtrip, as an Atruvia bank sends it', () => {
		const text =
			"HIIPSS:64:1:4+1+1+1+35:sepade?:xsd?:pain.001.001.03.xsd:sepade?:xsd?:pain.001.001.09.xsd'";
		const segment = decode(text) as HIIPSSSegment;
		expect(segment.params).toEqual({
			minWaitSeconds: 35,
			supportedSepaFormats: ['sepade:xsd:pain.001.001.03.xsd', 'sepade:xsd:pain.001.001.09.xsd'],
		});
		expect(encode(segment)).toBe(text);
	});
});

describe('instantTransferStatus', () => {
	it.each([
		['7', 'executed'],
		['2', 'rejected'],
		['6', 'rejected'],
		['8', 'rejected'],
		['9', 'rejected'],
		['1', 'pending'],
		['3', 'pending'],
		['4', 'pending'],
		['5', 'unknown'],
		['X', 'unknown'],
		[undefined, 'unknown'],
	])('%s is %s', (status, expected) => {
		expect(instantTransferStatus(status)).toBe(expected);
	});
});

describe('FinTSClient.getInstantTransferStatus', () => {
	const REFERENCE = 'ORDER-0001';
	const hiips = (status = '', reference = REFERENCE) =>
		`HIIPS:5:1:3+DE89370400440532013000+++${reference}++${status}'`;
	let client: FinTSClient;

	beforeEach(() => {
		bank.responses = [];
		bank.sent = [];
		const config = FinTSConfig.fromBankingInformation(
			'product',
			'1.0',
			createBankingInformation(),
			'user',
			'pin',
			946,
		);
		client = new FinTSClient(config);
	});

	it('asks with the reference and the formats the bank lists', async () => {
		bank.responses.push(initOk(), answer(OK, hirms(3, '0020::ok'), hiips('7')), endOk());

		expect(await client.getInstantTransferStatus(ACCOUNT, REFERENCE)).toMatchObject({
			success: true,
			status: 'executed',
		});
		expect(sentOrders()[1]).toEqual(['HKIPS']);
		expect(bank.sent[1].findSegment<HKIPSSegment>('HKIPS')).toMatchObject({
			account: { iban: 'DE89370400440532013000' },
			supportedSepaFormats: ['sepade:xsd:pain.001.001.09.xsd'],
			orderReference: REFERENCE,
		});
	});

	it('reads the answer of an Atruvia bank', async () => {
		// Recorded live on 2026-12-13; account, references and document are replaced
		bank.responses.push(
			initOk(),
			answer(
				"HIRMG:3:2+0010::Nachricht entgegengenommen.'",
				"HIRMS:4:2:3+0020::*Abfrage SEPA-Instant Payment Status erfolgreich.'",
				`HIIPS:5:1:3+DE89370400440532013000:COBADEFFXXX:${ACCOUNT}::280:12030000+sepade?:xsd?:pain.001.001.09.xsd+@11@<Document/>+${REFERENCE}+4+7'`,
			),
			endOk(),
		);

		expect(await client.getInstantTransferStatus(ACCOUNT, REFERENCE)).toMatchObject({
			success: true,
			status: 'executed',
		});
	});

	it.each([
		['a rejected order', hiips('9'), '0020::ok', 'rejected'],
		['an order to be asked for again', hiips('7'), '3045::Statusabfrage erneut', 'pending'],
		['no status', hiips(), '0020::ok', 'unknown'],
		['no entry: that is no rejection', '', '3010::Es liegen keine Einträge vor', 'unknown'],
	])('reads %s', async (_name, segment, code, status) => {
		bank.responses.push(initOk(), answer(OK, hirms(3, code), segment), endOk());

		expect(await client.getInstantTransferStatus(ACCOUNT, REFERENCE)).toMatchObject({
			success: true,
			status,
		});
	});

	it('gives no status for another order, or when the bank refuses the request', async () => {
		bank.responses.push(initOk(), answer(OK, hirms(3, '0020::ok'), hiips('7', 'OTHER')), endOk());
		const other = await client.getInstantTransferStatus(ACCOUNT, REFERENCE);
		expect(other.success).toBe(false);
		expect(other.status).toBeUndefined();

		bank.responses.push(initOk(), answer("HIRMG:2:2+9050::Fehler'", hirms(3, '9210::x')), endOk());
		const refused = await client.getInstantTransferStatus(ACCOUNT, REFERENCE);
		expect(refused.success).toBe(false);
		expect(refused.status).toBeUndefined();
	});

	it('is offered where the bank and the account list HKIPS', () => {
		expect(client.canGetInstantTransferStatus()).toBe(true);
		expect(client.canGetInstantTransferStatus(ACCOUNT)).toBe(true);
		expect(client.canGetInstantTransferStatus('9876543210')).toBe(false);
	});
});
