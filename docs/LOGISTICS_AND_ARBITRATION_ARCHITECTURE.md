# TOMAN Logistics, Driver Network, Digital Waybills and Arbitration Architecture

**Status:** Approved target architecture for extensible Stage 7/8 evolution. This document records product and system requirements; it does not claim that any carrier, transport authority, driver network, or arbitration service is connected. No provider credentials or private keys belong in this repository.

## 1. Design decisions

1. TOMAN Commerce must support multiple transport providers through replaceable adapters. Provider-specific API schemas must not leak into the escrow contracts or public TOMAN commerce data model.
2. DotOne Logistics is the preferred first strategic road-freight integration candidate. SnappBox, Postex, Iran Post and Tipax remain separate integration candidates, each enabled only after technical, contractual and operational verification.
3. TOMAN must also support its own driver-facing logistics workflow: load advertisements, carrier/driver applications, vehicle matching, dispatch, trip status, authorized live tracking and operational digital transport records.
4. A TOMAN-generated operational trip record must never be represented as a legally issued transport waybill unless an authorized carrier/operator or competent authority actually issues it.
5. Delivery tracking, proof of delivery and escrow release are separate controls. A GPS point or a provider status by itself must never automatically release TOMAN.
6. Dispute resolution must support (a) an individual or institution expressly selected by both parties and (b) a TOMAN default panel when both parties accept that default in the signed agreement. The default must identify a real, credential-verified human arbitrator for each case; TOMAN software or AI is not the legal arbitrator.
7. Existing funded escrow terms remain immutable. Changing a provider, delivery-attestor or arbitrator for an existing trade requires a pre-agreed fallback or a legally reviewed, mutually accepted process; an administrator must not rewrite signed terms.

## 2. Provider model and initial candidates

The provider registry is an off-chain, versioned configuration service. Each provider has an immutable internal ID, display name, provider type, supported transport modes, geographic coverage, capabilities, API version, credential reference, webhook-verification method, status, service-level profile and contract/approval references. Secrets are stored in a secrets manager, never in source control or public client code.

| Provider candidate | Initial role in TOMAN | Current evidence and limitation |
| --- | --- | --- |
| DotOne Logistics | Priority partner for road freight, load/vehicle matching, long-haul status, trip monitoring and transport-document references | Its public site describes rate quotation, online transport requests, fleet allocation, monitoring through delivery, domestic/international transport and agency services. A public developer API specification was not found on the reviewed public pages. Obtain a partner API specification, sandbox credentials, webhook contract, waybill authority details and a signed service agreement before implementation. |
| Snapp / SnappBox | Urban courier, small parcels, motorcycle/car/pickup and last-mile delivery | The SnappBox public site describes customer/driver applications and shipment tracking. Do not treat SnappBox as a substitute for heavy road freight. An official, complete API contract and enterprise access must be obtained directly from Snapp before a production connector is enabled. |
| Postex | Parcel aggregation, rate comparison, shipment creation, labels and status tracking | Postex publicly documents an API covering shipment/order management, shipping methods, rate quotation, labels and tracking/status updates. This is the strongest publicly documented initial parcel-API candidate, but production access, exact endpoint schemas, limits, authentication, webhook signatures and contractual terms still require partner verification. |
| Iran Post | Direct postal-network integration where a direct authorized interface is available | Candidate only until the official API, authorization model, service coverage, digital proof-of-delivery fields and agreement are supplied. A Postex route involving postal services is not equivalent to a direct Iran Post integration. |
| Tipax | Parcel and package delivery | Candidate only until Tipax supplies its official API specification, sandbox, webhook/authentication method, shipment-document rules and commercial agreement. Do not use unofficial third-party tracking endpoints as a production source of truth. |

Postex is an aggregator, not a generic replacement for each carrier. Every shipment record must retain both the aggregator provider ID and the underlying carrier/service ID when available. Do not assume that every named carrier is available through Postex in every city, service level or date.

The system must distinguish these service classes: parcel/postal, urban courier, light freight, heavy road freight, warehousing, temperature-controlled/perishable, hazardous/special cargo and cross-border freight. Provider selection must be capability- and route-based, not just a list of brand names.

### Provider lifecycle

A provider moves through: proposed → contract_review → sandbox → technical_verified → pilot → active. It can also be suspended or retired. Activation requires verified credentials, legal/operational approval, security review of callbacks, tested cancellation/retry behavior, reconciliation, incident contacts and a measured service-level profile. Retiring a provider blocks new bookings but must not erase the history or tracking evidence of existing shipments.

## 3. Provider adapter contract

The internal logistics domain owns a canonical shipment model. Provider adapters translate to/from their external API and must implement only the capabilities actually supported by that provider. A capability must not be advertised merely because the shared interface has a method for it.

The target adapter interface includes: manifest/capabilities; quote; create shipment with idempotency key; read shipment; poll tracking; cancel shipment; verify webhook; and retrieve an official transport-document reference where supported. The interface is illustrative and not yet a live provider connector.

All external calls require bounded timeouts, retry/backoff, idempotency keys, rate limits, circuit breakers, structured errors, correlation IDs and audit logs. Retries must not create duplicate shipments. The adapter must preserve the provider's raw event ID and payload digest for audit while normalizing the event into TOMAN's canonical model.

The internal API should expose provider-neutral operations such as quote and compare eligible services; create, confirm, amend or cancel a shipment where provider rules permit; retrieve normalized tracking events; receive and verify webhooks; retrieve labels and document references; and report provider availability, rate-limit and outage state.

Do not expose provider API keys to browsers or driver devices. Use server-side credentials, least-privilege scopes, per-provider rotation and separate credentials per environment.

## 4. Driver network and load marketplace

The driver-facing experience should be mobile-first and installable as a PWA initially. A native application can be added later without changing the logistics domain model.

### Driver and vehicle onboarding

Before a driver can accept a load, the platform must verify, as legally required: driver identity and contact channel; driver's license class, validity and professional qualification; vehicle/tractor/trailer ownership or operating authority, registration, plate and technical inspection; compulsory and cargo insurance, validity period and coverage; vehicle type, dimensions, payload, equipment and permitted cargo classes; route/corridor permits, hazardous-material authorizations or other special permissions; and carrier/company authorization and authority to issue or carry the relevant transport document.

Sensitive identity and license images remain encrypted off-chain with access controls and retention rules. The public driver profile shows only the minimum business information needed by a shipper. Expired or revoked credentials automatically suspend acceptance of new loads.

### Load advertisement and assignment

The shipper or authorized carrier can publish a load listing with pickup/drop-off areas, schedule, cargo class, weight/volume, vehicle requirements, handling/temperature requirements, insurance value, price/settlement terms and document requirements. The system validates prohibited/special cargo and required permits before publishing.

Drivers/carriers can view eligible listings, submit offers, accept an offered rate or respond to a dispatch request. Matching considers vehicle capability, driver qualification, availability, location, service coverage, delivery window, price and operational history. Assignment creates a signed dispatch record connecting the load, shipper, carrier, driver, vehicle, agreed price and service terms. A provider-originated assignment and a TOMAN marketplace assignment must be distinguishable.

The workflow covers: listing → offer/quote → assignment → pickup confirmation → in-transit → checkpoint/exception → delivery attempt → proof of delivery → completed/returned/cancelled/disputed. Every transition records who or what asserted it, when it occurred, when TOMAN received it, and its supporting evidence.

## 5. Live tracking and operational monitoring

Tracking combines provider telemetry, driver-app telemetry and milestone events. These sources must remain distinguishable; a carrier API event must not be silently relabelled as a driver GPS observation.

A normalized tracking event should include internal shipment and trip IDs; provider/source ID and original provider event ID; event type and normalized status; source event time and TOMAN ingestion time; latitude/longitude only where necessary, plus accuracy and capture method; device/driver identity reference or provider identity reference; webhook/signature verification result; raw-payload digest, evidence references and correction/supersession link.

Events are append-only. A correction creates a new event referencing the superseded event; it does not overwrite history. Duplicate external events are rejected through provider-scoped idempotency. Provider clocks and driver-device clocks are not trusted without drift checks.

The driver app may send location updates while a trip is active and the driver has been informed. The user must be able to see when tracking starts and ends. Precise location is visible only to authorized participants and operational staff with a recorded purpose. Public tracking pages show coarse status/approximate progress, not a driver's continuous precise location or private address. Apply data minimization, retention/deletion schedules, access logs and legal holds. GPS spoofing, rooted devices, replayed telemetry and loss of signal must be considered.

Tracking states are operational evidence, not proof of quality or delivery. Release evidence for an escrow must meet the transaction's signed proof policy, such as a verified carrier delivery event plus recipient OTP/signature/photo or an authorized independent inspection where the cargo requires it. High-value, sensitive, perishable or hazardous cargo can require stronger review.

## 6. Digital waybill and transport-document boundary

TOMAN needs two separate document concepts:

1. **Official transport document / waybill:** issued by the legally authorized carrier, transport company, postal operator or competent authority under applicable transport rules. TOMAN stores the issuer, official serial/QR, issue time, route, parties, cargo summary, vehicle/driver references, insurance reference, verification status, document digest and provider/authority lookup reference. Where an official API exists, retrieve and verify the source record. A change/cancellation must be represented as a new status or replacement document, never by silently editing the original.
2. **TOMAN operational trip record:** created by the marketplace to connect the load advertisement, assignment, participants, vehicle, tracking timeline, evidence and TOMAN escrow. It can be digitally signed and printed with a QR code, but must be labelled as a platform record—not an official waybill—unless the competent authority has approved TOMAN/the issuer and the issuance flow.

For road freight, obtain counsel's confirmation of which entity may issue the official waybill, required registrations, signatures, mandatory fields, tax/insurance treatment, and whether API-generated records qualify. Driver/shipper access must not imply that TOMAN itself is a licensed road carrier. The platform may create a draft or pre-populated form and pass it to the authorized issuer, then record the official identifier and status.

Every issued document is versioned and immutable in the audit history. Store original file, cryptographic digest, signer/issuer identity, trusted timestamp, verification result and revocation/correction events. Do not put personal IDs, phone numbers, addresses, full GPS traces or document contents on-chain; only a minimum digest/reference may be committed on-chain if required.

## 7. Delivery proof and TOMAN escrow

The logistics service does not directly release funds. The target verification chain is:

1. The provider adapter authenticates the carrier's response or webhook and stores the original event.
2. The verification service checks the provider shipment ID, intended recipient, delivery time, event sequence, document reference and proof-of-delivery evidence.
3. A recipient OTP/signature or an independent inspection is collected where required by the signed proof policy.
4. The designated delivery-attestor service/key signs the exact trade, milestone, evidence digest and delivery timestamp using the EIP-712 format expected by the deployed escrow version.
5. The seller submits the attestation to the escrow; the existing 24-hour buyer challenge window remains in force.

A provider's API token is not automatically a valid EIP-712 delivery-attestor key. Provider integration credentials and escrow-attestor signing keys are separate security domains. The attestor key must be held in KMS/HSM or equivalent controlled signing infrastructure, with key rotation/revocation and a breach/outage procedure.

**Current Stage 7 contract limitation:** TradeFactory requires a non-zero arbitrator and delivery-attestor address at trade creation; TradeEscrow stores both for that trade. The attestor cannot be changed after funding. Stage 7 currently accepts one delivery-attestor signature per milestone; it does not implement configurable multi-party attestation thresholds. Provider replacement for a new shipment is supported by the off-chain architecture, but changing a provider for an already-funded trade requires a pre-agreed fallback or a mutually accepted/legal process. Do not add an admin override.

## 8. Arbitration model

The arbitration registry is a versioned off-chain roster backed by verifiable evidence of each human professional's current authority. The TOMAN panel is a roster of real people, not generated accounts, avatars or an autonomous AI decision-maker.

### Permitted selection modes

- **Party-selected arbitrator:** buyer and seller select the same individual from the verified TOMAN roster, or mutually identify an external arbitrator/institution accepted by the system. The contract binds the named authorized wallet/representative and the signed agreement records the professional's identity and ruleset version.
- **TOMAN default panel:** where the parties do not name a particular individual, both parties explicitly accept the TOMAN panel clause and its published appointment rules in the signed agreement. When a dispute opens, the panel service appoints one eligible human arbitrator using pre-published specialization, conflict, workload, rotation/selection and recusal rules. Both parties receive the appointee's identity, credentials, appointment reason and a defined conflict-objection period.
- **External institution:** both parties can identify an external institution and its appointed case arbitrator. Its case-management and decision-signing process must map to a named authorized representative/wallet and a signed institutional agreement.

No selection must be silent or unilateral. The default TOMAN panel applies only when both parties accepted it as the default in the agreement. If a party refuses the default clause, do not imply that a platform setting alone creates valid consent; the contract terms and legal review must define the available non-arbitration/court route.

### Arbitrator credential and case controls

Each roster entry contains a public professional profile, verifiable license/professional authority and issuing body, scope/jurisdiction, specialties, languages, active/suspended status, verification date and expiry, conflicts declaration, fee schedule and availability. Store sensitive verification material privately and disclose only what is needed to establish standing. Reverify credentials periodically and on complaint.

For each case: freeze the roster version; check both parties, merchant, carrier, delivery attestor and arbitrator for conflicts; record assignment and consent evidence; provide notice and access to evidence; allow recusal/challenge under published rules; record hearing/filing deadlines; and store a signed reasoned decision document and its digest. Replacement must follow the same published process. A decision is issued by the appointed human arbitrator, never automatically by an AI model.

If no eligible arbitrator is available, or the appointed arbitrator is compromised/unavailable and no valid replacement can be appointed, funds remain in the escrow until the parties mutually settle or a legally competent external process supplies a valid resolution. TOMAN administrators must not arbitrarily choose a winner or redirect funds.

### Current Stage 7 arbitration limitation

The current TradeFactory signs a single arbitrator address into the agreement. TradeEscrow.resolveDispute requires the transaction caller to equal that exact address. It does not yet support appointing a human arbitrator from a TOMAN panel after a dispute opens, nor a panel contract acting for its members. This requires a reviewed future Factory/Escrow version and corresponding API/UI/SDK changes; a database-only change cannot safely implement it. Since no Stage 7 escrow has been deployed or funded, this should be designed and tested before production deployment.

## 9. Target service boundaries

Keep these services separate, with independently versioned APIs:

- **Logistics Core:** canonical loads, shipments, assignments, trips and provider registry.
- **Provider Adapter Gateway:** API credentials, rate/booking/tracking calls, webhook validation and normalization.
- **Driver & Vehicle Registry:** onboarding, credential expiry, capability and eligibility.
- **Tracking/Event Journal:** append-only provider and driver events, location privacy and evidence references.
- **Transport Document Service:** official waybill verification/reference and TOMAN operational trip records.
- **Delivery Verification/Attestor:** evidence policy, recipient proof, provider checks and controlled EIP-712 signing.
- **Arbitration Registry & Case Management:** professional roster, party consent, appointment, conflicts/recusal, secure case docket and signed decision.
- **Commerce API/SDK:** authenticated public interfaces and webhooks; no provider secret or user private key exposure.
- **TradeFactory/TradeEscrow:** immutable TOMAN custody and settlement rules only; no carrier API calls, GPS storage or personal data.

These boundaries permit providers, app clients and arbitration rosters to be added, suspended or replaced without changing reserve, oracle, spot-market, governance or TOMAN transfer code. A new on-chain interface is required only when escrow trust/authority semantics change.

## 10. Stage 8 implementation scope

Stage 8 may proceed with a provider-neutral API/SDK foundation; live provider connectors are enabled only when the relevant party supplies official documentation, sandbox access, credentials and a signed agreement. Stage 8 should implement:

- canonical load, driver, vehicle, shipment, trip, tracking-event and transport-document schemas;
- versioned provider manifests and capability discovery;
- provider adapter interfaces, callback verification, idempotency and provider health state;
- role-scoped API keys, OAuth/service credentials where supported, signed webhooks, rate limits and audit events;
- driver/vehicle onboarding and credential-expiry states;
- append-only event ingestion, location access policy and private evidence references;
- party-signed arbitration mode and roster/appointment API contracts;
- compatibility tests with fake providers, contract tests using official sandboxes when supplied, outage/retry tests and end-to-end test fixtures.

Initial activation order should be:
1. DotOne Logistics for road freight, after partner access and official API details.
2. Postex for parcel API integration, using its public API documentation and a verified partner account.
3. SnappBox for urban/last-mile delivery, after official enterprise API access.
4. Direct Iran Post and Tipax connections when their official contracts and technical specifications are supplied.

This is an implementation priority, not a claim that the listed partners have approved TOMAN or granted API access. The architecture must allow any one provider to be added, disabled or replaced independently.

## 11. Production gates

No real shipment or escrow should depend on this architecture until the relevant gates close:

- signed provider contract, authorized API access, sandbox-to-production approval and a documented support/escalation channel;
- verified waybill issuer and legal opinion on the official digital transport document;
- driver/carrier identity, vehicle, insurance and permit verification with expiry monitoring;
- privacy/legal review for location tracking, driver monitoring, consent, retention, access and disclosure;
- attestor key security, webhook authentication, replay protection, tamper-evident audit and disaster recovery;
- human arbitration panel credential verification, explicit agreement clause, appointment/recusal/replacement rules, fees, jurisdiction and enforceability opinion;
- independent audit of new Factory/Escrow/attestor and API changes, with remediation verification.

## 12. Agent-led experience and interoperability

The driver, transport, commerce and arbitration services described here are intended to be operable both through conventional TOMAN screens and through the independent TOMAN Agent workspace. The Agent is an orchestration layer over the same APIs and permission policies; it is not allowed to bypass provider authorization or escrow rules. See [TOMAN_AGENT_PLATFORM_ARCHITECTURE.md](TOMAN_AGENT_PLATFORM_ARCHITECTURE.md) for specialist agents, user approvals, pluggable model providers, MCP, A2A and agent-to-agent contract workflows.

## 12. Public reference pages reviewed

- [DotOne Logistics](https://logistics.dotone.ir/) — service and transport-request overview.
- [DotOne Logistics contact and partnership page](https://logistics.dotone.ir/contact).
- [Postex API service page](https://postex.ir/service/api) — public description of shipment/order management, labels, rates and tracking API capabilities.
- [SnappBox](https://snapp-box.ir/) — public overview of customer/driver app and urban delivery.
- [Iran Civil Procedure Code, Article 454](https://lawlex.ir/laws/aeen-madani/454) and [Article 455](https://lawlex.ir/laws/aeen-madani/455) — mutual agreement to arbitration and the ability to delegate arbitrator selection.
- [Article 458](https://lawlex.ir/laws/aeen-madani/458) — requirement to identify the parties, arbitrator(s), subject and period of arbitration.
- [Electronic Commerce Law, Articles 12–15](https://law-ir.ir/law/cat/1656) — evidentiary treatment of electronic data/messages and the importance of reliable creation and retention.

These pages are discovery inputs, not provider approvals, API credentials, legal conclusions or independent verification of service claims. All production terms and applicable laws must be checked by qualified counsel and the relevant provider.
