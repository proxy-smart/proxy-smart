Alias: $shlSessionSystem = https://maxhealth.tech/fhir/shl-session
Alias: $pcfIntermediate = https://profiles.ihe.net/ITI/PCF/StructureDefinition/IHE.PCF.consentIntermediate

CodeSystem: ProxySmartConsentCategory
Id: consent-category
Title: "Proxy Smart Consent Category"
Description: "Consent categories minted by Proxy Smart, for kinds of consent that have no suitable standard code."
* ^url = "https://proxy-smart.com/fhir/CodeSystem/consent-category"
* ^status = #draft
* ^caseSensitive = true
* ^content = #complete
* #smart-health-link "SMART Health Link share" "A patient-initiated share backed by a SMART Health Link (SHL). Marks the Consent so portals can surface shares distinctly and filter them out of the practitioner-consent list."

ValueSet: ProxySmartConsentCategoryVS
Id: consent-category-vs
Title: "Proxy Smart Consent Category Value Set"
Description: "All consent categories minted by Proxy Smart."
* ^url = "https://proxy-smart.com/fhir/ValueSet/consent-category"
* ^status = #draft
* include codes from system ProxySmartConsentCategory

Instance: MaxHealthShlSessionNamingSystem
InstanceOf: NamingSystem
Usage: #definition
Title: "Max Health SHL Session Identifier System"
Description: "Identifier system for SMART Health Link session ids, as carried on MaxHealthShareConsent.identifier."
* name = "MaxHealthShlSession"
* status = #draft
* kind = #identifier
* date = "2026-08-02"
* publisher = "Max Health Inc."
* responsible = "Max Health Inc."
* description = "Identifies a SMART Health Link session in the proxy's SHL session store. A MaxHealthShareConsent carries exactly one identifier from this system; the proxy matches on it to resolve and revoke the backing share."
* uniqueId.type = #uri
* uniqueId.value = $shlSessionSystem
* uniqueId.preferred = true

Extension: ConsentRevocation
Id: consent-revocation
Title: "Consent Revocation"
Description: "The instant a patient revoked or withdrew this consent. Set together with status = inactive; the grant's own dateTime and provision.period are left as they were."
* ^url = "https://maxhealth.tech/fhir/StructureDefinition/consent-revocation"
* ^status = #active
* ^experimental = false
* ^context[0].type = #element
* ^context[0].expression = "Consent"
* value[x] only instant
* value[x] 1..1

Invariant: mhc-provision-type
Description: "Every nested provision states permit or deny: it is an exception to the base decision of the provision above it."
Expression: "provision.provision.all(type.exists())"
Severity: #error

Profile: MaxHealthConsent
Parent: $pcfIntermediate
Id: maxhealth-consent
Title: "Max Health Consent"
Description: "Patient-privacy consent governing which organizations, practitioners or apps may access a patient's data, built on IHE PCF Intermediate. The base provision states the default decision for its scope, which its actor (role IRCP) and period narrow. Nested provisions are the exceptions, and carry the period, action, class, data, dataPeriod and purpose they apply to. A consent that holds the record in custody names the custodian in a nested provision whose actor has role CST (ConsentCustodianRoleVS)."

* obeys mhc-provision-type
* extension contains ConsentRevocation named revocation 0..1 MS
* status MS
* category 1..* MS
* patient MS
* dateTime MS
* performer MS
* organization MS
* source[x] MS
* policy MS
* provision.type MS
* provision.provision.type MS
* provision.provision.period MS
* provision.provision.actor MS
* provision.provision.actor.role MS
* provision.provision.actor.reference MS
* provision.provision.action MS
* provision.provision.class MS

Invariant: mhc-grant-patient
Description: "A permit limited to resource classes also lists Patient, so the practitioner can open the patient's record."
Expression: "provision.provision.where(type = 'permit' and class.exists()).all(class.where(system = 'http://hl7.org/fhir/resource-types' and code = 'Patient').exists())"
Severity: #error

Profile: MaxHealthPractitionerGrant
Parent: MaxHealthConsent
Id: maxhealth-practitioner-grant
Title: "Max Health Practitioner Grant"
Description: "A patient's grant of access to one practitioner, made on their own or by approving an AccessRequestTask. The base provision denies by default and names the practitioner as information recipient; its nested permits state the actions and resource classes granted, and a permit limited to classes always includes Patient."

* obeys mhc-share-permit and mhc-grant-patient
* provision.actor 1..* MS
* provision.actor.reference only Reference(Practitioner)
* provision.actor ^short = "The practitioner, as information recipient"
* provision.provision 1..* MS

Invariant: mhc-share-permit
Description: "A share denies by default and states what the link permits in nested permits only."
Expression: "provision.type = 'deny' and provision.provision.exists() and provision.provision.all(type = 'permit')"
Severity: #error

Profile: MaxHealthShareConsent
Parent: MaxHealthConsent
Id: maxhealth-share-consent
Title: "Max Health Share Consent (SMART Health Link)"
Description: "A patient-initiated data share represented as a Consent, backing a SMART Health Link (SHL). The base provision denies by default and names the link's holder as information recipient until the link expires (provision.period.end). Its nested permits state what the link allows. The SHL session id is carried in Consent.identifier."

* identifier 1..* MS
* identifier ^slicing.discriminator[0].type = #value
* identifier ^slicing.discriminator[0].path = "system"
* identifier ^slicing.rules = #open
* identifier ^slicing.description = "Sliced on the identifier system so the SHL session id is required and validatable."
* identifier contains shlSession 1..1 MS
* identifier[shlSession].system 1..1
* identifier[shlSession].system = $shlSessionSystem (exactly)
* identifier[shlSession].value 1..1
* identifier[shlSession] ^short = "SHL session id"
* identifier[shlSession] ^definition = "The id of the SMART Health Link session this Consent mirrors, in the proxy's SHL session store."

* category ^slicing.discriminator[0].type = #value
* category ^slicing.discriminator[0].path = "coding.system"
* category ^slicing.rules = #open
* category ^slicing.description = "Sliced so the SMART Health Link marker is required on every share."
* category contains shareMarker 1..1 MS
* category[shareMarker] = ProxySmartConsentCategory#smart-health-link (exactly)
* category[shareMarker] ^short = "SMART Health Link share marker"

* obeys mhc-share-permit
* sourceAttachment MS
* sourceAttachment ^short = "The share as the patient labelled it"
* provision.period 1..1 MS
* provision.period.end 1..1 MS
* provision.actor 1..* MS
* provision.actor ^short = "Whoever holds the link, as information recipient"
* provision.provision 1..* MS
* provision.provision.class ^short = "Resource classes a scoped share exposes; a whole-record share lists none"
