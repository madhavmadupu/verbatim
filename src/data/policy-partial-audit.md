# PARTIAL AUDIT CHECK PROCEDURE — POL-AUD-02
**SYNTHETIC DEMO DOCUMENT — fictional procedure, for the Verbatim hackathon prototype only.**

## 1. Purpose

A partial audit check verifies a single invoice against its contract and purchase order without a full audit. It is the routine control used for vendor invoices before payment.

## 2. Steps

1. Identify the invoice and its contract ID.
2. Retrieve the contract rate card.
3. Compare every invoice line against the contracted rate.
4. Check for duplicate billing of the same service on the same date.
5. Verify the invoice quotes the correct purchase order.
6. Record each mismatch as an audit finding with the amount in dispute.
7. Route findings to a human for approval before any payment hold or deduction.

## 3. Findings

- Each finding carries a reference ID (format VRB-AUD-YYYY-####).
- A finding is only actionable after human approval.
- Approved findings are logged to the audit trail with the full transcript, the sources cited, and the approver.

## 4. What a partial check does NOT do

- It does not approve payment. Payment approval is a separate step.
- It does not change vendor status. Status changes need a separate human decision.
