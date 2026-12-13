import { BankCommunicationError } from './bankCommunicationError.js';
import { TanMediaRequirement, TanProcess } from './codes.js';
import type { FinTSConfig } from './config.js';
import { HttpClient } from './httpClient.js';
import {
	type ClientResponse,
	type CustomerInteraction,
	CustomerOrderInteraction,
} from './interactions/customerInteraction.js';
import { EndDialogInteraction } from './interactions/endDialogInteraction.js';
import { InitDialogInteraction } from './interactions/initDialogInteraction.js';
import { CustomerMessage, CustomerOrderMessage, type Message } from './message.js';
import { PARTED, type PartedSegment } from './partedSegment.js';
import { errorMessage } from './responseError.js';
import type { Segment, SegmentWithContinuationMark } from './segment.js';
import { decode } from './segment.js';
import { HKEND } from './segments/HKEND.js';
import { HKTAN, type HKTANSegment } from './segments/HKTAN.js';
import { HNHBK, type HNHBKSegment } from './segments/HNHBK.js';
import { HNHBS, type HNHBSSegment } from './segments/HNHBS.js';
import { getSegmentDefinition } from './segments/registry.js';

/** Return codes from this one on are errors (FinTS: 9xxx). */
const FIRST_ERROR_CODE = 9000;

/** Return codes by which the bank asks for a security approval: TAN needed (0030), decoupled approval pending or required (3955-3957). */
const APPROVAL_REQUEST_CODES = [30, 3955, 3956, 3957];

/** Return codes that end the dialog: dialog ended (0100), whole message rejected (9000), dialog aborted (9800). */
const DIALOG_END_CODES = [100, 9000, 9800];

/** Most follow-up messages requested for one multi-part (3040) response, as a guard against a bank that never stops. */
const MAX_CONTINUATIONS = 100;

/**
 * Whether a message can carry HKTAN for an order: it needs the PIN and a selected TAN
 * method of version 6 or later (PSD2 SCA)
 */
export function canSendTanSegment(config: FinTSConfig): boolean {
	return !!(config.userId && config.pin && (config.selectedTanMethod?.version ?? 0) >= 6);
}

export class Dialog {
	dialogId: string = '0';
	lastMessageNumber = 0;
	interactions: CustomerInteraction[] = [];
	responses: Map<string, ClientResponse> = new Map();
	currentInteractionIndex = 0;
	isInitialized = false;
	hasEnded = false;
	/** Whether the current interaction has held the dialog open for a decision of the caller */
	private awaitingCaller = false;
	httpClient: HttpClient;

	/**
	 * Response segments of a multi-part result received before the bank interrupted the
	 * collection with a request for approval. They belong to the result that follows the
	 * approval and are put back in front of it.
	 */
	private pendingPortions: Segment[] = [];

	/**
	 * The PIN/TAN management order (such as HKTAB) this dialog is opened for. Its
	 * initialisation then refers to that order in its HKTAN instead of to HKIDN, carries
	 * the TAN media name only when one is known, and adds no further orders (FinTS PIN/TAN
	 * chapter B.4.3.1).
	 */
	initTanReference?: string;

	constructor(
		public config: FinTSConfig,
		syncSystemId: boolean = false,
	) {
		if (!this.config) {
			throw new Error('configuration must be provided');
		}

		this.httpClient = this.getHttpClient();
		this.interactions.push(new InitDialogInteraction(this.config, syncSystemId));
		this.interactions.push(new EndDialogInteraction());
		this.interactions.forEach((interaction) => {
			interaction.dialog = this;
		});
	}

	get currentInteraction(): CustomerInteraction {
		return this.interactions[this.currentInteractionIndex];
	}

	async start(): Promise<Map<string, ClientResponse>> {
		if (this.isInitialized) {
			throw new Error('dialog has already been initialized');
		}

		if (this.hasEnded) {
			throw Error('cannot start a dialog that has already ended');
		}

		if (this.lastMessageNumber > 0) {
			throw new Error('dialog start can only be called on a new dialog');
		}

		return this.run(() => this.createCurrentCustomerMessage());
	}

	async continue(tanOrderReference: string, tan?: string): Promise<Map<string, ClientResponse>> {
		if (!tanOrderReference) {
			throw Error('tanOrderReference must be provided to continue a customer order with a TAN');
		}

		if (!this.config.selectedTanMethod?.isDecoupled && !tan) {
			throw Error('TAN must be provided for non-decoupled TAN methods');
		}

		if (this.hasEnded) {
			throw Error('cannot continue a customer order when dialog has already ended');
		}

		if (!this.currentInteraction) {
			throw new Error('there is no running customer interaction in this dialog to continue');
		}

		return this.run(() => this.createCurrentTanMessage(tanOrderReference, tan));
	}

	/**
	 * Continues a dialog that an interaction has held open for a decision of the caller
	 * (see `CustomerInteraction.awaitsCaller`) with a further interaction, sent next in the
	 * same dialog.
	 * @param interaction the interaction to run next
	 * @throws Error, before anything is sent, when the current interaction has not paused
	 * for the caller, such as while it waits for a TAN
	 */
	async continueWith(interaction: CustomerInteraction): Promise<Map<string, ClientResponse>> {
		if (this.hasEnded) {
			throw Error('cannot continue a dialog that has already ended');
		}

		if (!this.isInitialized) {
			throw Error('cannot continue a dialog that has not been initialized');
		}

		// A TAN challenge, for one, is continued with continue() or ended, never skipped
		if (!this.awaitingCaller) {
			throw Error(
				'cannot continue a dialog whose current interaction does not wait for the caller',
			);
		}

		this.addCustomerInteraction(interaction, true);
		this.currentInteractionIndex++;

		return this.run(() => this.createCurrentCustomerMessage());
	}

	/**
	 * Ends the dialog with HKEND, skipping any interactions still queued. A dialog that has
	 * not sent a message yet is only marked as ended.
	 */
	async end(): Promise<Map<string, ClientResponse>> {
		if (this.hasEnded) {
			return this.responses;
		}

		if (this.lastMessageNumber === 0) {
			this.hasEnded = true;
			return this.responses;
		}

		let endIndex = this.interactions.findIndex(
			(interaction) => interaction instanceof EndDialogInteraction,
		);

		if (endIndex < 0) {
			const endInteraction = new EndDialogInteraction();
			endInteraction.dialog = this;
			this.interactions.push(endInteraction);
			endIndex = this.interactions.length - 1;
		}

		this.currentInteractionIndex = endIndex;

		try {
			return await this.run(() => this.createCurrentCustomerMessage());
		} finally {
			this.hasEnded = true;
		}
	}

	addCustomerInteraction(interaction: CustomerInteraction, afterCurrent = false): void {
		if (this.hasEnded) {
			throw Error('cannot queue another customer interaction when dialog has already ended');
		}

		const isCustomerOrder = interaction instanceof CustomerOrderInteraction;

		if (isCustomerOrder && !this.config.isTransactionSupported(interaction.segId)) {
			throw Error(
				`customer order transaction ${interaction.segId} is not supported according to the BPD`,
			);
		}

		interaction.dialog = this;

		if (afterCurrent) {
			this.interactions.splice(this.currentInteractionIndex + 1, 0, interaction);
			return;
		}

		this.interactions.splice(this.interactions.length - 1, 0, interaction);
	}

	/**
	 * Sends the current interaction's message and moves on to the next interaction for as
	 * long as each one succeeds without asking for a TAN or for a decision of the caller.
	 * @param createFirstMessage creates the first message; every further one is the current interaction's
	 */
	private async run(
		createFirstMessage: () => CustomerMessage,
	): Promise<Map<string, ClientResponse>> {
		let createMessage = createFirstMessage;
		let proceed: boolean;

		do {
			const interaction = this.currentInteraction;
			this.awaitingCaller = false;
			const message = createMessage();
			createMessage = () => this.createCurrentCustomerMessage();

			const clientResponse = await this.sendAndHandle(message, interaction);
			this.checkEnded(clientResponse);
			this.dialogId = clientResponse.dialogId;
			this.responses.set(interaction.segId, clientResponse);

			const settled = clientResponse.success && !clientResponse.requiresTan;
			this.awaitingCaller = settled && interaction.awaitsCaller(clientResponse);
			proceed = settled && !this.awaitingCaller;

			if (proceed) {
				this.currentInteractionIndex++;

				if (this.currentInteractionIndex > 0) {
					this.isInitialized = true;
				}
			}
		} while (!this.hasEnded && this.currentInteractionIndex < this.interactions.length && proceed);

		return this.responses;
	}

	/**
	 * Sends a message that has just taken the latest message number, once its interaction
	 * has seen it. A message the interaction refuses is not sent and gives its number back.
	 */
	private async send(message: CustomerMessage, interaction: CustomerInteraction): Promise<Message> {
		try {
			interaction.beforeSend(message);
		} catch (error) {
			this.lastMessageNumber--;
			throw error;
		}

		return this.httpClient.sendMessage(message);
	}

	/**
	 * Sends a message and returns the client response. A failure of the exchange with the bank
	 * (BankCommunicationError) does not throw: it ends the dialog and returns a failed response.
	 */
	private async sendAndHandle(
		message: CustomerMessage,
		interaction: CustomerInteraction,
	): Promise<ClientResponse> {
		try {
			return await this.sendAndProcess(message, interaction);
		} catch (error) {
			if (!(error instanceof BankCommunicationError)) {
				throw error;
			}

			// The state of the dialog at the bank is unknown, so it is not used any more and no
			// HKEND is attempted over a connection that just failed. What was collected so far
			// belongs to a result that will not be complete.
			this.hasEnded = true;
			this.pendingPortions = [];
			const failedResponse: ClientResponse = {
				dialogId: this.dialogId,
				success: false,
				bankingInformationUpdated: false,
				bankAnswers: [],
				requiresTan: false,
				// the original error (e.g. the TimeoutError) is the cause, if there is one
				error: { message: error.message, cause: error.cause ?? error },
			};
			interaction.prepareFailedResponse(failedResponse);
			return failedResponse;
		}
	}

	/**
	 * Sends a message, collects a response the bank spreads over several messages and lets the
	 * interaction turn the result into a client response.
	 */
	private async sendAndProcess(
		message: CustomerMessage,
		interaction: CustomerInteraction,
	): Promise<ClientResponse> {
		const responseMessage = await this.send(message, interaction);
		const decidingMessage = await this.handlePartedMessages(message, responseMessage, interaction);
		const result = decidingMessage ?? responseMessage;
		this.restorePendingPortions(result);

		let clientResponse: ClientResponse;
		try {
			clientResponse = interaction.handleClientResponse(result);
		} catch (error) {
			// An interaction that throws on the answer, such as one that asks for a TAN without
			// HITAN: the dialog is open at the bank, so it is ended with the bank's dialog ID
			await this.endAfterFailure(result);
			throw error;
		}
		if (clientResponse.error) {
			// The bank answered, but the answer could not be processed (e.g. a statement that
			// does not parse). The dialog is healthy and open at the bank, and nobody else
			// will end it.
			await this.endAfterFailure(result);
		}
		return clientResponse;
	}

	/** Best effort: tries to end the dialog at the bank; a failure to do so is ignored, the dialog times out there. */
	private async endAfterFailure(lastResponse: Message): Promise<void> {
		if (this.hasEnded) {
			return;
		}

		this.hasEnded = true;

		const failedInteractionIndex = this.currentInteractionIndex;
		try {
			this.dialogId = lastResponse.findSegment<HNHBKSegment>(HNHBK.Id)?.dialogId ?? this.dialogId;
			const endIndex = this.interactions.findIndex((interaction) => interaction.segId === HKEND.Id);
			if (endIndex < 0) {
				return;
			}
			this.currentInteractionIndex = endIndex;
			await this.httpClient.sendMessage(this.createCurrentCustomerMessage());
		} catch {
			// the dialog will time out at the bank
		} finally {
			// the failed interaction stays the current one, its response is stored under it
			this.currentInteractionIndex = failedInteractionIndex;
		}
	}

	/**
	 * Puts the portions kept across an approval back in front of the result that follows
	 * it. While the bank still asks for approval they are kept; an error discards them,
	 * as the result will not be a complete one.
	 */
	private restorePendingPortions(result: Message): void {
		const interaction = this.currentInteraction;
		if (this.pendingPortions.length === 0 || this.asksForApproval(result)) {
			return;
		}

		if (
			interaction instanceof CustomerOrderInteraction &&
			result.getHighestReturnCode() < FIRST_ERROR_CODE
		) {
			const segId = interaction.responseSegId;
			const first = result.segments.findIndex((segment) => segment.header.segId === segId);
			const trailer = result.segments.findIndex((segment) => segment.header.segId === HNHBS.Id);
			const index = first >= 0 ? first : trailer >= 0 ? trailer : result.segments.length;
			result.segments.splice(index, 0, ...this.pendingPortions);
		}

		this.pendingPortions = [];
	}

	private createCurrentCustomerMessage(): CustomerMessage {
		// First, so that an interaction refusing to build its segments leaves no gap in the
		// message numbers
		const segments = this.currentInteraction.getSegments(this.config);
		this.lastMessageNumber++;

		const isCustomerOrder = this.currentInteraction instanceof CustomerOrderInteraction;
		const message = isCustomerOrder
			? new CustomerOrderMessage(
					this.currentInteraction.segId,
					this.currentInteraction.responseSegId,
					this.dialogId,
					this.lastMessageNumber,
				)
			: new CustomerMessage(this.dialogId, this.lastMessageNumber);

		const tanMethod = this.config.selectedTanMethod;
		const isScaSupported = tanMethod && tanMethod.version >= 6;
		let isTanMethodNeeded = isScaSupported && this.currentInteraction.segId !== HKEND.Id;

		if (isCustomerOrder) {
			const bankTransaction = this.config.bankingInformation.bpd?.allowedTransactions.find(
				(t) => t.transId === this.currentInteraction.segId,
			);

			isTanMethodNeeded =
				isTanMethodNeeded &&
				this.currentInteraction.needsTanSegment(!!bankTransaction?.tanRequired);
		}

		if (this.config.userId && this.config.pin) {
			message.sign(
				this.config.countryCode,
				this.config.bankId,
				this.config.userId,
				this.config.pin,
				this.config.bankingInformation.systemId,
				isScaSupported ? this.config.tanMethodId : undefined,
			);
		}

		segments.forEach((segment) => {
			message.addSegment(segment);
		});

		if (isTanMethodNeeded && canSendTanSegment(this.config)) {
			// The bank ignores the TAN media name in an initialisation for a PIN/TAN management
			// order, so none is made up there
			const managementOrder = isCustomerOrder ? undefined : this.initTanReference;
			const hktan: HKTANSegment = {
				header: { segId: HKTAN.Id, segNr: 0, version: tanMethod?.version ?? 0 },
				tanProcess: TanProcess.Process4,
				segId: managementOrder ?? this.currentInteraction.segId,
				tanMedia: managementOrder ? this.config.tanMediaName : this.getTanMediaName(),
			};

			message.addSegment(hktan);
		}

		return message;
	}

	private createCurrentTanMessage(tanOrderReference: string, tan?: string): CustomerMessage {
		this.lastMessageNumber++;
		const message = new CustomerMessage(this.dialogId, this.lastMessageNumber);

		if (this.config.userId && this.config.pin) {
			message.sign(
				this.config.countryCode,
				this.config.bankId,
				this.config.userId,
				this.config.pin,
				this.config.bankingInformation?.systemId,
				this.config.tanMethodId,
				tan,
			);
		}

		this.currentInteraction.getTanMessageSegments(this.config).forEach((segment) => {
			message.addSegment(segment);
		});

		if (this.config.userId && this.config.pin && this.config.tanMethodId) {
			const hktan: HKTANSegment = {
				header: { segId: HKTAN.Id, segNr: 0, version: this.config.selectedTanMethod?.version ?? 0 },
				tanProcess: this.config.selectedTanMethod?.isDecoupled
					? TanProcess.Status
					: TanProcess.Process2,
				segId: this.currentInteraction.segId,
				orderRef: tanOrderReference,
				nextTan: false,
				tanMedia: this.getTanMediaName(),
			};

			message.addSegment(hktan);
		}
		return message;
	}

	private getTanMediaName(): string | undefined {
		const requirement =
			this.config.selectedTanMethod?.tanMediaRequirement ?? TanMediaRequirement.NotAllowed;

		if (requirement === TanMediaRequirement.NotAllowed) {
			return undefined;
		}

		if (requirement === TanMediaRequirement.Required) {
			return this.config.tanMediaName ?? 'default';
		}

		return this.config.tanMediaName;
	}

	/**
	 * Collects a response that the bank spreads over several messages.
	 *
	 * When the bank cannot fit a response into one message it answers with code 3040 plus
	 * a continuation mark. Repeating the order with that mark yields the next portion —
	 * as a COMPLETE, self-contained response segment, not as a byte-wise continuation of
	 * the previous one. A HICAZ follow-up, for example, repeats the account and the CAMT
	 * descriptor before carrying its own share of the statements.
	 *
	 * Every portion is therefore decoded on its own and all of them are placed into the
	 * response message the caller holds. Combining their payloads needs to know what the
	 * payload means — one MT940 stream continues, a list of CAMT documents is appended —
	 * so that step belongs to the interaction, which does it via `findAllSegments`.
	 *
	 * Returns the follow-up response that interrupted the collection (an error or a
	 * request for approval), if any. It replaces the collected response as the result.
	 */
	private async handlePartedMessages(
		message: CustomerMessage,
		responseMessage: Message,
		interaction: CustomerInteraction,
	): Promise<Message | undefined> {
		// ALL of them, not just the first: one bank message may well carry several
		// response segments. Taking only the first left the rest sitting in the tree as
		// PARTED, where `findAllSegments` cannot see them — lost without a trace.
		const partedSegments = responseMessage.findAllSegments<PartedSegment>(PARTED.Id);

		// The response to a TAN message (decoupled approval, TAN entry) is decoded without
		// placeholders, because that message does not carry the order. If the bank delivers
		// the result of the approved order in parts, the first part sits there as a regular
		// segment and the order is repeated with the continuation mark in a message of its own.
		const continuesAfterTan =
			partedSegments.length === 0 &&
			interaction instanceof CustomerOrderInteraction &&
			!(message instanceof CustomerOrderMessage) &&
			// without a continuation mark in the order segment, repeating it would change nothing
			(getSegmentDefinition(interaction.segId)?.elements.some(
				(element) => element.name === 'continuationMark',
			) ??
				false) &&
			responseMessage.hasReturnCode(3040);

		if (partedSegments.length === 0 && !continuesAfterTan) {
			return undefined;
		}

		// After a TAN message the order is built fresh and already carries its number; in every
		// other case the message was sent once and each repetition needs the next number.
		let requestMessage = message;
		let needsNewNumber = true;
		if (continuesAfterTan) {
			requestMessage = this.createCurrentCustomerMessage();
			needsNewNumber = false;
		}

		// The message the caller holds — every portion has to end up in THIS one, not in
		// the last one we happen to receive.
		const callersMessage = responseMessage;
		const rawPortions = partedSegments.map((segment) => segment.rawData);

		let continuations = 0;

		while (responseMessage.hasReturnCode(3040)) {
			if (++continuations > MAX_CONTINUATIONS) {
				throw new BankCommunicationError(
					`Bank still announces more data (code 3040) after ${MAX_CONTINUATIONS} continuation messages`,
				);
			}

			const answers = responseMessage.getBankAnswers();
			const segmentWithContinuation = requestMessage.segments.find(
				(s) => s.header.segId === interaction.segId,
			) as SegmentWithContinuationMark;
			if (!segmentWithContinuation) {
				throw new BankCommunicationError(
					`Response contains segment with further information, but corresponding segment could not be found or is not specified`,
				);
			}

			const answer = answers.find((a) => a.code === 3040);

			if (!answer || !answer.params || answer.params.length === 0) {
				throw new BankCommunicationError(
					'Expected bank answer to contain continuation mark parameters (code 3040)',
				);
			}

			// Asking again with the same mark would only fetch the same portion again
			if (answer.params[0] === segmentWithContinuation.continuationMark) {
				throw new BankCommunicationError(
					'Bank sent the same continuation mark again instead of the next portion',
				);
			}

			segmentWithContinuation.continuationMark = answer.params[0];
			if (needsNewNumber) {
				this.renumber(requestMessage);
			}
			needsNewNumber = true;
			const nextResponseMessage = await this.send(requestMessage, interaction);

			// A follow-up that is an error or asks for an approval instead of delivering data
			// must not be hidden behind the portions received so far: it decides the result.
			if (this.interruptsContinuation(nextResponseMessage)) {
				if (this.asksForApproval(nextResponseMessage)) {
					// What was collected so far belongs to the result after the approval
					this.pendingPortions.push(
						...(continuesAfterTan
							? callersMessage.segments.filter((s) => s.header.segId === interaction.responseSegId)
							: []),
						...rawPortions.map((raw) => decode(raw)),
					);
				}
				return nextResponseMessage;
			}

			rawPortions.push(
				...nextResponseMessage
					.findAllSegments<PartedSegment>(PARTED.Id)
					.map((segment) => segment.rawData),
			);

			responseMessage = nextResponseMessage;
		}

		// Every PARTED placeholder gives way to the decoded portions, at the position of
		// the first one so the segment order stays intact.
		// When the first part was decoded already (after a TAN message), the others follow it.
		const index = continuesAfterTan
			? this.indexAfterLastSegment(callersMessage, interaction.responseSegId)
			: callersMessage.segments.indexOf(partedSegments[0]);
		const withoutPlaceholders = callersMessage.segments.filter(
			(segment) => segment.header.segId !== PARTED.Id,
		);
		withoutPlaceholders.splice(index, 0, ...rawPortions.map((raw) => this.decodePortion(raw)));
		callersMessage.segments = withoutPlaceholders;
		return undefined;
	}

	private decodePortion(raw: string): Segment {
		try {
			return decode(raw);
		} catch (error) {
			throw new BankCommunicationError(`The bank's answer cannot be read: ${errorMessage(error)}`, {
				cause: error,
			});
		}
	}

	/** A missing HNHBK/HNHBS means a message we built ourselves is broken; that is a bug, not a communication failure. */
	private renumber(message: CustomerMessage): void {
		const hnhbkSegment = message.findSegment<HNHBKSegment>(HNHBK.Id);
		if (!hnhbkSegment) {
			throw new Error('HNHBK segment not found in message');
		}
		const hnhbsSegment = message.findSegment<HNHBSSegment>(HNHBS.Id);
		if (!hnhbsSegment) {
			throw new Error('HNHBS segment not found in message');
		}
		// The message number in the end segment must match the one in the header
		hnhbkSegment.msgNr = ++this.lastMessageNumber;
		hnhbsSegment.msgNr = hnhbkSegment.msgNr;
	}

	/** Position behind the last segment with the given id, or before the closing HNHBS. */
	private indexAfterLastSegment(message: Message, segId: string): number {
		const last = message.segments.map((s) => s.header.segId).lastIndexOf(segId);
		if (last >= 0) {
			return last + 1;
		}
		const trailer = message.segments.findIndex((s) => s.header.segId === HNHBS.Id);
		return trailer >= 0 ? trailer : message.segments.length;
	}

	private interruptsContinuation(response: Message): boolean {
		return response.getHighestReturnCode() >= FIRST_ERROR_CODE || this.asksForApproval(response);
	}

	private asksForApproval(response: Message): boolean {
		return APPROVAL_REQUEST_CODES.some((code) => response.hasReturnCode(code));
	}

	private checkEnded(response: ClientResponse) {
		if (response.bankAnswers.some((answer) => DIALOG_END_CODES.includes(answer.code))) {
			this.hasEnded = true;
		}
	}

	private getHttpClient(): HttpClient {
		return new HttpClient(this.config.bankingUrl, this.config.debugEnabled);
	}
}
