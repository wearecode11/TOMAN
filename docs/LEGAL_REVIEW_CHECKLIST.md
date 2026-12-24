# TOMAN Smart Commerce — Legal and Regulatory Review Checklist

**Status:** this is a preparation checklist, not legal advice, a legal opinion, or evidence that TOMAN is authorized to operate in any jurisdiction.

Before any public Smart Commerce launch or real TOMAN funding, qualified counsel must review the exact jurisdictions, operator entities, users, providers and transaction flows.

## Product and contractual characterization

- Confirm whether TOMAN and the escrow service are regulated payment, e-money, stored-value, virtual-asset, custody, exchange, remittance or other financial services in each target jurisdiction.
- Identify who legally issues TOMAN, who holds reserve assets, who operates the exchange/market, who provides redemption, who operates the commerce escrow and who is merchant of record.
- Confirm whether the commerce service is a neutral technology provider, payment intermediary, escrow agent, marketplace or regulated custodian.
- Review whether the 1 TOMAN = 1,000 IRR denomination and any reserve/redemption representations are accurate, approved and enforceable.
- Review advertising, consumer disclosures, token terms, merchant terms, refund rights and risk disclosures. Do not promise guaranteed delivery, refund, redemption or legal finality beyond the deployed contract and external services.

## Merchant and consumer terms

- Define merchant eligibility, prohibited goods/services, sanctions screening, KYC/AML obligations where applicable, age limits and consumer complaint process.
- Define order formation, cancellation, acceptance, partial performance, quality criteria, delivery windows, proof standards and force majeure.
- State exactly what happens when the buyer does not object within the 24-hour on-chain challenge window. A timeout is a contractual release condition, not objective proof that goods were delivered.
- Define refund eligibility and the contractual significance of the signed refund-after timestamp and 24-hour seller challenge period.
- Define platform fees, taxes, chargebacks and who bears external bank/payment fees before implementing any fees or payment rails.
- Review platform disclaimers and dispute procedures for fairness and mandatory consumer-protection requirements.

## Delivery attestor and evidence processing

- Verify the legal identity, authority, insurance/liability and contractual commitments of each carrier/inspector.
- Verify road-freight carrier/operator licenses, driver professional permits, vehicle registrations, technical inspections, cargo/compulsory insurance, route permissions and authority to issue each official waybill.
- Obtain a written legal determination of whether TOMAN may create only an operational trip record, pre-fill a regulated document, or issue any class of official electronic waybill; verify issuer identity, mandatory fields, signature, QR/serial, revocation and correction requirements.
- For live driver tracking, document the lawful basis and notice/consent process, exact start/stop conditions, access roles, location precision, retention/deletion, employee/contractor monitoring implications and incident response.
- Review each provider adapter and any aggregator/subcontractor chain; verify data-controller/processor roles, data-sharing scope, cross-border transfers, API security and subprocessor obligations.
- Define exactly which events the attestor is authorized to sign (pickup, handover, delivery, recipient confirmation, inspection, service completion).
- Establish signer key ownership, security controls, rotation/revocation, breach notification, auditability and an outage replacement process.
- Define acceptable evidence, chain of custody, retention, access, correction, authenticity and dispute-admissibility rules.
- Determine data controller/processor roles, lawful basis, privacy notices, cross-border transfers, data minimization, retention/deletion, data-subject rights and breach response.
- Do not store identity documents, payment-card details or unnecessary personal data on-chain or in public object storage.

## Arbitration and dispute resolution

- Appoint an independent arbitrator/provider and verify legal authority, professional credentials, independence, conflicts, insurance and enforceability of decisions.
- Verify each TOMAN roster member's actual current license/professional authority with the issuing body, scope, jurisdiction, expiry, disciplinary status and authority to decide the intended dispute class. A TOMAN-created profile or wallet address is not proof of legal qualification.
- Ensure the TOMAN default panel clause is expressly and separately accepted by both parties in the signed agreement when no individual arbitrator is named; disclose appointment rules, selection method, fees, conflict checks, objection period, recusal, replacement and the legal identity of the eventual appointee.
- Review whether the panel operator may appoint an arbitrator after a dispute arises, whether institutional rules or mandatory consumer protections limit pre-dispute arbitration clauses, and what court/competent-authority route applies if a party does not consent or no eligible arbitrator is available.
- Keep the decision with a qualified human arbitrator. Any AI tool may support administration or summarization only unless specific legal authorization and party consent are established; it must not silently issue the binding award.
- Review arbitration clause incorporation, governing law, venue, language, fees, arbitrator appointment/removal, recusal, evidence procedure, standards of proof, hearing rights, deadlines, reasoned decisions, correction, appeal and enforcement.
- Define what happens when arbitrator is unavailable, resigns, is compromised, or misses service-level deadlines. The current contract deliberately leaves the balance locked unless the named arbitrator acts or both parties sign a mutual resolution.
- Confirm whether an on-chain wallet decision can legally bind the parties, and how the signed off-chain decision document relates to the on-chain split and evidence hashes.
- Establish complaints, consumer escalation and court/tribunal access where mandatory rights cannot be waived.

See [LOGISTICS_AND_ARBITRATION_ARCHITECTURE.md](LOGISTICS_AND_ARBITRATION_ARCHITECTURE.md) for the provider-neutral design and current Stage 7 contract limitations.

## Banking, tax and financial crime

- Confirm legal permission and banking relationships for reserve custody, fiat deposits, fiat redemption, settlement and any merchant payment processing.
- Define reconciliation, safeguarding, segregation of customer assets, insolvency treatment, audits and reporting.
- Review AML/CFT, sanctions, transaction monitoring, suspicious activity reporting, travel-rule or other virtual-asset requirements as applicable.
- Review tax/VAT/sales-tax, accounting recognition, reporting and record-retention obligations for the operator, merchants and users.

## Required signed deliverables before launch

- Written jurisdictional legal opinion and approved product classification.
- Approved user, merchant, privacy, cookie, evidence-retention and arbitration terms.
- Carrier/inspector agreement and signer security runbook.
- Independent arbitration service agreement and conflict/availability policy.
- Banking/reserve/redemption agreements and operational reconciliation procedures (where relevant).
- Approved incident, complaints, refunds, legal holds, data breach and business-continuity procedures.
- Independent smart contract and application security audit with remediation verification.
- Release authorization naming the responsible legal, risk, compliance, security and operations owners.

No item above is deemed complete merely because a checklist or sample contract exists.
