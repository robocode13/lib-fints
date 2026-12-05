import { describe, expect, it } from 'vitest';
import { StatementInteractionCAMT } from '../interactions/statementInteractionCAMT.js';
import { StatementInteractionMT940 } from '../interactions/statementInteractionMT940.js';
import { Message } from '../message.js';
import { registerSegments } from '../segments/registry.js';

registerSegments();

const CAMT_DESCRIPTOR = 'urn?:iso?:std?:iso?:20022?:tech?:xsd?:camt.052.001.08';

const camt = (id: string) =>
	`<?xml version="1.0"?><Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.052.001.08">` +
	`<BkToCstmrAcctRpt><GrpHdr><MsgId>${id}</MsgId><CreDtTm>2026-07-01T10:00:00+02:00</CreDtTm></GrpHdr>` +
	`<Rpt><Id>${id}</Id><Acct><Id><IBAN>DE991234567123456</IBAN></Id><Ccy>EUR</Ccy></Acct>` +
	`<Ntry><Amt>10.00</Amt><CdtDbtInd>DBIT</CdtDbtInd>` +
	`<BookgDt><Dt>2026-07-01</Dt></BookgDt><ValDt><Dt>2026-07-01</Dt></ValDt>` +
	`<AcctSvcrRef>TXN${id}</AcctSvcrRef></Ntry></Rpt></BkToCstmrAcctRpt></Document>`;

const hicaz = (...docs: string[]) =>
	`HICAZ:5:1+DE991234567123456:BANK12+${CAMT_DESCRIPTOR}+${docs.map((d) => `@${d.length}@${d}`).join(':')}'`;

const MT940 =
	':20:STARTUMS\r\n:25:12030000/1234567890\r\n:28C:00001/001\r\n:60F:C260701EUR100,00\r\n' +
	':61:2607010701DR10,00NMSCNONREF\r\n:86:166?00GUTSCHRIFT?20SVWZ+Test\r\n:62F:C260701EUR90,00\r\n-\r\n';

type Response = {
	statements: unknown[];
	rawDocuments?: { format: string; content: string; bytes: Uint8Array }[];
};

describe('rawDocuments: statements as the bank sent them', () => {
	it('CAMT: one document per booking day, in order, even when the built-in parser fails', () => {
		const message = Message.decode(`${hicaz(camt('A'))}${hicaz(camt('B'))}`);
		const clientResponse: Response = { statements: [] };
		// These minimal documents have no balances, which the built-in parser rejects
		expect(() =>
			new StatementInteractionCAMT('123').handleResponse(message, clientResponse as never),
		).toThrow();

		expect(
			clientResponse.rawDocuments?.map(({ format, content }) => ({ format, content })),
		).toEqual([
			{ format: 'camt', content: camt('A') },
			{ format: 'camt', content: camt('B') },
		]);
	});

	it('CAMT: an empty list when the bank sent no bookings', () => {
		const message = Message.decode(`HIRMG:3:2+0010::Entgegengenommen.'`);
		const clientResponse: Response = { statements: [] };
		new StatementInteractionCAMT('123').handleResponse(message, clientResponse as never);
		expect(clientResponse.rawDocuments).toEqual([]);
	});

	it('MT940: the stream as one document', () => {
		const message = Message.decode(`HIKAZ:5:7+@${MT940.length}@${MT940}'`);
		const clientResponse: Response = { statements: [] };
		new StatementInteractionMT940('123').handleResponse(message, clientResponse as never);
		expect(clientResponse.rawDocuments).toEqual([
			{ format: 'mt940', content: MT940, bytes: Buffer.from(MT940, 'latin1') },
		]);
		expect(clientResponse.statements.length).toBeGreaterThan(0);
	});

	it('CAMT: also gives the exact bytes of the bank, before any decoding', () => {
		const document = camt('Ä').replace(
			'<?xml version="1.0"?>',
			'<?xml version="1.0" encoding="UTF-8"?>',
		);
		const bankBytes = Buffer.from(document, 'utf8');
		// as the library receives it: every byte one latin1 character
		const received = bankBytes.toString('latin1');
		const message = Message.decode(
			`HICAZ:5:1+DE991234567123456:BANK12+${CAMT_DESCRIPTOR}+@${received.length}@${received}'`,
		);
		const clientResponse: Response = { statements: [] };

		// the minimal document has no balances, so the built-in parser rejects it
		expect(() =>
			new StatementInteractionCAMT('123').handleResponse(message, clientResponse as never),
		).toThrow();

		const [raw] = clientResponse.rawDocuments ?? [];
		expect(raw.content).toBe(document);
		expect(Array.from(raw.bytes)).toEqual(Array.from(bankBytes));
	});
});
