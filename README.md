# Filament Vinnytsia Telegram shop

Node.js >=22. `npm test`, `npm start`.

## Render configuration

Keep existing `GOOGLE_SPREADSHEET_ID` and `TELEGRAM_WEBHOOK_SECRET`.
Google key stays ONLY in `/etc/secrets/google-service-account.json`.
Set `TELEGRAM_BOT_TOKEN` in Render Environment, never in GitHub or chat.
Set `TELEGRAM_OWNER_ID` to the owner's numeric Telegram ID.
Startup checks bot username and configures message + callback_query webhook.
No payment details are configured. Owner checks payment manually.

## Owner workflow

Send `/owner`: New orders, Awaiting payment, Ready to ship. `/order TG-...`
opens any order from the sheet. Confirm creates one sales row per item, using
existing warehouse formulas. Pay advances status; ship requests the actual TTN.
Cancel is available before shipping. Shipped returns require manual reconciliation.
Orders already present in the sheet are parsed conservatively on confirmation:
exact product match and total required. No existing orders are auto-confirmed.

## Persistence and reservations

A:L order columns preserved; M:P hold item JSON, TTN, version and notification
outbox. Orders and sales status are changed in one atomic Sheets batch.
Sales rows use `Зарезервирован`, `Отправлен`, `Отменён`; warehouse formulas and
manual reservations are untouched. Do not duplicate Telegram sales manually.
Do not manually edit Telegram-owned sale rows or order status: inconsistent rows
block the operation for reconciliation. Available stock comes from column O of
`Склад Винница · расчёты` (also displayed in G of `Склад Винница`).
Only the existing sales grid rows 6:506 are allocated, within formula bounds.
If full, operations stop rather than silently bypass stock formulas.

Every mutation obtains a distributed lock by atomically creating a unique sheet
title. The lock also protects overlapping Render deploys. A write timeout or
process crash can leave `Telegram · блокування операції` behind. Never expire or
delete this lock while a service instance may still be working. Recovery: stop
all instances, inspect the affected order and sales rows, reconcile the atomic
operation, delete only the lock sheet, then restart. This deliberately fails
closed instead of risking double reservation.

Notifications use a persistent outbox, retried at startup, every minute while
service runs, and via the owner retry button. Telegram sendMessage has no
idempotency key: a crash after delivery but before acknowledgement can repeat a
notification. Financial/stock transitions themselves are versioned and idempotent.
Free Render services may sleep; pending retries resume on wakeup.

## Verification

`npm test` covers stock, cancellation, shipment, duplicate callbacks, restarts,
notification retries, legacy orders, access controls and ambiguous write locks.
Runtime logs: ORDER_STORAGE_OK, GOOGLE_CATALOG_OK, TELEGRAM_OWNER_MENU_READY.
TELEGRAM_TOKEN_MISSING means the token has not been configured; no token values
are logged. No private-site access bypass tokens are used.
