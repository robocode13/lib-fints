import { AlphaNumeric } from '../dataElements/AlphaNumeric.js';
import { Binary } from '../dataElements/Binary.js';
import { InternationalAccountGroup } from '../dataGroups/InternationalAccount.js';
import { SegmentDefinition } from '../segmentDefinition.js';
import type { HKCCSSegment } from './HKCCS.js';

/** The same elements as HKCCS */
export type HKIPZSegment = HKCCSSegment;

/**
 * SEPA instant credit transfer, single (SEPA-Instant Payment Zahlung), FinTS 3.0 C.10.2.9.1
 *
 * Built like HKCCS, with the same requested execution date 1999-01-01. Version 2 adds
 * whether the bank may turn the order into a regular transfer when the payee's bank cannot
 * be reached; it is not implemented, so an order is either executed instantly or not at all.
 *
 * The bank may answer with HIIPZ, a reference for the status request HKIPS. The return
 * codes still decide what became of the order.
 */
export class HKIPZ extends SegmentDefinition {
	static Id = 'HKIPZ';
	static Version = 1;
	constructor() {
		super(HKIPZ.Id);
	}
	version = HKIPZ.Version;
	elements = [
		new InternationalAccountGroup('account', 1, 1),
		new AlphaNumeric('sepaDescriptor', 1, 1, 256),
		new Binary('sepaPainMessage', 1, 1),
	];
}
