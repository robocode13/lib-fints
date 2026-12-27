import { AlphaNumeric } from '../dataElements/AlphaNumeric.js';
import { Numeric } from '../dataElements/Numeric.js';
import {
	BusinessTransactionParameter,
	type BusinessTransactionParameterSegment,
} from './businessTransactionParameter.js';

export type HIIPSSSegment = BusinessTransactionParameterSegment<HIIPSSParameter>;

export type HIIPSSParameter = {
	/** How long to wait after the order before asking; earlier there is likely no status */
	minWaitSeconds: number;
	/** Up to 9 entries; when the bank lists none, those of HISPAS apply */
	supportedSepaFormats?: string[];
};

/**
 * Parameters for the HKIPS business transaction (status of an instant credit transfer)
 */
export class HIIPSS extends BusinessTransactionParameter {
	static Id = 'HIIPSS';
	version = 1;

	constructor() {
		super(HIIPSS.Id, [
			new Numeric('minWaitSeconds', 1, 1, 2),
			new AlphaNumeric('supportedSepaFormats', 0, 9, 256),
		]);
	}
}
