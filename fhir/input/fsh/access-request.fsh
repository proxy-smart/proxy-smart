CodeSystem: ProxySmartTaskType
Id: task-type
Title: "Proxy Smart Task Type"
Description: "Kinds of Task filed through Proxy Smart's consent app."
* ^url = "http://proxy-smart.dev/task-type"
* ^status = #active
* ^experimental = false
* ^caseSensitive = true
* ^content = #complete
* #access-request "Access Request" "A practitioner asks a patient for access to their record."

ValueSet: ProxySmartTaskTypeVS
Id: task-type-vs
Title: "Proxy Smart Task Types"
Description: "All kinds of Task filed through Proxy Smart's consent app."
* ^url = "http://proxy-smart.dev/ValueSet/task-type"
* ^status = #active
* ^experimental = false
* include codes from system ProxySmartTaskType

CodeSystem: ProxySmartTaskInput
Id: task-input
Title: "Proxy Smart Task Input"
Description: "The inputs of an access request: what the practitioner asks the patient to grant."
* ^url = "http://proxy-smart.dev/task-input"
* ^status = #active
* ^experimental = false
* ^caseSensitive = true
* ^content = #complete
* #resource-types "Resource types" "Comma-separated FHIR resource types the request asks for."
* #action "Action" "The consent action the request asks for, from ConsentGrantActionVS."
* #period-start "Period start" "The first day of the requested access."
* #period-end "Period end" "The last day of the requested access."

ValueSet: ProxySmartTaskInputVS
Id: task-input-vs
Title: "Proxy Smart Task Inputs"
Description: "All inputs of an access request."
* ^url = "http://proxy-smart.dev/ValueSet/task-input"
* ^status = #active
* ^experimental = false
* include codes from system ProxySmartTaskInput

CodeSystem: ProxySmartTaskOutput
Id: task-output
Title: "Proxy Smart Task Output"
Description: "The outputs of a decided access request."
* ^url = "http://proxy-smart.dev/task-output"
* ^status = #active
* ^experimental = false
* ^caseSensitive = true
* ^content = #complete
* #consent-reference "Consent reference" "The Consent the patient granted to fulfil the request."

ValueSet: ProxySmartTaskOutputVS
Id: task-output-vs
Title: "Proxy Smart Task Outputs"
Description: "All outputs of a decided access request."
* ^url = "http://proxy-smart.dev/ValueSet/task-output"
* ^status = #active
* ^experimental = false
* include codes from system ProxySmartTaskOutput

Profile: AccessRequestTask
Parent: Task
Id: access-request-task
Title: "Access Request Task"
Description: "A practitioner's request that a patient grant them access to their record, filed through the consent app. The patient approves it by granting a MaxHealthPractitionerGrant and pointing the request's consent-reference output at it."
* status MS
* intent = #order
* code 1..1 MS
* code = ProxySmartTaskType#access-request
* for 1..1 MS
* for only Reference(Patient)
* requester 1..1 MS
* requester only Reference(Practitioner)
* authoredOn 1..1 MS
* input ^slicing.discriminator.type = #pattern
* input ^slicing.discriminator.path = "type"
* input ^slicing.rules = #open
* input contains resourceTypes 1..1 MS and action 0..1 MS and periodStart 0..1 MS and periodEnd 0..1 MS
* input[resourceTypes].type = ProxySmartTaskInput#resource-types
* input[resourceTypes].value[x] only string
* input[action].type = ProxySmartTaskInput#action
* input[action].value[x] only string
* input[periodStart].type = ProxySmartTaskInput#period-start
* input[periodStart].value[x] only string
* input[periodEnd].type = ProxySmartTaskInput#period-end
* input[periodEnd].value[x] only string
* output ^slicing.discriminator.type = #pattern
* output ^slicing.discriminator.path = "type"
* output ^slicing.rules = #open
* output contains consentReference 0..1 MS
* output[consentReference].type = ProxySmartTaskOutput#consent-reference
* output[consentReference].value[x] only Reference(Consent)
