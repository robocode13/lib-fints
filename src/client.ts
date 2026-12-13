import { randomBytes } from 'node:crypto';
import { internationalAccount } from './accountDescriptor.js';
import { type AccountRef, describeAccount } from './bankAccount.js';
import { BankCommunicationError } from './bankCommunicationError.js';
import { UpdUsage } from './codes.js';
import { FinTSConfig } from './config.js';
import { canSendTanSegment, Dialog } from './dialog.js';
import {
	type AccountBalanceResponse,
	BalanceInteraction,
} from './interactions/balanceInteraction.js';
import { CreditCardStatementInteraction } from './interactions/creditcardStatementInteraction.js';
import { CreditCardStatementInteractionHKKKU } from './interactions/creditcardStatementInteractionHKKKU.js';
import {
	acceptedTransfer,
	CreditTransferInteraction,
	CreditTransferOrder,
	type PreparedTransfer,
	stoppedTransfer,
	type TransferDetails,
	type TransferRejected,
	type TransferResponse,
	type TransferUncertain,
	VopAuthorizationInteraction,
	type VopParameters,
	VopPollInteraction,
} from './interactions/creditTransferInteraction.js';
import type {
	ClientResponse,
	CustomerOrderInteraction,
	StatementResponse,
} from './interactions/customerInteraction.js';
import {
	ElectronicStatementInteraction,
	type ElectronicStatementOptions,
	type ElectronicStatementResponse,
} from './interactions/electronicStatementInteraction.js';
import type { InitResponse } from './interactions/initDialogInteraction.js';
import {
	InstantTransferStatusInteraction,
	type InstantTransferStatusResponse,
} from './interactions/instantTransferStatusInteraction.js';
import {
	PortfolioInteraction,
	type PortfolioResponse,
} from './interactions/portfolioInteraction.js';
import { StatementInteractionCAMT } from './interactions/statementInteractionCAMT.js';
import { StatementInteractionMT940 } from './interactions/statementInteractionMT940.js';
import { TanMediaInteraction, type TanMediaResponse } from './interactions/tanMediaInteraction.js';
import { buildPain001, type CreditTransfer, selectPain001Format } from './pain001Builder.js';
import { errorMessage, type ResponseError, toResponseError } from './responseError.js';
import { DKKKU } from './segments/DKKKU.js';
import type { HIIPZSParameter } from './segments/HIIPZS.js';
import type { HISPASParameter } from './segments/HISPAS.js';
import type { HIVPPSParameter } from './segments/HIVPPS.js';
import { HKCAZ } from './segments/HKCAZ.js';
import { HKCCS } from './segments/HKCCS.js';
import { HKEKA } from './segments/HKEKA.js';
import { HKEND } from './segments/HKEND.js';
import { HKIDN } from './segments/HKIDN.js';
import { HKIPS } from './segments/HKIPS.js';
import { HKIPZ } from './segments/HKIPZ.js';
import { HKKAZ } from './segments/HKKAZ.js';
import { HKKKU } from './segments/HKKKU.js';
import { HKSAL } from './segments/HKSAL.js';
import { HKSPA } from './segments/HKSPA.js';
import { HKTAB } from './segments/HKTAB.js';
import { HKVPA } from './segments/HKVPA.js';
import { HKVPP } from './segments/HKVPP.js';
import { HKWPD } from './segments/HKWPD.js';
import type { TanMethod } from './tanMethod.js';

export interface SynchronizeResponse extends InitResponse {}

/** How long the bank may take for a Verification of Payee result, counting the waits between polls */
const VOP_TIMEOUT_SECONDS = 60;
/** The wait between polls when the bank names none (python-fints uses the same) */
const VOP_DEFAULT_WAIT_SECONDS = 2;
/** The format the DK VoP specification names, for a bank whose HIVPPS lists none */
const VOP_DEFAULT_REPORT_FORMAT = 'urn:iso:std:iso:20022:tech:xsd:pain.002.001.10';

type PendingTransfer = {
	order: CreditTransferOrder;
	dialog: Dialog;
	/**
	 * The reference of the challenge the transfer waits for, if it waits for a TAN, as the
	 * bank sent it: the response handed to the caller may be changed, this is not
	 */
	tanReference?: string;
	/** The TAN method the challenge was issued for */
	tanMethodId?: number;
	/** Whether a step of the transfer has been sent and its answer is not handled yet */
	inFlight: boolean;
};

/**
 * A unique end-to-end reference for a transfer the caller gave none: 32 hexadecimal digits,
 * within the 35 characters and the character set SEPA allows
 */
function withEndToEndId(endToEndId: string | undefined): string | undefined {
	return endToEndId === undefined || endToEndId === ''
		? randomBytes(16).toString('hex')
		: endToEndId;
}

/**
 * The error of a failed transfer step as a response reports it: for a failed exchange the
 * underlying error, such as the TimeoutError, is the cause, as for every other response
 */
function toExchangeError(error: unknown): ResponseError {
	return error instanceof BankCommunicationError
		? { message: error.message, cause: error.cause ?? error }
		: toResponseError(error);
}

const STEP_IN_FLIGHT =
	'the transfer is still waiting for the answer to its previous step; wait for that response';

/**
 * A client to communicate with a bank over the FinTS protocol
 */
export class FinTSClient {
	private currentDialog: Dialog | undefined;
	private currentTransfer: PendingTransfer | undefined;

	/**
	 * Creates a new FinTS client
	 * @param config - the configuration for the client, use the static factory methods FinTSConfig.forFirstTimeUse or FinTSConfig.fromBankingInformation to create a configuration
	 */
	constructor(public config: FinTSConfig) {
		if (!config) {
			throw new Error('configuration must be provided when creating a FinTSClient');
		}

		if (!(config instanceof FinTSConfig)) {
			throw new Error('configuration must be an instance of class FinTSConfig');
		}
	}

	/**
	 * Selects a TAN method by its ID
	 * @param tanMethodId - the ID of the TAN method to select, get the ID from FinTSClient.config.availableTanMethods
	 * @returns the selected TAN method
	 */
	selectTanMethod(tanMethodId: number): TanMethod {
		return this.config.selectTanMethod(tanMethodId);
	}

	/**
	 * Selects a TAN media by its name
	 * @param tanMediaName - the name of the TAN media to select corresponding to a name in TanMethod.activeTanMedia
	 */
	selectTanMedia(tanMediaName: string): void {
		this.config.selectTanMedia(tanMediaName);
	}

	/**
	 * Checks if the bank supports fetching the TAN media names (HKTAB)
	 * @returns true if the bank supports fetching the TAN media names
	 */
	canGetTanMedia(): boolean {
		return this.config.isTransactionSupported(HKTAB.Id);
	}

	/**
	 * Fetches the names of the user's active TAN media (HKTAB), such as the device a pushTAN
	 * app runs on, so that one can be chosen with selectTanMedia(). Check canGetTanMedia() first.
	 *
	 * The dialog's initialisation refers to HKTAB in its HKTAN instead of to HKIDN, as FinTS
	 * PIN/TAN chapter B.4.3.1 prescribes for PIN/TAN management orders, and the bank ignores
	 * the TAN media name there. This works before the client knows a TAN media name, which a
	 * TAN method that requires one would otherwise need for the dialog initialisation.
	 * @returns the TAN media response, with the names in tanMediaList
	 */
	async getTanMedia(): Promise<TanMediaResponse> {
		return (await this.startCustomerOrderInteraction(
			new TanMediaInteraction(),
			HKTAB.Id,
		)) as TanMediaResponse;
	}

	/**
	 * Synchronizes information with the bank, updating config.bankingInformation
	 * @returns the synchronization response
	 */
	async synchronize(): Promise<SynchronizeResponse> {
		this.currentDialog = new Dialog(this.config, true);
		const responses = await this.currentDialog.start();
		// HKSPA only adds the SEPA data of the accounts, and some banks (ING) refuse it in the first
		// synchronization, before a TAN method is chosen. The synchronization has what it needs by then.
		return withDialogError(responses.get(HKIDN.Id) as SynchronizeResponse, responses, [HKSPA.Id]);
	}

	/**
	 * Continues the synchronization transaction when a TAN is required
	 * @param tanReference The TAN reference provided in the first call's response
	 * @param tan The TAN entered by the user, can be omitted if a decoupled TAN method is used
	 * @returns the synchronization response
	 */
	async synchronizeWithTan(tanReference: string, tan?: string): Promise<SynchronizeResponse> {
		return await this.continueCustomerInteractionWithTan([HKIDN.Id], tanReference, tan);
	}

	/**
	 * Checks if the bank supports fetching an account balance in general or for the given account number when provided
	 * @param account when the account number is provided, checks if the account supports fetching the balance
	 * @returns true if the bank (and account) supports fetching the account balance
	 */
	canGetAccountBalance(account?: AccountRef): boolean {
		return account
			? this.config.isAccountTransactionSupported(account, HKSAL.Id)
			: this.config.isTransactionSupported(HKSAL.Id);
	}

	/**
	 * Fetches the account balance for the given account number
	 * @param account - the account number to fetch the balance for, must be an account available in the config.baningInformation.UPD.accounts
	 * @returns the account balance response
	 */
	async getAccountBalance(account: AccountRef): Promise<AccountBalanceResponse> {
		const response = await this.startCustomerOrderInteraction(new BalanceInteraction(account));
		return response as AccountBalanceResponse;
	}

	/**
	 * Continues the account balance fetching when a TAN is required
	 * @param tanReference The TAN reference provided in the first call's response
	 * @param tan The TAN entered by the user, can be omitted if a decoupled TAN method is used
	 * @returns the account balance response
	 */
	async getAccountBalanceWithTan(
		tanReference: string,
		tan?: string,
	): Promise<AccountBalanceResponse> {
		return (await this.continueCustomerInteractionWithTan(
			[HKSAL.Id],
			tanReference,
			tan,
		)) as AccountBalanceResponse;
	}

	/**
	 * Checks if the bank supports fetching account statements in general or for the given account number when provided
	 * @param account when the account number is provided, checks if the account supports fetching of statements
	 * @returns true if the bank (and account) supports fetching account statements
	 */
	canGetAccountStatements(account?: AccountRef): boolean {
		if (account) {
			// Check if either CAMT or MT940 is supported for this account
			return (
				this.config.isAccountTransactionSupported(account, HKCAZ.Id) ||
				this.config.isAccountTransactionSupported(account, HKKAZ.Id)
			);
		} else {
			// Check if either CAMT or MT940 is supported by the bank
			return (
				this.config.isTransactionSupported(HKCAZ.Id) || this.config.isTransactionSupported(HKKAZ.Id)
			);
		}
	}

	/**
	 * Fetches the account statements for the given account number
	 * @param account - the account number to fetch the statements for, must be an account available in the config.baningInformation.UPD.accounts
	 * @param from - an optional start date of the period to fetch the statements for
	 * @param to - an optional end date of the period to fetch the statements for
	 * @param preferCamt - whether to prefer CAMT format over MT940 when both are supported (default: true)
	 * @returns an account statements response containing an array of statements
	 */
	async getAccountStatements(
		account: AccountRef,
		from?: Date,
		to?: Date,
		preferCamt: boolean = true,
	): Promise<StatementResponse> {
		// Check what formats the bank supports
		const camtSupported = this.config.isAccountTransactionSupported(account, 'HKCAZ');
		const mt940Supported = this.config.isAccountTransactionSupported(account, 'HKKAZ');

		if (!camtSupported && !mt940Supported) {
			throw Error(`Account ${describeAccount(account)} does not support account statements`);
		}

		// Choose format based on support and preference
		const useCAMT = (preferCamt && camtSupported) || (!mt940Supported && camtSupported);

		if (useCAMT) {
			return (await this.startCustomerOrderInteraction(
				new StatementInteractionCAMT(account, from, to),
			)) as StatementResponse;
		} else {
			return (await this.startCustomerOrderInteraction(
				new StatementInteractionMT940(account, from, to),
			)) as StatementResponse;
		}
	}

	/**
	 * Continues the account statements fetching when a TAN is required
	 * @param tanReference The TAN reference provided in the first call's response
	 * @param tan The TAN entered by the user, can be omitted if a decoupled TAN method is used
	 * @returns an account statements response containing an array of statements
	 */
	async getAccountStatementsWithTan(
		tanReference: string,
		tan?: string,
	): Promise<StatementResponse> {
		return (await this.continueCustomerInteractionWithTan(
			[HKCAZ.Id, HKKAZ.Id],
			tanReference,
			tan,
		)) as StatementResponse;
	}

	/**
	 * Checks if the bank supports fetching portfolio information in general or for the given account number when provided
	 * @param account when the account number is provided, checks if the account supports fetching of portfolio information
	 * @returns true if the bank (and account) supports fetching portfolio information
	 */
	canGetPortfolio(account?: AccountRef): boolean {
		return account
			? this.config.isAccountTransactionSupported(account, HKWPD.Id)
			: this.config.isTransactionSupported(HKWPD.Id);
	}

	/**
	 * Fetches the portfolio information for the given depot account number
	 * @param account - the depot account number to fetch the portfolio for, must be an account available in the config.bankingInformation.UPD.accounts
	 * @param currency - optional currency filter for the portfolio statement
	 * @param priceQuality - optional price quality filter ('1' for real-time, '2' for delayed)
	 * @param maxEntries - optional maximum number of entries to retrieve
	 * @returns a portfolio response containing holdings and total value
	 */
	async getPortfolio(
		account: AccountRef,
		currency?: string,
		priceQuality?: '1' | '2',
		maxEntries?: number,
	): Promise<PortfolioResponse> {
		return (await this.startCustomerOrderInteraction(
			new PortfolioInteraction(account, currency, priceQuality, maxEntries),
		)) as PortfolioResponse;
	}

	/**
	 * Continues the portfolio fetching when a TAN is required
	 * @param tanReference The TAN reference provided in the first call's response

	 * @param tan The TAN entered by the user, can be omitted if a decoupled TAN method is used
	 * @returns a portfolio response containing holdings and total value
	 */
	async getPortfolioWithTan(tanReference: string, tan?: string): Promise<PortfolioResponse> {
		return (await this.continueCustomerInteractionWithTan(
			[HKWPD.Id],
			tanReference,
			tan,
		)) as PortfolioResponse;
	}

	/**
	 * Checks if the bank supports fetching credit card statements in general or for the given account number
	 * @param account when the account number is provided, checks if the account supports fetching of statements
	 * @returns true if the bank (and account) supports fetching credit card statements
	 */
	canGetCreditCardStatements(account?: AccountRef): boolean {
		// HKKKU is the standardized successor of DKKKU; some banks (e.g. Postbank) only offer HKKKU
		return account
			? this.config.isAccountTransactionSupported(account, HKKKU.Id) ||
					this.config.isAccountTransactionSupported(account, DKKKU.Id)
			: this.config.isTransactionSupported(HKKKU.Id) ||
					this.config.isTransactionSupported(DKKKU.Id);
	}

	/**
	 * Fetches the credit card statements for the given account number
	 * @param account - the account number to fetch the statements for, must be a credit card account available
	 * in the config.baningInformation.UPD.accounts
	 * @param from - an optional start date of the period to fetch the statements for
	 * @param to - an optional end date of the period to fetch the statements for
	 * @returns an account statements response containing an array of statements
	 */
	async getCreditCardStatements(
		account: AccountRef,
		from?: Date,
		to?: Date,
	): Promise<StatementResponse> {
		// Prefer HKKKU where the bank offers it for this account; DKKKU has no end date
		if (this.config.isAccountTransactionSupported(account, HKKKU.Id)) {
			return (await this.startCustomerOrderInteraction(
				new CreditCardStatementInteractionHKKKU(account, from, to),
			)) as StatementResponse;
		}
		return (await this.startCustomerOrderInteraction(
			new CreditCardStatementInteraction(account, from),
		)) as StatementResponse;
	}

	/**
	 * Continues the credit card statements fetching when a TAN is required
	 * @param tanReference The TAN reference provided in the first call's response
	 * @param tan The TAN entered by the user, can be omitted if a decoupled TAN method is used
	 * @returns a credit card statements response containing an array of statements
	 */
	async getCreditCardStatementsWithTan(
		tanReference: string,
		tan?: string,
	): Promise<StatementResponse> {
		return (await this.continueCustomerInteractionWithTan(
			[HKKKU.Id, DKKKU.Id],
			tanReference,
			tan,
		)) as StatementResponse;
	}

	/**
	 * Checks if the bank supports fetching electronic account statements in general or for the given account number
	 * @param account when the account number is provided, checks if the account supports fetching of electronic statements
	 * @returns true if the bank (and account) supports fetching electronic account statements
	 */
	canGetElectronicStatements(account?: AccountRef): boolean {
		return account
			? this.config.isAccountTransactionSupported(account, HKEKA.Id)
			: this.config.isTransactionSupported(HKEKA.Id);
	}

	/**
	 * Fetches an electronic account statement (Elektronischer Kontoauszug) for the given account number
	 *
	 * This returns the statement document the bank files in the customer's electronic mailbox,
	 * usually a PDF, not a list of transactions. The bank hands out one statement per call and
	 * announces a waiting successor in `nextOffset`; pass that value back in `options.offset` to
	 * fetch the next one. Banks that set `receiptRequired` in their HIEKAS parameters keep
	 * offering a statement until it has been acknowledged with its receipt.
	 *
	 * @param account - the account number to fetch the statement for, must be an account available in the config.bankingInformation.upd.accounts
	 * @param options - optional format, statement number and year, entry limit and offset
	 * @returns a response containing the statement documents and the offset of a waiting successor
	 */
	async getElectronicStatements(
		account: AccountRef,
		options?: ElectronicStatementOptions,
	): Promise<ElectronicStatementResponse> {
		return (await this.startCustomerOrderInteraction(
			new ElectronicStatementInteraction(account, options),
		)) as ElectronicStatementResponse;
	}

	/**
	 * Continues the electronic account statement fetching when a TAN is required
	 * @param tanReference The TAN reference provided in the first call's response
	 * @param tan The TAN entered by the user, can be omitted if a decoupled TAN method is used
	 * @returns a response containing the statement documents
	 */
	async getElectronicStatementsWithTan(
		tanReference: string,
		tan?: string,
	): Promise<ElectronicStatementResponse> {
		return (await this.continueCustomerInteractionWithTan(
			[HKEKA.Id],
			tanReference,
			tan,
		)) as ElectronicStatementResponse;
	}

	/**
	 * Checks if the bank supports SEPA credit transfers in general or from the given account when provided:
	 * HKCCS (HKIPZ for an instant one) in a version this library speaks, a pain.001 format it builds, where the bank requires
	 * Verification of Payee for transfers, readable VoP parameters (HIVPPS), and, where the bank requires
	 * a TAN or VoP for them, a selected TAN method of version 6 or later
	 * @param account when the account number is provided, checks if the account allows transfers and has an IBAN;
	 * an account whose UPD entry does not list the order counts only with UPD usage 1, which leaves it to the bank
	 * @param instant whether to check for SEPA instant credit transfers (HKIPZ) instead
	 * @returns true if the bank (and account) supports SEPA credit transfers
	 */
	canTransfer(account?: AccountRef, instant = false): boolean {
		if (account) {
			// An unknown account is a mistake of the caller, as for the other can... methods
			this.config.getBankAccount(account);
		}

		try {
			this.checkTransferSupport(account, instant);
			return true;
		} catch {
			return false;
		}
	}

	/**
	 * Starts a SEPA credit transfer (HKCCS), executed as soon as possible, or, with
	 * `transfer.instant`, a SEPA instant credit transfer (HKIPZ). Everything below is the same
	 * for both.
	 *
	 * It starts a payment, and its first call can already be final: a bank may execute the
	 * transfer without asking for a confirmation or a TAN. `confirmTransfer()` and
	 * `transferWithTan()` can authorise it while it is pending. The input is checked before
	 * anything is sent: an invalid IBAN, BIC, amount or text throws a `SepaValidationError`, and
	 * nothing is transliterated or shortened.
	 *
	 * Where the bank requires Verification of Payee, it checks the payee's name against the IBAN
	 * first, and the response carries the result in `vop`. Then:
	 * - `requiresVopConfirmation`: the bank waits for a decision. Show `vop` (with `vop.notice`,
	 *   the notice lines of `vop.paymentStatusReport?.groupReasons` and, for a close match,
	 *   `vop.suggestedName`) to the user, then call
	 *   `confirmTransfer(transferId)` to authorise the transfer anyway, or
	 *   `cancelTransfer(transferId)` to drop it. Nothing is confirmed
	 *   automatically, whatever the result.
	 * - `requiresTan`: the payee matched (or the bank requires no check) and the bank asks for
	 *   the TAN; continue with `transferWithTan()`, or drop the transfer with
	 *   `cancelTransfer(transferId)`.
	 * - `success` and neither flag: the bank accepted the transfer.
	 * - `success: false`: the transfer stopped; `bankAnswers` and `failureReason` say why. Anything
	 *   unexpected, such as an unknown result code or a missing VoP ID, ends it this way. With
	 *   `retrySafe` the bank did not execute it. With `outcomeUncertain` the bank may have
	 *   executed it without confirming it (the order went out and its answer got lost, it
	 *   received the order and a later step failed or timed out, it answered 9000, or it
	 *   reported an execution its other answers contradict): check the account, for example
	 *   for the `endToEndId` in the statements, before sending it again.
	 *
	 * While the bank is still checking the payee, the call asks again until the result is
	 * there; `bankAnswers` then holds the answers to every one of these messages.
	 *
	 * Only one transfer can be in progress per client. Every response carries the same
	 * `transferId` and `endToEndId` for it; without an `endToEndId` of the caller's, the
	 * library generates a unique one.
	 *
	 * @param account - the account to transfer from, must be an account available in the config.bankingInformation.upd.bankAccounts with an IBAN
	 * @param transfer - the payee, amount and purpose
	 * @returns the transfer response; a failed exchange with the bank is a response too
	 * @throws SepaValidationError when the transfer data is invalid
	 * @throws Error when a transfer is already in progress or the account cannot transfer
	 */
	async transfer(account: AccountRef, transfer: CreditTransfer): Promise<TransferResponse> {
		if (this.currentTransfer) {
			throw new Error(
				'a transfer is already in progress; continue it or call cancelTransfer() first',
			);
		}

		// The payment as it is now: the caller's objects may change during the login
		const accountRef = typeof account === 'string' ? account : { ...account };
		const payment: CreditTransfer =
			transfer && typeof transfer === 'object'
				? {
						// Read one by one, so that a getter counts like a field
						name: transfer.name,
						iban: transfer.iban,
						bic: transfer.bic,
						amount: transfer.amount,
						purpose: transfer.purpose,
						endToEndId: withEndToEndId(transfer.endToEndId),
						debtorName: transfer.debtorName,
						instant: transfer.instant,
					}
				: transfer;
		const order = new CreditTransferOrder(payment?.instant ? HKIPZ.Id : HKCCS.Id, () =>
			this.prepareTransfer(accountRef, payment),
		);
		const dialog = new Dialog(this.config, false);
		dialog.addCustomerInteraction(new CreditTransferInteraction(order, 'submit'));
		const pending: PendingTransfer = { order, dialog, inFlight: false };
		this.currentTransfer = pending;

		return this.driveTransfer(pending, () => dialog.start());
	}

	/**
	 * Authorises the transfer despite the Verification of Payee result, after the user has seen
	 * `vop` and decided to go ahead. Only callable when the last response had
	 * `requiresVopConfirmation`. The bank may then ask for a TAN (`requiresTan`).
	 *
	 * Authorising a transfer to a payee whose name does not match may mean the money goes to
	 * someone else, and the payer's bank is then not liable for that.
	 * @param transferId the `transferId` of the response the user decided on
	 * @returns the transfer response
	 * @throws Error when that transfer is not the one waiting for a confirmation, or, before
	 * anything is sent and with the transfer still pending, when no TAN method of version 6
	 * or later is selected
	 */
	async confirmTransfer(transferId: string): Promise<TransferResponse> {
		const transfer = this.currentTransfer;

		if (transfer?.inFlight) {
			throw new Error(STEP_IN_FLIGHT);
		}

		if (
			!transfer ||
			transfer.order.transferId !== transferId ||
			transfer.order.status !== 'awaitingConfirmation'
		) {
			throw new Error(
				'no transfer is waiting for a confirmation of its Verification of Payee result',
			);
		}

		// HKVPA, the order and HKTAN go together (DK VoP E.8.1 rule 4): nothing goes out
		// without a TAN method that can send HKTAN
		if (!transfer.order.authorizationOnly && !canSendTanSegment(this.config)) {
			throw new Error(
				'the confirmation needs a TAN method of version 6 or later; select one with selectTanMethod()',
			);
		}

		transfer.order.confirmed = true;

		return this.driveTransfer(transfer, () =>
			transfer.dialog.continueWith(
				transfer.order.authorizationOnly
					? new VopAuthorizationInteraction(transfer.order)
					: new CreditTransferInteraction(transfer.order, 'confirm'),
			),
		);
	}

	/**
	 * Continues the transfer when a TAN is required. With a decoupled TAN method, call it again
	 * while the response still has `requiresTan`, after the user has approved in their app.
	 * @param tanReference The TAN reference provided in the previous response
	 * @param tan The TAN entered by the user, can be omitted if a decoupled TAN method is used
	 * @returns the transfer response
	 * @throws Error, before anything is sent and with the transfer still pending, when the
	 * TAN method the challenge was issued for is no longer selected
	 */
	async transferWithTan(tanReference: string, tan?: string): Promise<TransferResponse> {
		const transfer = this.currentTransfer;

		if (transfer?.inFlight) {
			throw new Error(STEP_IN_FLIGHT);
		}

		if (transfer?.tanReference === undefined) {
			throw new Error('no transfer is waiting for a TAN');
		}

		if (transfer.tanReference !== tanReference) {
			throw new Error(
				'the TAN reference does not belong to the challenge of the transfer in progress',
			);
		}

		// The answer to the challenge, HKVPA included, goes out only with the HKTAN of the
		// method the challenge is for
		if (!canSendTanSegment(this.config) || this.config.tanMethodId !== transfer.tanMethodId) {
			throw new Error(
				'the TAN method of the challenge is no longer selected; select it again with selectTanMethod()',
			);
		}

		if (!this.config.selectedTanMethod?.isDecoupled && !tan) {
			throw new Error('TAN must be provided for non-decoupled TAN methods');
		}

		return this.driveTransfer(transfer, () => transfer.dialog.continue(tanReference, tan));
	}

	/**
	 * Drops the transfer in progress without executing it and ends its dialog. Call it after a
	 * response with `requiresVopConfirmation` or `requiresTan` when the user decides against the
	 * transfer.
	 * @param transferId the `transferId` of the transfer to drop
	 * @returns the dropped transfer: `retrySafe` when the order was not sent yet, or when the
	 * bank confirmed the end of the dialog and nothing it said allows that it executes the
	 * order; otherwise `outcomeUncertain`, for example when an approval in the app may still be
	 * open. Undefined when that transfer is no longer in progress, and nothing is sent then.
	 * @throws Error while a step of the transfer still waits for the bank's answer: that
	 * answer may already have executed it
	 */
	async cancelTransfer(
		transferId: string,
	): Promise<TransferRejected | TransferUncertain | undefined> {
		const transfer = this.currentTransfer;

		if (!transfer || transfer.order.transferId !== transferId) {
			return undefined;
		}

		if (transfer.inFlight) {
			throw new Error(STEP_IN_FLIGHT);
		}

		this.currentTransfer = undefined;
		const { order, dialog } = transfer;
		order.status = 'failed';
		let ended: ClientResponse | undefined;
		let failure: unknown;

		try {
			ended = dialog.hasEnded ? undefined : (await dialog.end()).get(HKEND.Id);
		} catch (error) {
			// Such as an answer that cannot be read: the dialog is over here all the same
			failure = error;
		}

		const details: TransferDetails = {
			...this.transferDetails(order, dialog),
			bankAnswers: ended?.bankAnswers ?? [],
			error: failure === undefined ? ended?.error : toExchangeError(failure),
		};

		if (!order.evidence.paymentSent) {
			return stoppedTransfer(
				details,
				'The transfer was cancelled before it was sent. It was not executed.',
				false,
			);
		}

		// Without the bank's confirmation of the end of the dialog an approval in the app may
		// still be open
		const endRefused =
			ended !== undefined &&
			(!!ended.error ||
				!ended.success ||
				ended.requiresTan ||
				ended.bankAnswers.some((answer) => answer.code >= 9000));

		if (failure !== undefined || endRefused) {
			return stoppedTransfer(
				details,
				'The transfer was cancelled, but the bank did not confirm the end of its dialog, so an approval in the app may still be open. Decline it there, and check the account before sending the transfer again.',
				true,
			);
		}

		// The end of the dialog says nothing about what the bank did before it, such as an
		// approval given in the app in the meantime
		const { reason, uncertain } = order.evidence.giveUp('The transfer was cancelled.');
		return stoppedTransfer(details, reason, uncertain);
	}

	/**
	 * Checks if the bank supports asking for the status of an instant transfer (HKIPS)
	 * @param account when the account number is provided, checks if the account supports it
	 */
	canGetInstantTransferStatus(account?: AccountRef): boolean {
		return account
			? this.config.isAccountTransactionSupported(account, HKIPS.Id)
			: this.config.isTransactionSupported(HKIPS.Id);
	}

	/**
	 * Asks the bank what became of an instant transfer, for example after `outcomeUncertain`.
	 * It only reads. Banks want some time between the order and the question: see
	 * `minWaitSeconds` in the parameters of HKIPS (HIIPSS).
	 * @param account - the account the transfer was sent from
	 * @param orderReference - the `orderReference` of the transfer response
	 * @returns the status response; only the status `rejected` means that the transfer may be
	 * sent again
	 */
	async getInstantTransferStatus(
		account: AccountRef,
		orderReference: string,
	): Promise<InstantTransferStatusResponse> {
		return this.startCustomerOrderInteraction(
			new InstantTransferStatusInteraction(account, orderReference),
		);
	}

	/**
	 * Continues the status request when a TAN is required
	 * @param tanReference The TAN reference provided in the first call's response
	 * @param tan The TAN entered by the user, can be omitted if a decoupled TAN method is used
	 * @returns the status response
	 */
	async getInstantTransferStatusWithTan(
		tanReference: string,
		tan?: string,
	): Promise<InstantTransferStatusResponse> {
		return this.continueCustomerInteractionWithTan([HKIPS.Id], tanReference, tan);
	}

	/**
	 * @param initTanReference the order a PIN/TAN management dialog's initialisation refers
	 * to in its HKTAN (see Dialog.initTanReference)
	 */
	private async startCustomerOrderInteraction(
		interaction: CustomerOrderInteraction,
		initTanReference?: string,
	): Promise<ClientResponse> {
		this.currentDialog = new Dialog(this.config, false);
		this.currentDialog.initTanReference = initTanReference;
		this.currentDialog.addCustomerInteraction(interaction);
		const responses = await this.currentDialog.start();

		const response = responses.get(interaction.segId);
		if (response) {
			return withDialogError(response, responses);
		} else {
			const lastResponse = [...responses.values()].at(-1);
			if (lastResponse) {
				return withDialogError(lastResponse, responses);
			} else {
				throw new Error(
					`No response received for customer interaction with segment ID '${interaction.segId}'`,
				);
			}
		}
	}

	private async continueCustomerInteractionWithTan(
		segIds: string[],
		tanReference: string,
		tan?: string,
	): Promise<ClientResponse> {
		if (!this.currentDialog) {
			throw new Error('no customer dialog was started which can continue');
		}

		const responses = await this.currentDialog.continue(tanReference, tan);

		for (const segId of segIds) {
			const response = responses.get(segId);
			if (response) {
				return withDialogError(response, responses);
			}
		}

		const lastResponse = [...responses.values()].at(-1);
		if (lastResponse) {
			return withDialogError(lastResponse, responses);
		} else {
			throw new Error(
				`No response received for customer interaction with segment IDs '${segIds.join(', ')}'`,
			);
		}
	}

	/**
	 * What canTransfer() checks, from the banking information as it is now
	 * @throws Error naming what does not allow the transfer
	 */
	private checkTransferSupport(account?: AccountRef, instant = false) {
		const segId = instant ? HKIPZ.Id : HKCCS.Id;
		const kind = `SEPA ${instant ? 'instant ' : ''}credit transfers (${segId})`;
		const orderVersion = this.config.getMaxSupportedTransactionVersion(segId);

		if (!orderVersion) {
			throw new Error(`the bank does not support ${kind} in a version this library supports`);
		}

		// With UPD usage 1 the bank decides on a transaction the account does not list
		if (
			account &&
			this.config.bankingInformation.upd?.usage !== UpdUsage.MissingUnknown &&
			!this.config.isAccountTransactionSupported(account, segId)
		) {
			throw new Error(
				`account ${describeAccount(account)} does not allow ${kind} according to the bank's account information (UPD)`,
			);
		}

		if (account && !this.config.getBankAccount(account).iban) {
			throw new Error(`account ${describeAccount(account)} has no IBAN to transfer from`);
		}

		const descriptor = this.selectTransferFormat(instant);

		if (!descriptor) {
			throw new Error(
				'the bank supports none of the pain.001 formats this library builds (pain.001.001.09, pain.001.001.03)',
			);
		}

		const vopParameters = this.getVopParameters(segId);
		const tanRequired = this.config.bankingInformation.bpd?.allowedTransactions.find(
			(t) => t.transId === segId,
		)?.tanRequired;

		// The check and the order go only together with HKTAN (DK VoP specification E.8.1)
		if ((tanRequired || vopParameters) && !canSendTanSegment(this.config)) {
			throw new Error(
				'the bank requires a TAN for transfers, but no TAN method of version 6 or later is selected; select one with selectTanMethod()',
			);
		}

		return { orderVersion, descriptor, vopParameters };
	}

	/**
	 * Builds the order from the banking information as it is at the time of the call: once
	 * when the transfer is created, and again right before it is first sent, after the dialog
	 * initialisation may have brought new parameters
	 */
	private prepareTransfer(account: AccountRef, transfer: CreditTransfer): PreparedTransfer {
		const { orderVersion, descriptor, vopParameters } = this.checkTransferSupport(
			account,
			transfer?.instant,
		);
		const bankAccount = this.config.getBankAccount(account);
		const pain = buildPain001(
			{
				name: transfer.debtorName ?? bankAccount.holder1,
				iban: bankAccount.iban ?? '',
				bic: bankAccount.bic,
			},
			transfer,
			descriptor,
		);

		return {
			account: internationalAccount(this.config, bankAccount),
			pain,
			orderVersion,
			vopParameters,
		};
	}

	private selectTransferFormat(instant: boolean): string | undefined {
		// HIIPZS may list formats of its own, otherwise those of HISPAS apply (C.10.2.9.1)
		const instantFormats = instant
			? this.config.getTransactionParameters<HIIPZSParameter>(HKIPZ.Id)?.supportedSepaFormats
			: undefined;
		return selectPain001Format(
			instantFormats?.some((format) => !!format)
				? instantFormats
				: this.config.getTransactionParameters<HISPASParameter>(HKSPA.Id)?.supportedSepaFormats,
		);
	}

	/**
	 * What the bank's parameters say about Verification of Payee for transfers
	 * @param segId the order's segment, HKCCS or HKIPZ
	 * @returns undefined when the bank does not require it for that order
	 * @throws Error when the bank announces it but its parameters cannot be used
	 */
	private getVopParameters(segId: string): VopParameters | undefined {
		if (!this.config.isTransactionSupported(HKVPP.Id)) {
			return undefined;
		}

		const params = this.config.getTransactionParameters<HIVPPSParameter>(HKVPP.Id);

		// Unreadable parameters must not be taken for "no check required"
		if (!params || !Array.isArray(params.vopRequiredTransactions)) {
			throw new Error(
				'the bank announces Verification of Payee (HKVPP), but its parameters (HIVPPS) could not be read',
			);
		}

		if (!params.vopRequiredTransactions.includes(segId)) {
			return undefined;
		}

		const hkvppVersion = this.config.getMaxSupportedTransactionVersion(HKVPP.Id);
		const hkvpaVersion = this.config.getMaxSupportedTransactionVersion(HKVPA.Id);

		if (!hkvppVersion || !hkvpaVersion) {
			throw new Error(
				'the bank requires Verification of Payee for transfers, but not in a version of HKVPP and HKVPA this library supports',
			);
		}

		const reportFormats = (params.supportedReportFormats ?? '')
			.split(/[;,\s]+/)
			.filter((format) => !!format)
			.slice(0, 99);

		return {
			reportFormats: reportFormats.length ? reportFormats : [VOP_DEFAULT_REPORT_FORMAT],
			noticeStructured: !!params.noticeStructured,
			hkvppVersion,
			hkvpaVersion,
		};
	}

	/**
	 * Runs one step of the given transfer, then asks again for a Verification of Payee
	 * result for as long as the bank is still producing it. The transfer is marked in
	 * flight before anything is sent, so that no other step overlaps this one, and only
	 * this transfer is dropped when it ends.
	 */
	private async driveTransfer(
		transfer: PendingTransfer,
		step: () => Promise<Map<string, ClientResponse>>,
	): Promise<TransferResponse> {
		transfer.inFlight = true;

		try {
			return await this.runTransferStep(transfer, step);
		} finally {
			transfer.inFlight = false;
		}
	}

	private async runTransferStep(
		transfer: PendingTransfer,
		step: () => Promise<Map<string, ClientResponse>>,
	): Promise<TransferResponse> {
		const { order, dialog } = transfer;
		const release = () => {
			if (this.currentTransfer === transfer) {
				this.currentTransfer = undefined;
			}
		};
		let response: TransferResponse | undefined;
		// Any message of the call may update it, the dialog initialisation above all
		const bankingInformation = JSON.stringify(this.config.bankingInformation);
		const withUpdate = (response: TransferResponse): TransferResponse =>
			JSON.stringify(this.config.bankingInformation) === bankingInformation
				? response
				: { ...response, bankingInformationUpdated: true };

		transfer.tanReference = undefined;

		try {
			order.lastResponse = undefined;
			order.failedExchange = undefined;
			await step();
			this.throwFailedExchange(order);
			response = this.toTransferResponse(order, dialog);
			let waitedSeconds = 0;

			while (order.status === 'polling' && response.success) {
				const waitSeconds = Math.max(1, order.waitSeconds ?? VOP_DEFAULT_WAIT_SECONDS);

				if (waitedSeconds + waitSeconds > VOP_TIMEOUT_SECONDS) {
					order.status = 'failed';
					// The bank has the order and may still execute it once its check is done
					const { reason, uncertain } = order.evidence.giveUp(
						`The bank did not deliver the Verification of Payee result within ${VOP_TIMEOUT_SECONDS} seconds.`,
						true,
					);
					response = stoppedTransfer(response, reason, uncertain);
					break;
				}

				waitedSeconds += waitSeconds;
				await this.sleep(waitSeconds * 1000);
				order.lastResponse = undefined;
				await dialog.continueWith(new VopPollInteraction(order));
				this.throwFailedExchange(order);
				// The caller sees what the bank said on every poll of this call
				const earlierAnswers: TransferResponse['bankAnswers'] = response.bankAnswers;
				const next = this.toTransferResponse(order, dialog);
				response = { ...next, bankAnswers: [...earlierAnswers, ...next.bankAnswers] };
			}
		} catch (error) {
			release();

			// The bank accepted the order and only ending the dialog failed: still a success
			if (order.status === 'accepted' && order.lastResponse) {
				return withUpdate(order.lastResponse);
			}

			await this.endQuietly(dialog);
			order.status = 'failed';
			const failure = errorMessage(error);
			const details: TransferDetails = {
				...(response ?? this.transferDetails(order, dialog)),
				error: toExchangeError(error),
			};

			// Once the order went out, a step without an answer may have left it at the bank, and
			// the evidence says what else allows that the bank executes it
			if (order.evidence.paymentSent) {
				const { refused } = order.evidence;
				const { reason } = order.evidence.giveUp(
					refused ?? `The answer of the bank did not arrive (${failure}).`,
					true,
				);
				return withUpdate(
					stoppedTransfer(refused ? { ...details, error: undefined } : details, reason, true),
				);
			}

			// Before the order went out, only a failed exchange is the bank's; anything else is
			// a mistake in how the library is used
			if (!(error instanceof BankCommunicationError)) {
				throw error;
			}

			return withUpdate(
				stoppedTransfer(
					details,
					`The exchange with the bank failed before the transfer was sent (${failure}). The transfer was not executed.`,
					false,
				),
			);
		}

		response = withUpdate(response);

		if (response.success && response.requiresTan) {
			transfer.tanReference = response.tanReference;
			transfer.tanMethodId = this.config.tanMethodId;
		}

		if (order.status === 'accepted') {
			// The dialog has already sent HKEND
			release();
		} else if (!response.success || order.status === 'failed') {
			release();
			await this.endQuietly(dialog);
		}

		return response;
	}

	/**
	 * The response of the transfer interaction, or, when the dialog stopped before the transfer
	 * was sent (a TAN or an error in the dialog initialisation or a step it queued, such as
	 * HKSPA), the response of the interaction it stopped at
	 */
	private toTransferResponse(order: CreditTransferOrder, dialog: Dialog): TransferResponse {
		if (order.lastResponse) {
			return order.lastResponse;
		}

		const segId = dialog.currentInteraction?.segId;
		const response = segId ? dialog.responses.get(segId) : undefined;

		if (!response) {
			throw new Error('No response received for the transfer');
		}

		const details: TransferDetails = { ...this.transferDetails(order, dialog), ...response };

		if (response.requiresTan && response.success && response.tanReference) {
			return acceptedTransfer(details);
		}

		order.status = 'failed';
		return stoppedTransfer(
			details,
			'The dialog stopped before the transfer was sent, see bankAnswers. The transfer was not executed.',
			false,
		);
	}

	/** See TransferOrderInteraction.prepareFailedResponse() */
	private throwFailedExchange(order: CreditTransferOrder): void {
		if (order.failedExchange) {
			throw order.failedExchange;
		}
	}

	/** What a transfer response says about the transfer, without anything the bank answered */
	private transferDetails(order: CreditTransferOrder, dialog: Dialog): TransferDetails {
		return {
			dialogId: dialog.dialogId,
			bankingInformationUpdated: false,
			bankAnswers: [],
			requiresTan: false,
			requiresVopConfirmation: false,
			vop: structuredClone(order.vopResult),
			transferId: order.transferId,
			endToEndId: order.pain.endToEndId,
			orderReference: order.orderReference,
		};
	}

	private async endQuietly(dialog: Dialog): Promise<void> {
		try {
			await dialog.end();
		} catch {
			// The dialog times out at the bank all the same
		}
	}

	private sleep(milliseconds: number): Promise<void> {
		return new Promise((resolve) => setTimeout(resolve, milliseconds));
	}
}

/**
 * A failure in a later message of the same dialog, such as HKSPA after the login, is stored under
 * that message's segment. The caller only gets one response, so it carries the failure: `success`
 * is false, the failed message's bank answers are added to `bankAnswers`, and `error` is its error.
 * A message the bank refused (a 9xxx code) has no `error`; its bank answers say why. A failure of
 * the final HKEND is left out: the order's result is complete and the dialog has ended either way.
 * A message the caller names as optional (HKSPA in `synchronize()`) keeps `success` as it is; its
 * bank answers are still added to `bankAnswers`.
 */
function withDialogError<T extends ClientResponse>(
	response: T,
	responses: Map<string, ClientResponse>,
	optionalSegIds: string[] = [],
): T {
	if (!response.success) {
		return response;
	}

	let result = response;
	for (const [segId, other] of responses) {
		if (segId === HKEND.Id || other.success) {
			continue;
		}

		if (optionalSegIds.includes(segId)) {
			// The caller can see why in the bank answers, but the result stays what it was
			result = { ...result, bankAnswers: [...result.bankAnswers, ...other.bankAnswers] };
			continue;
		}

		return {
			...result,
			success: false,
			bankAnswers: [...result.bankAnswers, ...other.bankAnswers],
			error: other.error,
		};
	}
	return result;
}
