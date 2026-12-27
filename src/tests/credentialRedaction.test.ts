import { afterEach, describe, expect, it, vi } from 'vitest';
import { HttpClient, redactSignature } from '../httpClient.js';
import { CustomerMessage, Message } from '../message.js';
import { HKCCS, type HKCCSSegment } from '../segments/HKCCS.js';
import { HKIDN, type HKIDNSegment } from '../segments/HKIDN.js';
import { registerSegments } from '../segments/registry.js';

registerSegments();

// Characters that FinTS escapes, so the redaction has to follow escaped segment ends.
const PIN = "S3cr3t?+:'PIN";
const TAN = '654321';

function signedMessage(): CustomerMessage {
	const message = new CustomerMessage('0', 1);
	const hkidn: HKIDNSegment = {
		header: { segId: HKIDN.Id, segNr: 0, version: HKIDN.Version },
		bank: { country: 280, bankId: '12030000' },
		customerId: '12345678',
		systemId: '0',
		systemIdRequired: 1,
	};
	message.addSegment(hkidn);
	message.sign(280, '12030000', '12345678', PIN, '0', 900, TAN);
	return message;
}

describe('credentials in debug output', () => {
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it('the encoded message carries the PIN, the redacted one does not', () => {
		const encoded = signedMessage().encode();
		expect(encoded).toContain('S3cr3t');
		const redacted = redactSignature(encoded);
		expect(redacted).not.toContain('S3cr3t');
		expect(redacted).not.toContain(TAN);
		expect(redacted).toContain("HNSHA:***'");
	});

	it('the readable message text does not show PIN or TAN', () => {
		const text = signedMessage().toString();
		expect(text).toContain('HNSHA');
		expect(text).not.toContain('S3cr3t');
		expect(text).not.toContain(TAN);
	});

	it('neither debug mode logs the PIN', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => new Response('down', { status: 503 })),
		);
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		for (const raw of [false, true]) {
			await expect(
				new HttpClient('http://bank.example', true, raw).sendMessage(signedMessage()),
			).rejects.toThrow();
		}
		const logged = log.mock.calls.flat().join('\n');
		expect(logged).not.toContain('S3cr3t');
		expect(logged).not.toContain(TAN);
	});

	it('a failed request does not put the response body into the error', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => new Response(`echo: ${PIN}`, { status: 500 })),
		);
		const error = await new HttpClient('http://bank.example')
			.sendMessage(signedMessage())
			.catch((e) => e);
		expect(error.message).toBe('Request failed with status code 500');
	});
});

const PAIN_001 =
	'<Document><Cdtr><Nm>Erika Mustermann</Nm></Cdtr><CdtrAcct><IBAN>DE02100100100006820101</IBAN></CdtrAcct><InstdAmt Ccy="EUR">123.45</InstdAmt></Document>';
const PAIN_002 =
	'<Document><OrgnlPmtInfAndSts><Nm>Erika Musterfrau</Nm></OrgnlPmtInfAndSts></Document>';

function transferMessage(): CustomerMessage {
	const message = new CustomerMessage('0', 1);
	const hkccs: HKCCSSegment = {
		header: { segId: HKCCS.Id, segNr: 0, version: HKCCS.Version },
		account: { iban: 'DE02120300000000202051', bic: 'BYLADEM1001' },
		sepaDescriptor: 'urn:iso:std:iso:20022:tech:xsd:pain.001.001.09',
		sepaPainMessage: PAIN_001,
	};
	message.addSegment(hkccs);
	return message;
}

const checkResult = `HIVPP:3:1:3+@4@VOP1+++urn?:iso?:std?:iso?:20022?:tech?:xsd?:pain.002.001.10+@${PAIN_002.length}@${PAIN_002}'`;

describe('payment documents in debug output', () => {
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it('the readable request text does not show the pain.001 document', () => {
		const text = transferMessage().toString();
		expect(text).toContain('HKCCS');
		expect(text).toContain('sepaPainMessage: ***');
		expect(text).not.toContain('Erika Mustermann');
	});

	it('the readable response text does not show the pain.002 report', () => {
		const text = Message.decode(
			`HNHBK:1:3+000000000000+300+0+1'${checkResult}HNHBS:4:1+1'`,
		).toString(true);
		expect(text).toContain('HIVPP');
		expect(text).toContain('paymentStatusReport: ***');
		expect(text).not.toContain('Erika Musterfrau');
	});

	it('the readable response text does not show the payee name of a close match', () => {
		const text = Message.decode(
			"HNHBK:1:3+000000000000+300+0+1'HIVPP:3:1:3+@4@VOP1+++++DE02100100100006820101::Erika Musterfrau::RVMC'HNHBS:4:1+1'",
		).toString(true);
		expect(text).toContain('closeMatchName: ***');
		expect(text).toContain('result: RVMC');
		expect(text).not.toContain('Erika Musterfrau');
	});

	it('debug output shows neither document', async () => {
		const response = `HNHBK:1:3+000000000000+300+0+1'HIRMG:2:2+0010::Nachricht entgegengenommen.'${checkResult}HNHBS:4:1+1'`;
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => new Response(Buffer.from(response, 'latin1').toString('base64'))),
		);
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		await new HttpClient('http://bank.example', true).sendMessage(transferMessage());
		const logged = log.mock.calls.flat().join('\n');
		expect(logged).toContain('HKCCS');
		expect(logged).toContain('HIVPP');
		expect(logged).not.toContain('Erika');
	});
});
