/**
 * A statement document exactly as the bank sent it. `content` is the decoded text, `bytes` the
 * bytes of the bank before any decoding, for archiving and hashing.
 */
export interface RawDocument {
	format: 'camt' | 'mt940';
	content: string;
	bytes: Uint8Array;
}

/**
 * @param content the decoded text of the document
 * @param received the text as received from the bank, where every character is one byte of the
 * bank message; defaults to `content` when decoding changed nothing
 */
export function rawDocument(
	format: RawDocument['format'],
	content: string,
	received: string = content,
): RawDocument {
	return { format, content, bytes: Buffer.from(received, 'latin1') };
}
