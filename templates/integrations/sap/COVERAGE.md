# SAP S/4HANA coverage

Audited against the SAP S/4HANA Cloud OData services in
[veryfront-issue-inbox#5556](https://github.com/veryfront/veryfront-issue-inbox/issues/5556).
Service paths, entity sets and navigation properties are taken from SAP's own
generated `@sap/cloud-sdk-vdm-*` packages, which are built from the service
metadata.

Every service below needs its own communication arrangement in the customer
tenant. A tool whose service is not enabled answers 403; nothing else breaks.

## Shipped

| Service | Tools |
| --- | --- |
| `API_SUPPLIERINVOICE_PROCESS_SRV` | list/get supplier invoices, purchase order references, G/L account items, account assignments, tax items, withholding taxes, release (write) |
| `API_BUSINESS_PARTNER` | list/get business partners, suppliers, customers |
| `API_PURCHASEORDER_PROCESS_SRV` | list/get purchase orders, list purchase order items |
| `API_SALES_ORDER_SRV` | list/get sales orders, list sales order items |
| `API_PRODUCT_SRV` | list/get products |
| `API_MATERIAL_STOCK_SRV` | list stock quantities by plant (`A_MatlStkInAcctMod`, the entity that carries `Plant` and the quantity; the `A_MaterialStock` header holds only the material and its base unit) |
| `API_OPLACCTGDOCITEMCUBE_SRV` | list accounting document items |

Every read takes `$filter`, `$select`, `$expand`, `$top`, `$skip`, `$orderby`
and `$inlinecount` (single-entity reads take `$select`, `$expand` and
`$format`), so one call returns the fields and linked records the agent needs.

Releasing a blocked supplier invoice remains the only write. It is
payment-adjacent and not reversible by the agent; the kind gating that governs
it is [#5528](https://github.com/veryfront/veryfront-issue-inbox/issues/5528).

## Not planned here

| Gap | Reason |
| --- | --- |
| Create, update and reverse supplier invoices | Writes. This pass adds reads only; posting and reversal are the write and destructive kinds of #5528 and need their own approval policy. |
| Business partner, purchase order, sales order and product writes | Same. Bank-detail changes are destructive and need the gating in #5528 before they ship. |
| Purchase requisitions, contracts, scheduling agreements, supplier quotations | Medium and low priority, and every useful operation on them is an approve/reject/release action, which is a gated write. |
| Sales quotations, sales contracts, credit and debit memo requests | Medium priority, and their approval actions are gated writes. |
| Billing documents (including `GetPDF`) | Medium priority; the PDF function import returns binary content and needs its own response contract. |
| Inbound and outbound deliveries, material documents | Goods issue, goods receipt and cancellation are destructive; the read half alone does not answer a shipping question. |
| Cost centers, profit centers, banks, fixed assets, maintenance orders | Medium and low priority master data; no agent use case asks for them yet. |
| Journal entry posting and G/L line items | High priority, but no service path was verified. It needs a documented service before a tool can be written. |
| `$metadata` and the service document | Medium priority. Field discovery over a service the agent already has typed tools for is a separate concern from this pass. |
| `$batch` | Medium priority, and a batch request can carry writes, so it cannot ship as a read tool. |
| Payment runs, payment advice, bank statement posting | The `payment` kind of #5528, off by default and approved with the amount shown. |

Reopening any row is additive: add the tool to `connector.json` and extend the
SAP cases in `src/integrations/_data.test.ts`.
