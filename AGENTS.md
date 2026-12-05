# Agent instructions

TypeScript library for the FinTS 3.0 banking protocol (PIN/TAN). The protocol specs are the PDFs in `docs/`.

## Before committing

Run `pnpm exec biome check --fix` (lint + format) on any file you touched. `pnpm run build` also runs Biome, but don't rely on that alone — run it explicitly after resolving merge/rebase conflicts, since hand-edited conflict resolutions are the most common source of leftover lint/format issues that CI (`biome ci`) then catches.

## Adding a capability

A capability is a triple, delivered together:

1. Segment definitions in `src/segments/`, including the `…S` parameter segment (e.g. `HISPAS`), registered in `src/segments/registry.ts` (`registerSegments()` runs from `index.ts`; an unregistered segment decodes as unknown)
2. An interaction in `src/interactions/` that runs the message flow and the TAN challenge
3. A `FinTSClient` method guarded by a `can…()` check

Each segment gets an encode/decode round-trip test.

A DataElement with `maxCount > 1` must be the last element of its DataGroup or segment, because FinTS positions values by order.

## Errors

A response reports what happened with the bank: `success`, the numeric codes in `bankAnswers`, and `error` (`message`, `cause`) when the exchange failed (`BankCommunicationError`) or the answer could not be processed. Interactions throw from `handleResponse`; `handleClientResponse` turns that into a failed response. Throw only for misuse: configuration, call order, unsupported transactions, data that cannot be encoded. Transfers are the exception: a failed exchange that may have left the order at the bank is thrown when the evidence can't say more (README, "Errors").

## Tests

Vitest, files `src/tests/*.test.ts`. Mock the HTTP boundary (`vi.mock('../httpClient.js')`) and keep the protocol logic real. `pnpm test` starts watch mode; use `pnpm run test -- --run` for a single run.

## Scope

FinTS 3.0, PIN/TAN, read-only operations (balances, statements, portfolios, credit cards), except the SEPA credit transfer (HKCCS with Verification of Payee), the only order that can move money: it must keep returning the VoP result to the caller before the transfer can be executed, and fail closed on unexpected answers. Payment transactions are a deliberate write-capability boundary; adding another one changes the README's scope statement explicitly.
