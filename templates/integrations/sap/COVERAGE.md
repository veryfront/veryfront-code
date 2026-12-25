# SAP S/4HANA coverage

Audited against the SAP S/4HANA Cloud OData services in
[veryfront-issue-inbox#5556](https://github.com/veryfront/veryfront-issue-inbox/issues/5556).
Service paths, entity sets and navigation properties are taken from SAP's own
generated `@sap/cloud-sdk-vdm-*` packages, which are built from the service
metadata.

Every service below needs its own communication arrangement in the customer
tenant. A tool whose service is not enabled answers 403; nothing else breaks.

## Packaged connector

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

The packaged tenant connector includes one write, `release_supplier_invoice`.
Its default stays unchanged under
[#5528](https://github.com/veryfront/veryfront-issue-inbox/issues/5528).
The sandbox supports only listing and getting supplier invoices.

## Hosted API

The API adds the following tools to the tenant catalog. Check the deployed
`GET /integrations/sap` response for availability. These tools use the
tenant's Basic credentials and require write authority.

| Service | Additional hosted tool IDs (after `sap__`) | Kind |
| --- | --- | --- |
| `API_SUPPLIERINVOICE_PROCESS_SRV` | `create_supplier_invoice` with purchase order or G/L lines | write |
| `API_BUSINESS_PARTNER` | `create_business_partner`, `update_business_partner` | write |
| `API_BUSINESS_PARTNER` | `create_business_partner_bank`, `update_business_partner_bank` | destructive |
| `API_PURCHASEORDER_PROCESS_SRV` | `create_purchase_order`, `update_purchase_order` | write |
| `API_SALES_ORDER_SRV` | `create_sales_order`, `update_sales_order` | write |
| `API_PRODUCT_SRV` | `create_product`, `update_product` | write |

Bank changes require the project's `allowed_tools` to name the specific bank
tool. Ordinary partner writes accept only selected master data fields.
Order creation accepts line items. Order updates change header fields only.

For these writes, the communication user also needs read access. The API
fetches the SAP CSRF token and session cookies from the service root before
creation or from the target entity before an update. It passes the entity's
ETag back with the update when SAP returns one.

## Not planned here

| Gap | Reason |
| --- | --- |
| Supplier invoice header and payment block updates | SAP's [supplier invoice request builder](https://unpkg.com/@sap/cloud-sdk-vdm-supplier-invoice-process-service@2.1.0/SupplierInvoiceRequestBuilder.d.ts) exposes no update operation. |
| Supplier invoice reversal | Reversal changes a posted document. It needs a separate destructive tool with reversal reason and posting date validation. |
| Purchase requisitions | Validation, discard and enable actions need state checks for each requisition. |
| Purchase contracts and scheduling agreements | Approvals, rejection and release need separate grants for each action. |
| Supplier quotations | Submission and cancellation need quotation lifecycle checks. |
| Sales quotations, sales contracts, credit and debit memo requests | Each document type needs its own creation fields and approval rules. |
| Billing documents and PDF | The PDF function returns binary content and needs a bounded download contract. |
| Inbound and outbound deliveries | Picking, putaway and stock postings need item and quantity validation and separate reversal permissions. |
| Material documents | Cancellation needs destructive permissions at both document and item level. Stock quantities are already available. |
| Cost centers and profit centers | Separate master data services require additional communication arrangements. Invoice creation accepts cost center codes directly. |
| Banks and fixed assets | These services use OData V4. The connector handles V2 entities. Bank master data is separate from partner bank details. |
| Maintenance orders | Status actions require a maintenance workflow with transition checks. |
| Journal entry posting | SAP documents [general journal posting](https://help.sap.com/docs/SAP_S4HANA_CLOUD/b978f98fc5884ff2aeb10c8fdeb8a43b/f5c8d0579212c525e10000000a4450e5.html) as an inbound SOAP service. No OData V2 posting path was verified. The two G/L reads above cover document and period queries. |
| Supplier and customer open-item line items | The ledger-line question is answered by the two G/L reads above plus `$filter` on the account. A dedicated open-item service was not found in the SAP Cloud SDK package family. |
| Business partner contacts, identification, industries, dunning, unloading points | `API_BUSINESS_PARTNER` sub-entities the audit's high row does not name. Additive: the tool is one row in `connector.json`. |
| Purchase order and sales order item-level texts, partners and related objects | Same: the header equivalents ship, and the item variants are additive once an agent use case asks for them. |
| Sales order *item* pricing (`to_PricingElement` on `A_SalesOrderItem`) | The header pricing element ships; the item variant answers "why is this line priced like this", which no use case asks for yet. Additive, and the (order, item) key pair is already the shape the schedule line uses. |
| Product sales-area data (`to_SalesDelivery` on `A_Product`) | The product-level sales data ships (`to_ProductSales`, cardinality one). `A_ProductSalesDelivery` is per sales organization and distribution channel; the audit's row names "sales", which the product-level record answers. |
| `$metadata` and the service document | Medium priority. Field discovery over a service the agent already has typed tools for is a separate concern from this pass. |
| `$batch` | Medium priority, and a batch request can carry writes, so it cannot ship as a read tool. |
| Payment runs, payment advice, bank statement posting | The `payment` kind of #5528, off by default and approved with the amount shown. |

Check the hosted catalog and its grant policy before adding a packaged tool
with the same ID.
