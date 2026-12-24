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
| `API_BUSINESS_PARTNER` | list/get business partners, suppliers, customers; partner addresses, bank details, roles and tax numbers; supplier company codes and purchasing organizations; customer company codes and sales areas |
| `API_PURCHASEORDER_PROCESS_SRV` | list/get purchase orders, list purchase order items, schedule lines, account assignments, pricing elements and header notes |
| `API_SALES_ORDER_SRV` | list/get sales orders, list sales order items, schedule lines, partners, pricing elements, texts and subsequent documents; get the header billing plan |
| `API_PRODUCT_SRV` | list/get products, list plant data, descriptions, units of measure and valuation data; get sales and storage data |
| `API_MATERIAL_STOCK_SRV` | list stock quantities by plant (`A_MatlStkInAcctMod`, the entity that carries `Plant` and the quantity; the `A_MaterialStock` header holds only the material and its base unit) |
| `API_OPLACCTGDOCITEMCUBE_SRV` | list accounting document items |
| `API_JOURNALENTRYITEMBASIC_SRV` | list journal entry line items |
| `API_GLACCOUNTLINEITEM` | list G/L account line items |

Every read takes `$filter`, `$select`, `$expand`, `$top`, `$skip`, `$orderby`
and `$inlinecount` (single-entity reads take `$select`, `$expand` and
`$format`), so one call returns the fields and linked records the agent needs.
The option set is uniform on purpose; on a leaf entity that declares no
navigation property (`A_BusinessPartnerBank`, `A_BusinessPartnerRole`,
`A_BusinessPartnerTaxNumber`, `A_PurchaseOrderNote`, `A_PurOrdAccountAssignment`,
`A_PurOrdPricingElement`, `A_SalesOrderScheduleLine`, `A_ProductDescription`,
`A_ProductSales`, `A_ProductStorage`, `GLAccountLineItem`, and the supplier
invoice item facets shipped earlier) `$expand` has nothing to expand and the
agent simply leaves it unset. Narrowing it per tool would mean editing live
tools, so it is left for a separate pass.

The `$filter` and `$orderby` examples name only elements the entity declares.
`A_JournalEntryItemBasic` has no `PostingDate`, so it orders by
`FiscalYearPeriod`; `GLAccountLineItem` does have `PostingDate`. The SAP cases
in `src/integrations/_data.test.ts` pin both examples, because an example field
that does not exist is the same class of mistake as the wrong entity set.

Where a sub-entity is reached through a navigation property, every key of the
parent is a required path parameter, so an item-level read such as a purchase
order schedule line takes the (order, item) pair rather than the order alone.
`to_BillingPlan`, `to_ProductSales` and `to_ProductStorage` are declared with
cardinality one, so they are `get_` tools without paging or a filter.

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
| Journal entry posting | A write, and the strictest one in finance. The read half of that row shipped once two service paths verified: `API_JOURNALENTRYITEMBASIC_SRV` (`A_JournalEntryItemBasic`) and `API_GLACCOUNTLINEITEM` (`GLAccountLineItem`), both declared as `_defaultServicePath` by the SAP Cloud SDK packages. |
| Supplier and customer open-item line items | The ledger-line question is answered by the two G/L reads above plus `$filter` on the account. A dedicated open-item service was not found in the SAP Cloud SDK package family. |
| Business partner contacts, identification, industries, dunning, unloading points | `API_BUSINESS_PARTNER` sub-entities the audit's high row does not name. Additive: the tool is one row in `connector.json`. |
| Purchase order and sales order item-level texts, partners and related objects | Same: the header equivalents ship, and the item variants are additive once an agent use case asks for them. |
| Sales order *item* pricing (`to_PricingElement` on `A_SalesOrderItem`) | The header pricing element ships; the item variant answers "why is this line priced like this", which no use case asks for yet. Additive, and the (order, item) key pair is already the shape the schedule line uses. |
| Product sales-area data (`to_SalesDelivery` on `A_Product`) | The product-level sales data ships (`to_ProductSales`, cardinality one). `A_ProductSalesDelivery` is per sales organization and distribution channel; the audit's row names "sales", which the product-level record answers. |
| `$metadata` and the service document | Medium priority. Field discovery over a service the agent already has typed tools for is a separate concern from this pass. |
| `$batch` | Medium priority, and a batch request can carry writes, so it cannot ship as a read tool. |
| Payment runs, payment advice, bank statement posting | The `payment` kind of #5528, off by default and approved with the amount shown. |

Reopening any row is additive: add the tool to `connector.json` and extend the
SAP cases in `src/integrations/_data.test.ts`.
