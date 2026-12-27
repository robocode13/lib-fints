[![Node.js CI with pnpm](https://github.com/robocode13/lib-fints/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/robocode13/lib-fints/actions/workflows/ci.yml)

# Lib-FinTS

A Typescript/Javascript client library for Online-Banking via the FinTS 3.0 protocol with PIN/TAN, supporting PSD2 and decoupled TAN methods.

## Getting Started

These instructions will show you how to install the library on your local machine and give a quick sample of how to use the library

### Prerequisites

#### Product Registration

In order to communicate with banks via the FinTS protocol you have to register a product ID with the german banking industry (Deutsche Kreditwirtschaft) which you need to pass as part of the configuration to the client:

> In order to fulfill the PSD2 requirements regarding transparency about the software used by customers, the German Banking Industry has established a process for registering FinTS products in order to be able to provide customers with information regarding FinTS usage.
> FinTS product registration is currently offered free of charge by the German Banking Industry.

[ZKA Registration Website](https://www.fints.org/de/hersteller/produktregistrierung)

### Runtime Environment

The library is written in Typescript and compiled to the ES2022 Javascript language standard which means a minimum Node version of 18 is required.

**A note about Browsers:**
In theory the library is compatible with a browser environment, but communicating directly from the front-end with a bank server will, apart from security considerations, most likely fail because of the imposed CORS restrictions from web browsers and the lack of corresponding CORS headers in bank server responses.

### Installing

Installation is straight forward by simply adding the npm package.

```
npm i lib-fints
```

**Dependencies**: The library includes the `fast-xml-parser` package for robust CAMT statement parsing but has no other runtime dependencies.

### Sample Usage

The main public API of this library is the `FinTSClient` class and `FinTSConfig` class. In order to instantiate the client you need to provide a configuration instance. There are basically two ways to initialize a configuration object, one is when you communicate with a bank for the first time and the other when you already have banking information from a prevous session available (more on that later).

If you don't have any previous banking information available you can use the static `forFirstTimeUse()` factory method like this:

```typescript
const config = FinTSConfig.forFirstTimeUse(productId, productVersion, bankUrl, bankId, userId, pin);

const client = new FinTSClient(config);
```

Then you should first make a synchronization call to get banking and account information:

```typescript
let syncResponse = await client.synchronize();
```

you should always check the `success` and `requiresTan` properties of any response object because other data might only be available when `success=true` and `requiresTan=false`.
in any case you can also check the `bankAnswers` array for return messages from the bank which may contain the reasons for a failed request.

If the call is successfull the response will contain a `bankingInformation` object filled with all the relevant information provided by the bank from synchronization:

```typescript
export type BankingInformation = {
  systemId: string;
  bpd?: BPD;
  upd?: UPD;
  bankMessages: BankMessage[];
};
```

The BPD object (_BankParameterDaten_) contains general information (e.g. available TAN methods and allowed transactions) and the UPD object (_UserParameterDaten_) user-specific information which is mainly the list of the user's bank accounts.

Unfortunately with this first synchronization call most banks will likely only return the BPA information but no UPD (accounts) information, which is needed to fetch balances or statements. The reason for this is that you need to specify a TAN method before making the synchronization call, but you can only know which TAN methods are available from the BPA? This is why you need to make a second synchronization call with a TAN method selected from the `availableTanMethodIds`in the BPA, returned from the first synchronization call:

```typescript
// for simplicity, we just select the first available TAN method
client.selectTanMethod(syncResponse.bankingInformation.BPD.availableTanMethodIds[0]);
```

now you can repeat the syncronization call from above and it will return additional data including the UPD with the account information.

Finally you can start fetching balances or statements:

```typescript
// for simplicity, use the first account
const account = syncResponse.bankingInformation.upd.bankAccounts[0];

// Account-specific methods accept either an account number or a BankAccount.
// Pass the account object when multiple accounts share the same number.

// fetch the current balance
const balanceResponse = await client.getAccountBalance(account);

// fetch all available statements
const statementResponse = await client.getAccountStatements(account);

// or fetch portfolio from a securities account
client.getPortfolio(account);
```

These are only the most basic steps needed to retrieve information from the bank. There are still some unanswered questions like "how to handle TANs" or "how to avoid synchronizations every time you start a new session". These are explained in the corresponding sections below.

## More detailed API Description

### Handle TAN challenges from the bank

Most transactions may require authorization with a two step TAN process. As mentioned above in the sample, every response may set the `requiresTan`property to `true` which means that the response does not include the expected transaction data, but some additional TAN related properties. You first need to handle this TAN challenge by asking the user for the TAN and sending it back to the bank to continue the process and retrieve the actual transaction result:

```typescript
// we use the node readline interface later to ask the user for a TAN
const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
});

let response = await client.getAccountStatements(account);

if (!response.success) {
  return;
}

// need to check if a TAN is required to continue the transaction
if (response.requiresTan) {
  // asking the user for the TAN, using the tanChallenge property
  const tan = await rl.question(response.tanChallenge + ': ');
  // continue the transaction by providing the tanReference from the response and the entered TAN
  response = await client.getAccountStatementsWithTan(response.tanReference!, tan);
}
```

The `FinTSClient`contains for every transaction method like `synchronize()` or `getAccountStatements()` a corresponding `...WithTan()` method which needs to be called to continue the transaction with the given `tanReference` returned in the first response. The response object of this second call should now contain all transaction related data, assuming `success=true`.

**Decoupled TAN methods**

The library now also supports decoupled TAN methods where you don't actually have to provide a TAN entered by a user, but the approval is done "decoupled" on another device (e.g. mobile phone via banking app). The procedure explained above is still very similar, `requiresTan` will signal a required approval and you can continue with one of the `...WithTan()` methods where you can ommit the last `tan` parameter.

You could ask the user to confirm that the approval was given and then continue with the call or periodically call the method until it returns the transaction result (`requiresTan=false` and `success=true`). The continuation methods will keep returning `requiresTan=true` as long as the user hasn't approved the transaction.

see also the `decoupled` property on the `TanMethod` object for related parameters given by the bank.

**chipTAN optisch / flicker codes**

For chipTAN methods the bank sends the challenge data for the TAN generator in the HITAN segment. The response exposes it unchanged as `tanChallengeHhdUc` (a string with the HHD 1.3/1.4 start code and data elements), so that a client can render the optical flicker animation; `tanPhoto` only applies to photoTAN banks that put an image container into the same field.

### SEPA credit transfers

> **Pre-release.** Transfers are in the beta `1.8.0-beta.2` and not in the stable release yet. Install them with `npm i lib-fints@beta`. They have run live against four banks only (see the end of this section), so test with a small amount first.

Until transfers were added, this library only read data from the bank. Three methods change that: `transfer()` starts a payment, and its first call can already be final, because a bank may execute the transfer without asking for a confirmation or a TAN; `confirmTransfer()` and `transferWithTan()` can authorise a payment that is pending. All other methods only read, so an application that never calls these three never sends an order that moves money.

A transfer is a single SEPA credit transfer (HKCCS), executed as soon as possible, or, with `instant: true`, a SEPA instant credit transfer (HKIPZ, see [below](#instant-transfers)). Where the bank requires Verification of Payee (VoP) for transfers, as all banks in the euro area must since October 2025, the bank first checks the payee's name against the IBAN, and the application gets the result before the transfer can be executed. The bank may ask for a decision or a TAN in any order, and more than once (a TAN for the login first, a decision after a TAN), so the application asks again after every call for as long as either flag is set:

```typescript
if (!client.canTransfer(account)) {
  return;
}

// saved before the call, so that the transfer can be found even if the call never returns
const endToEndId = 'INVOICE-2026-001';
await savePayment({ endToEndId, status: 'sending' });

let response = await client.transfer(account, {
  name: 'Max Mustermann',
  iban: 'DE02120300000000202051',
  amount: 42.5,
  purpose: 'Invoice 2026-001',
  endToEndId,
});

while (response.success && (response.requiresVopConfirmation || response.requiresTan)) {
  if (response.requiresVopConfirmation) {
    const vop = response.vop!;
    console.log(`Verification of Payee: ${vop.result}`);
    if (vop.suggestedName) {
      console.log(`The payee's bank holds the name ${vop.suggestedName}`);
    }
    // the bank's notices must be shown before the user decides: those of the
    // payment status report start with the result code they are about
    for (const line of vop.paymentStatusReport?.groupReasons ?? []) {
      console.log(line.replace(/^[A-Z]{4} /, ''));
    }
    if (vop.notice) {
      console.log(vop.notice);
    }

    if ((await rl.question('Send the transfer anyway? (yes/no) ')) !== 'yes') {
      const cancelled = await client.cancelTransfer(response.transferId);
      if (!cancelled) {
        return; // cancelled elsewhere already
      }
      response = cancelled;
      break;
    }
    response = await client.confirmTransfer(response.transferId);
  } else {
    // with a decoupled TAN method, the user approves in the app and just presses enter
    const tan = await rl.question(response.tanChallenge + ': ');
    response = await client.transferWithTan(response.tanReference!, tan || undefined);
  }
}

if (response.success) {
  console.log(`The bank accepted the transfer ${response.endToEndId}`);

  if (!response.executionConfirmed) {
    // the bank only acknowledged it (0010), as DKB does after the TAN: don't send it again,
    // but check the account before treating it as paid
  }
} else if (response.retrySafe) {
  // the bank did not execute it: it may be sent again
  console.log(response.failureReason, response.bankAnswers);
} else {
  // outcomeUncertain: the bank may have executed it
  console.log('The bank may have executed the transfer; check the account before sending it again');
}
```

Each call returns a `TransferResponse`:

| Response                                   | Meaning                                                                 | Next call                               |
| ------------------------------------------ | ----------------------------------------------------------------------- | --------------------------------------- |
| `success` and `requiresVopConfirmation`    | The bank has checked the payee and waits for a decision; see `vop`      | `confirmTransfer(transferId)` or `cancelTransfer(transferId)` |
| `success` and `requiresTan`                | The bank asks for the TAN                                               | `transferWithTan()` or `cancelTransfer(transferId)` |
| `success`, neither flag                    | With `executionConfirmed`, the bank reports the transfer as executed (0020, or 3091 with 3076). Without it, the bank only acknowledged the order after the TAN (0010), as DKB does; the execution is unconfirmed | With `executionConfirmed`: -. Without it: don't send it again, and check the account before treating it as paid |
| `success: false` and `retrySafe`           | The transfer stopped and the bank did not execute it: it rejected the order, the order never reached it, or the payee check or the caller ended it; `failureReason` and `bankAnswers` say why | It may be sent again                   |
| `success: false` and `outcomeUncertain`    | The bank may have executed the transfer without confirming it: the order went out and an answer got lost (`error` has the cause); it received the order (0010, 0030, 3070), holds it for an approval or waived the checks (3091 with 3076), and a later step failed or timed out; or it answered 9000, reported a duplicate (9390) or an authorisation of an order that may have been executed already (9210); or it reported an execution its other answers contradict | Check the account before sending it again |

`TransferResponse` is a union of `TransferAccepted` (`success`), `TransferRejected` (`retrySafe`) and `TransferUncertain` (`outcomeUncertain`), so TypeScript makes a caller narrow it before reading how a transfer ended. A failure is safe to send again only with `retrySafe`; anything else means not without checking the account.

The transfer is done only when `success` is true and neither `requiresTan` nor `requiresVopConfirmation` is.

The result in `vop`:

| `vop.result`    | Code | Meaning                                                                                  |
| --------------- | ---- | ---------------------------------------------------------------------------------------- |
| `match`         | RCVC | The name matches the account                                                             |
| `closeMatch`    | RVMC | The name almost matches; `suggestedName` is the name the payee's bank holds              |
| `noMatch`       | RVNM | The name does not match                                                                  |
| `notApplicable` | RVNA | The check was not possible, for example because the payee's bank does not take part     |

`vop.notice` is the bank's explanation of what authorising a transfer despite a deviation means; the DK specification requires showing it before the user decides. Authorising anyway may send the money to someone else, and the payer's bank is then not liable for that. A bank that sends a payment status report (pain.002) may put its notices into the report instead, as the lines of `vop.paymentStatusReport.groupReasons`, each starting with the result code it is about; show them as well.

Things to know before using it:

- **Nothing is confirmed automatically.** The library never calls `confirmTransfer()` itself. For a match, banks usually ask for the TAN straight away; a bank that still asks for a confirmation of a match may be confirmed by the application without asking the user again. Every other result needs the user's decision.
- **The first call can be final.** A bank may execute the transfer without a confirmation and without a TAN, for example after a match when it requires no strong authentication (codes 3091 and 3076). Call `transfer()` only once the user has decided to send the money.
- **Input is checked, never changed.** `transfer()` throws a `SepaValidationError` naming the `field` before anything is sent (its message never repeats the value, so that it can be logged): the IBAN (its characters, the length for its country and the check digits), the BIC, the amount (positive, at most two decimal places, at most 999,999,999.99 EUR), the lengths and the allowed characters. Nothing is transliterated or shortened.
- **Unexpected answers stop the transfer.** An unknown result code, a missing VoP ID, a payment status report that is about another order or contradicts itself, a TAN challenge without its reference, or another answer the library does not expect ends the transfer with `success: false` and the bank answers, instead of guessing.
- **The order goes to the bank once.** The only time it is sent again is with the confirmation of a payee check result (HKVPA with the order, as the DK specification has it), once, and only while the bank holds nothing of the first one that it could execute. Whatever else would send it again ends the transfer with `outcomeUncertain` instead.
- **A decision holds for its result only.** When the bank sends a different payee check result after the user decided on one, with a TAN or a confirmation, the transfer ends instead of asking again: unexecuted where the bank holds nothing it could execute, otherwise with `outcomeUncertain`. Changing the `vop` of a response changes nothing.
- **A TAN goes out with the TAN method of its challenge.** `confirmTransfer()` and `transferWithTan()` throw without sending anything when no TAN method of version 6 or later is selected, or, for a TAN, when it is not the method the challenge was issued for; the transfer stays pending, so select the method again and repeat the call.
- **A lost answer leaves the outcome open.** If, for example, the connection fails while the order is at the bank, the bank may have executed it. When the order has gone out and an answer gets lost or can't be read, the response has `outcomeUncertain`, the answers so far and the cause in `error`; a failure before the order went out is a failed response with `retrySafe`. Nothing that happens with the bank is thrown. Check the account before sending an uncertain transfer again: sending it again is a new payment, even with the same `endToEndId`, and nothing stops the bank from executing both. Protecting against sending it twice is up to the application.
- **Every transfer has an `endToEndId`.** Without one of the caller's, the library generates a unique one (32 hexadecimal digits). Every response returns it, so that the transfer can be looked up in the statements (see below).
- **One transfer at a time.** A client handles one transfer at a time, in its own dialog, which stays open while the client waits for the decision or the TAN. Banks end idle dialogs after some minutes. Every response carries the `transferId` of its transfer; `confirmTransfer()` and `cancelTransfer()` take it, and `transferWithTan()` takes only the `tanReference` of the challenge outstanding, so that a late decision cannot act on another transfer. A call made while the previous one still waits for the bank throws without sending anything.
- **Cancelling ends the dialog.** `cancelTransfer()` resolves with the transfer's response: `retrySafe` when the order was not sent yet, or when the bank confirmed the end of the dialog and nothing it said allows that it executes the order; otherwise `outcomeUncertain`, for example when an approval in the app may still be open.
- **Synchronize once after upgrading.** A `bankingInformation` saved by an earlier release of this library lacks the bank's Verification of Payee parameters (HIVPPS), and `canTransfer()` stays false without them. `synchronize()` then asks the bank for its whole BPD again, keeping the system ID; persist the updated `bankingInformation` afterwards.
- **Asynchronous checks are polled for up to 60 seconds.** Some banks deliver the VoP result only after a while; `transfer()` waits as long as the bank says before asking again, and stops the transfer with `outcomeUncertain` when it would have to wait more than 60 seconds in total, since the bank has the order and may still execute it.

#### Instant transfers

With `instant: true` the transfer goes out as a SEPA instant credit transfer (HKIPZ). Everything else is the same: the payee check, the confirmation, the TAN and the responses. Check the account for it first, because not every bank offers it through FinTS:

```typescript
const instant = client.canTransfer(account, true);
let response = await client.transfer(account, { name, iban, amount, instant });
```

- **It is never turned into a regular transfer.** When the payee's bank can't be reached instantly, the order fails. Letting the bank fall back to a regular transfer (HKIPZ version 2) is not supported.
- **An unclear end is `outcomeUncertain`.** When the bank reports the order as failed (3001), or asks to query its status (3045) or to check the account (3046), next to an execution, the transfer does not count as executed.

A bank may answer only that it is executing the transfer, as an Atruvia bank did in all three live runs, although the money arrived: the response has `outcomeUncertain` then, and `orderReference` holds the bank's reference of the order. Ask for its status with that:

```typescript
if (!response.success && response.orderReference && client.canGetInstantTransferStatus(account)) {
  const { minWaitSeconds = 0 } =
    client.config.getTransactionParameters<HIIPSSParameter>('HKIPS') ?? {};
  await new Promise((resolve) => setTimeout(resolve, minWaitSeconds * 1000));
  // like every other call it may ask for a TAN: getInstantTransferStatusWithTan()
  const { status } = await client.getInstantTransferStatus(account, response.orderReference);
}
```

| `status`    | Meaning                                                                                   |
| ----------- | ----------------------------------------------------------------------------------------- |
| `executed`  | The money is available to the payee                                                       |
| `rejected`  | One of the banks rejected the transfer, or it failed: it may be sent again                |
| `pending`   | The bank is still processing it: ask again later                                          |
| `unknown`   | The bank gave no status, or one that says neither: check the account before sending again |

#### Finding a transfer whose outcome is uncertain

After `outcomeUncertain`, look for the transfer's `endToEndId` in the account's statements before deciding to send it again:

```typescript
const today = new Date();
let statements = await client.getAccountStatements(account, today, today);
while (statements.success && statements.requiresTan) {
  const tan = await rl.question(statements.tanChallenge + ': ');
  statements = await client.getAccountStatementsWithTan(statements.tanReference!, tan || undefined);
}
const booked = statements.success
  ? statements.statements
      .flatMap((statement) => statement.transactions)
      .find((transaction) => transaction.e2eReference === endToEndId)
  : undefined;
```

What to keep in mind:

- **Save your own reference before calling `transfer()`.** If the process stops during the call, the response with the generated `endToEndId` is lost, so give the transfer an `endToEndId` of your own and store it first, as in the example above.
- **Not finding it proves nothing.** Some banks don't show the end-to-end reference on the payer's side, and a transfer may show only once the bank has booked it, which can take until the next business day. Look for the amount, the payee's IBAN and the date as well, and ask the user to check the account in the bank's app when in doubt.
- **Finding it settles it.** A booking with the transfer's `endToEndId` is the transfer; don't send it again.

The transfer flow has run live against four banks, at DKB and Renault Bank direkt also with larger amounts:

- **A Sparkasse:** a transfer between two accounts of the same holder at the same Sparkasse. The bank accepted the check in front of the order (HKVPP, HKCCS, HKTAN) and executed the transfer right away, without a TAN and without a payee check result (`vop.result` is `notApplicable`).
- **A Volksbank (Atruvia), with a decoupled TAN method:** a transfer to the payer's own account and one to another payee, both with a matching name. In both, the bank delivered the match on the first poll and waited for a decision on it (`requiresVopConfirmation`), and `confirmTransfer()` (HKVPA, HKCCS, HKTAN) executed the transfer: without a TAN for the own account, after the approval in the app for the other payee.
- **The same Volksbank, instant (HKIPZ):** within the bank, a transfer with a close match, confirmed and sent without a TAN, and one with a match, approved in the app; to another bank (N26), one with a match, sent without a TAN. It answered each only as being in execution (0010) with a reference in HIIPZ, so the response had `outcomeUncertain`; the status request (HKIPS) then returned `executed`. A transfer to N26 with a wrong name came back as `noMatch`, and `cancelTransfer()` ended it with `retrySafe`.
- **DKB, with a decoupled TAN method:** transfers between the payer's own checking and savings accounts, in both directions, with a matching name. After the approval in the app the bank only acknowledged the order (0010), so `executionConfirmed` is `false`; it executed the transfers.
- **Renault Bank direkt, with a decoupled TAN method:** the payee check gave no result (`vop.result` is `notApplicable`, with the reason `AG03`) and the bank waited for a decision on it (`requiresVopConfirmation`); after `confirmTransfer()` and the approval in the app it reported the transfer as executed (0020).

No live run has seen a rejected transfer, a TAN entered by hand or a bank that is still waiting for the approval in the app. The rest of the behaviour of individual banks comes from the DK specification and from what other FinTS libraries report, and it is tested against mocked bank answers. Reports from other banks are welcome.

The pain.001 builder (`buildPain001()`) and the pain.002 parser (`parsePain002()`) are exported for applications that need them on their own.

### Starting a session from saved banking information

As mentioned earlier there is a second way to initialize the `FinTSClient` with a `FinTSConfig` when you already performed a synchronization in a previous session and this is by providing the `bankingInformation` object received from previous uses. This `bankingInformation` object, which contains the general bank (BPD) and accounts information (UPD), should be persisted after a session and reloaded in the next session.
This not only saves you from making the same synchronization requests every time before making a transaction, but the sychronization will also assign a `systemId` (a property in `bankingInformation`) to your client which should stay the same once assigned.

```typescript
const config = FinTSConfig.fromBankingInformation(
  productId,
  productVersion,
  bankingInformation,
  userId,
  pin,
  tanMethodId,
  tanMediaName // when also needed (see below)
);
const client = new FinTSClient(config);
```

You should also set the TAN method to use, by using the optional `tanMethodId` and `tanMediaName` parameters or calling `client.selectTanMethod()` before making the first transaction.

#### Tan Media

It might be the case that you have more than one active TAN media available (like multiple mobile phones) and the bank requires you to also specify which TAN media to use.
You can find out if this is the case by inspecting the `TanMethod` object in the BPD.
You can get a list of all available TAN methods from the `config.availableTanMethods` property or if you already selected a TAN method with `config.selectedTanMethod`.

```typescript
export type TanMethod = {
  id: number;
  name: string;
  version: number;
  activeTanMediaCount: number;
  activeTanMedia: string[];
  tanMediaRequirement: TanMediaRequirement;
};
```

The `TanMethod` object contains a property `tanMediaRequirement` and if this is set to `TanMediaRequirement.Required`, you also need to select a TAN media, either by providing the name in the configuration factory method `FinTSConfig.fromBankingInformation()` or by using `client.selectTanMedia()`.

The property `activeTanMedia` contains a list of the TAN media names you can use for selection.

That list comes with a synchronization. To fetch it on its own, call `client.getTanMedia()`, which returns the names of the active TAN media in `tanMediaList`; `client.canGetTanMedia()` tells whether the bank supports that. Getting the names before choosing one may look circular, but `getTanMedia()` works before any TAN media is selected, because its dialog doesn't need a media name. It needs the BPD from a first synchronization, so the sequence is:

1. `client.synchronize()`, with no TAN method selected that requires a TAN media
2. `client.selectTanMethod(tanMethodId)`
3. `client.getTanMedia()`
4. `client.selectTanMedia(name)`, with one of the names in `tanMediaList`
5. `client.synchronize()` again, or the first transaction

#### Banking Information may be updated any time

The `bankingInformation` is primarily obtained through the `synchronize()` calls as demonstrated above. However, it is possible that the banking information may have changed since the last synchronization call. To address this, the BPD and UPD are versioned, and with every transaction made, not just synchronizations, the currently used versions are provided to the bank. If any changes have occurred, the bank will send back new versions of the BPD and UPD respectively. This process is managed by the client, but it is essential to check the `bankingInformationUpdated` property, which is available in every response. This property indicates if there have been any changes, and it is important to persist the new version for future sessions. The most up-to-date version of the `bankingInformation` object can always be retrieved using `config.bankingInformation`.

### Statements as the bank sent them

Besides the parsed `statements`, a statement response carries `rawDocuments`: the documents exactly as the bank sent them. For CAMT that is one XML document per booking day (already decoded to a string), for MT940 the whole stream as one document. Each entry has the decoded `content` and the exact `bytes` of the bank, before any decoding, for archiving and hashing. For MT940 the stream the bank spread over several segments is joined into one document, so its bytes are the concatenation. Use them to run your own parser, to archive the original, or to treat downloaded and uploaded statements alike.

```typescript
const response = await client.getAccountStatements(account, from, to);
for (const document of response.rawDocuments ?? []) {
  // document.format is 'camt' or 'mt940', document.content the decoded text,
  // document.bytes (Uint8Array) the bank's bytes
  archive(document.format, document.bytes);
}
```

If the built-in parser cannot process a statement, the response has `success: false` and an `error` (`message`, and the original error as `cause`) and `statements` is empty. `rawDocuments` is still there, so the original can be archived or parsed by your own code. Always check `response.success`.

### Errors

What goes wrong with the bank comes back as a response, never as an exception: check `response.success`. If the bank answered with a problem, see `response.bankAnswers`. If the exchange itself failed (network error, timeout, a failing HTTP status, an unreadable or protocol-breaking answer) or the answer could not be processed (for example a statement that does not parse), `success` is `false` and `response.error` has a `message` and the original error as `cause` (for a failure of the exchange the underlying error, such as the `TimeoutError`; for a protocol problem without one, the `BankCommunicationError` itself). The response's `statements` and `rawDocuments` are empty lists if nothing was received. This also applies when a later message of the same dialog fails or is refused by the bank before or during the order, such as HKSPA after the login or a failed TAN continuation: the call's response then has `success: false`, that message's bank answers added to `bankAnswers` and its `error` if it has one, and keeps what was received. A dialog that failed this way is ended; start a new one for the next call. A failure of the final HKEND does not change the result; the dialog has ended either way. The same goes for HKSPA in `synchronize()`: it only adds the SEPA data of the accounts, and some banks (ING) refuse it in the first synchronization, so `success` stays `true` and the refusal is in `bankAnswers`.

For transfers, a failed response also says whether the bank may have executed the order: `outcomeUncertain` once the order went out, `retrySafe` when it did not execute it (see "SEPA credit transfers" above).

Mistakes in how the library is used are thrown: missing or invalid configuration, calls in the wrong order (for example continuing a dialog that has ended), an unsupported transaction or account, and invalid data that cannot be encoded.

### Debugging

If you need to debug issues and the `response.bankAnswers` don't provide enough information, you can enable debugging of messages with:

```typescript
config.debugEnabled = true;
```

This will print out all sent messages and received responses to the console in a structured format. The PIN, the TAN and the documents of a transfer (the pain.001 order and the bank's pain.002 report) are shown as `***`. Everything else, such as IBANs, balances and bookings, is shown, and so is the whole text of a response the library can't decode, so don't enable debugging where logs are kept or shared.

### The banking URL

Every dialog sends the PIN to the banking URL. The library keeps the URL you configured. The bank lists its own addresses in its answer (`HIKOM`), and the library ignores them unless you set `config.followBankEndpoint = true` before the first dialog. It then uses the first entry for HTTPS (service type 3) and adds `https://` if the entry has no scheme. Entries for T-Online or TCP/IP are never used.

If you saved banking information from an older version (1.6.0 or earlier), its `bpd.url` may hold an address from the bank's answer. Set `bpd.url` to the URL you want before you start a session from it.

### Timeout for requests to the bank

By default a request waits for the bank's answer as long as the connection lasts. To give up on a bank that doesn't answer, set a timeout in milliseconds; it applies to every request of every client:

```typescript
import { HttpClient } from 'lib-fints';

HttpClient.timeoutMs = 30_000;
```

A request that takes longer is aborted. Like every other communication failure it is reported as a response with `success: false` and an `error`, whose `cause` is the `TimeoutError`.

### Redirects

A request is not sent on to where the bank's server redirects it. Every message carries the PIN, and a 307 or 308 redirect would send it again, to the new address, while the bank may already have processed the message. Configure the bank URL that answers directly, with `https`: a URL that redirects (for example from `http` to `https`) fails with `Request failed with status code 3xx`.

## Supported Transactions

The following table shows all transactions supported by the FinTSClient interface:

| Transaction                | Method                                                               | Description                                                                     | FinTS Segment(s)           | TAN Support | Account-Specific |
| -------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------- | -------------------------- | ----------- | ---------------- |
| **Synchronization**        | `synchronize()`                                                      | Synchronizes bank and account information, updating config.bankingInformation   | HKIDN, HKVVB, HKSYN, HKTAB | ✓           | ❌               |
| **Account Balance**        | `getAccountBalance(account: AccountRef)`                              | Fetches the current balance for a specific account                              | HKSAL                      | ✓           | ✓                |
| **Account Statements**     | `getAccountStatements(account: AccountRef, from?, to?)`               | Fetches account transactions/statements for a date range (MT940 or CAMT format) | HKKAZ, HKCAZ               | ✓           | ✓                |
| **Portfolio**              | `getPortfolio(account: AccountRef, currency?, priceQuality?, maxEntries?)` | Fetches securities portfolio information for depot accounts                  | HKWPD                      | ✓           | ✓                |
| **Credit Card Statements** | `getCreditCardStatements(account: AccountRef, from?, to?)`            | Fetches credit card statements for credit card accounts                         | HKKKU, DKKKU               | ✓           | ✓                |
| **Electronic Statements**  | `getElectronicStatements(account: AccountRef, options?)`              | Fetches the statement document from the electronic mailbox, usually a PDF       | HKEKA                      | ✓           | ✓                |
| **SEPA Credit Transfer**   | `transfer(account: AccountRef, transfer: CreditTransfer)`             | Pre-release (`lib-fints@beta`): sends a SEPA credit transfer, executed as soon as possible or, with `instant`, as an instant one, with Verification of Payee where the bank requires it (see [SEPA credit transfers](#sepa-credit-transfers)) | HKCCS, HKIPZ, HKVPP, HKVPA | ✓           | ✓                |
| **Instant Transfer Status** | `getInstantTransferStatus(account: AccountRef, orderReference)`      | Asks what became of an instant transfer (see [Instant transfers](#instant-transfers)) | HKIPS                      | ✓           | ✓                |
| **TAN Method Selection**   | `selectTanMethod(tanMethodId)`                                       | Selects a TAN method by ID from available methods                               | -                          | ❌          | ❌               |
| **TAN Media Selection**    | `selectTanMedia(tanMediaName)`                                       | Selects a specific TAN media device by name                                     | -                          | ❌          | ❌               |

### Transaction Support Checking

For each account-specific transaction, the client provides corresponding `can*` methods to check if the bank or specific account supports the transaction:

| Support Check Method                         | Purpose                                                         |
| -------------------------------------------- | --------------------------------------------------------------- |
| `canGetAccountBalance(account?: AccountRef)`       | Checks if account balance fetching is supported                 |
| `canGetAccountStatements(account?: AccountRef)`    | Checks if account statements fetching is supported (MT940/CAMT) |
| `canGetPortfolio(account?: AccountRef)`            | Checks if portfolio information fetching is supported           |
| `canGetCreditCardStatements(account?: AccountRef)` | Checks if credit card statements fetching is supported          |
| `canGetElectronicStatements(account?: AccountRef)` | Checks if electronic account statements fetching is supported   |
| `canTransfer(account?: AccountRef, instant?)`      | Checks if (instant) SEPA credit transfers are supported         |
| `canGetInstantTransferStatus(account?: AccountRef)` | Checks if asking for the status of an instant transfer is supported |

### Transaction Parameters

The configuration object provides methods to access transaction-specific parameters and capabilities provided by the bank:

#### `config.getTransactionParameters<T>(transId: string): T | undefined`

Returns the bank-specific parameters for a transaction type, if available. These parameters contain transaction limits, supported formats, and other bank-specific constraints.

```typescript
// Get parameters for account statements (MT940)
const mt940Params = config.getTransactionParameters<HIKAZSParameter>('HKKAZ');

// Get parameters for account statements (CAMT)  
const camtParams = config.getTransactionParameters<HICAZSParameter>('HKCAZ');

// Get parameters for SEPA transactions
const sepaParams = config.getTransactionParameters<HISPASParameter>('HKSPA');
```

#### `config.isTransactionSupported(transId: string): boolean`

Checks whether a specific transaction type is supported by the bank.

```typescript
if (config.isTransactionSupported('HKWPD')) {
  console.log('Bank supports portfolio requests');
}
```

#### `config.isAccountTransactionSupported(account: AccountRef, transId: string): boolean`

Checks whether a specific transaction type is supported for a particular account.

```typescript
if (config.isAccountTransactionSupported(account, 'HKWPD')) {
  console.log('Account supports portfolio requests');
}
```

**Note**: Transaction IDs correspond to the FinTS segment names (e.g., 'HKKAZ' for account statements, 'HKWPD' for portfolio, 'HKSAL' for balance).

### TAN Continuation Methods

Every transaction that supports TAN authentication has a corresponding `*WithTan` method for continuing the transaction after TAN entry:

- `synchronizeWithTan(tanReference, tan?)`
- `getAccountBalanceWithTan(tanReference, tan?)`
- `getAccountStatementsWithTan(tanReference, tan?)`
- `getPortfolioWithTan(tanReference, tan?)`
- `getCreditCardStatementsWithTan(tanReference, tan?)`
- `transferWithTan(tanReference, tan?)`
- `getInstantTransferStatusWithTan(tanReference, tan?)`

The `tan` parameter can be omitted when using decoupled TAN methods.

A transfer can also stop for the user's decision on the Verification of Payee result, before any TAN; `confirmTransfer(transferId)` and `cancelTransfer(transferId)` continue it from there (see [SEPA credit transfers](#sepa-credit-transfers)).

## Limitations

- Only FinTS 3.0 is supported (older versions may not work)
- Only PIN/TAN security is supported (including decoupled TAN methods)
- The only payment (in the beta `1.8.0-beta.1` and later, see [SEPA credit transfers](#sepa-credit-transfers)) is a single SEPA credit transfer executed as soon as possible, regular (HKCCS) or instant (HKIPZ); batch transfers (HKCCM), scheduled transfers (HKCSE), standing orders and direct debits are not supported yet

Implementing further transactions should be straight forward and contributions are highly appreciated

### Successfully tested with the following banks

- comdirect
- DKB
- ING-DiBa
- Renault Bank Direkt

## Built With

- [Typescript](https://www.typescriptlang.org/) - Programming Language
- [fast-xml-parser](https://github.com/NaturalIntelligence/fast-xml-parser) - XML parsing for CAMT statements and pain.002 payment status reports
- [Vitest](https://vitest.dev/) - Testing Framework
- [pnpm](https://pnpm.io/) - Package manager

## Contributing

Feel free to create an issue if you want to report a bug.

If you tested this library with some other bank it would be great to hear from you and update the information on this page

As this is a free-time project, a lot of things are still remaining which could be added to this library, especially other kinds of transactions. If you want to contribute with pull-requests this would be highly appreciated

## License

This project is licensed under the LGPL-2.1-or-later License - see the [LICENSE](LICENSE) file for details

## References

- [Product Registration](https://www.hbci-zka.de/register/prod_register.htm)
- [FinTS 3.0 Specification](https://www.hbci-zka.de/spec/3_0.htm)
