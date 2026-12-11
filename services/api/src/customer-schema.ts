export const customerSchema = `
  scalar GeoJSON
  scalar Answers
  type MailingAddress { addressLine:String,line2:String,city:String,region:String,postalCode:String,countryCode:String }
  input BillingAddressInput { addressLine:String!,line2:String,city:String!,region:String,postalCode:String,countryCode:String! }
  type ClientSummary { id:ID!,displayName:String!,kind:String!,lifecycle:String!,archived:Boolean!,revision:Int!,leadSourceId:ID,billingAddress:MailingAddress }
  type ClientDetail { id:ID!,displayName:String!,kind:String!,lifecycle:String!,archived:Boolean!,revision:Int!,leadSourceId:ID,billingAddress:MailingAddress,
    contacts:[ClientContact!]!,properties:[ClientProperty!]!,tags:[String!]!,attributions:[Attribution!]! }
  type ClientContact { id:ID!,revision:Int!,displayName:String!,roleLabel:String,billingContact:Boolean!,hubAccess:Boolean!,
      emailAllowed:Boolean!,smsAllowed:Boolean!,methods:[ContactMethod!]! }
  type ContactMethod { id:ID!,kind:String!,value:String!,label:String,primary:Boolean! }
  type ClientProperty { archivedAt:String, id:ID!,revision:Int!,clientId:ID!,label:String,addressLine:String!,city:String!,region:String,
      postalCode:String,countryCode:String!,latitude:Float,longitude:Float,contactIds:[ID!]! }
  type LeadSource { id:ID!,name:String!,origin:String! }
  type Attribution { source:String,medium:String,campaign:String,term:String,content:String }
  input AttributionInput { source:String,medium:String,campaign:String,term:String,content:String }
  input ContactMethodInput { kind:String!,value:String!,label:String,primary:Boolean }
  input ContactInput { displayName:String!,roleLabel:String,billingContact:Boolean,hubAccess:Boolean,
    emailAllowed:Boolean,smsAllowed:Boolean,methods:[ContactMethodInput!] }
  input CreateClientContactInput { clientId:ID!,requestId:ID!,displayName:String!,roleLabel:String,billingContact:Boolean,
    hubAccess:Boolean,emailAllowed:Boolean,smsAllowed:Boolean,methods:[ContactMethodInput!] }
  input CreateClientInput { requestId:ID!,displayName:String!,kind:String!,lifecycle:String,contact:ContactInput,
    leadSourceId:ID,billingAddress:BillingAddressInput,attribution:AttributionInput }
  input EditClientInput { requestId:ID!,clientId:ID!,expectedRevision:Int!,displayName:String!,kind:String!,leadSourceId:ID,billingAddress:BillingAddressInput }
  input SetClientArchivedInput { requestId:ID!,clientId:ID!,expectedRevision:Int!,archived:Boolean! }
  input CreatePropertyInput { requestId:ID!,clientId:ID!,label:String,addressLine:String!,city:String!,region:String,
    postalCode:String,countryCode:String!,latitude:Float,longitude:Float }
  input UpdatePropertyInput { requestId:ID!,clientId:ID!,propertyId:ID!,expectedRevision:Int!,label:String,addressLine:String!,city:String!,region:String,
    postalCode:String,countryCode:String!,latitude:Float,longitude:Float }
  input UpdateClientContactInput { clientId:ID!,requestId:ID!,contactId:ID!,expectedRevision:Int!,displayName:String!,roleLabel:String,billingContact:Boolean,
    hubAccess:Boolean,emailAllowed:Boolean,smsAllowed:Boolean,methods:[ContactMethodInput!] }
  type HubInviteResult { accepted:Boolean! }
  type HubPreviewResult { sessionToken:String!,expiresAt:String!,preview:Boolean! }
  input HubContactInput { clientId:ID!,contactId:ID! }
  type InquiryReference { id:ID! }
  input RecordInquiryInput { commandId:ID!,clientId:ID!,propertyId:ID,summary:String! }
  input AssignPropertyContactInput { requestId:ID!,clientId:ID!,propertyId:ID!,contactId:ID!,billingContact:Boolean }
  input SetContactMethodsInput { requestId:ID!,clientId:ID!,contactId:ID!,methods:[ContactMethodInput!]! }
  input ArchivePropertyInput {requestId:ID!,clientId:ID!,propertyId:ID!,expectedRevision:Int!}
  input SaveLeadSourceInput { requestId:ID!,name:String! }
  input BulkTagClientsInput { requestId:ID!,clientIds:[ID!]!,add:[String!]!,remove:[String!]! }
  input ConvertLeadInput { requestId:ID!,clientId:ID! }

  input FormQuestionInput { id:ID!,label:String!,kind:String!,required:Boolean,choices:[String!] }
  input FormPageInput { heading:String!,questions:[FormQuestionInput!]! }
  input WorkWindowInput { memberId:ID!,isoWeekday:Int!,localStart:String!,localEnd:String! }
  extend type Query { bookingRadiusCenter(line:String!,city:String!,region:String,postalCode:String):Answers! }
  input ServiceRadiusInput { latitude:Float!,longitude:Float!,miles:Float! }
  input PublishBookingFormInput { commandId:ID!,formId:ID,expectedVersion:Int,name:String!,slug:String!,bookingType:String!,
    approvalRequired:Boolean,accentColor:String,logoUpload:String,timezone:String!,pages:[FormPageInput!]!,serviceIds:[ID!],serviceArea:GeoJSON,serviceRadius:ServiceRadiusInput,allowedPostalCodes:[String!],
    workWindows:[WorkWindowInput!],leadMinutes:Int,slotIntervalMinutes:Int,isDefault:Boolean,visibleInHub:Boolean }
  type PublishedForm { formId:ID!,version:Int!,token:String! }
  type IntakeRequest { id:ID!,summary:String!,status:String!,clientId:ID!,propertyId:ID,createdAt:String!,duplicateCandidateCount:Int! }
  type IntakeUpload { id:ID, assetId:ID, questionId:ID, name:String, mimeType:String!, byteCount:Int }
  type IntakeCandidate {id:ID!,name:String!,contact:String,address:String}
  type IntakeTarget {target:String!,targetId:ID!}
  type IntakeSchedulingForm {id:ID!,name:String!,bookingType:String!}
  type IntakeRequestDetail { id:ID!,summary:String!,status:String!,clientId:ID!,propertyId:ID,createdAt:String!,duplicateCandidateCount:Int!,
    questionLabels:Answers!,formId:ID,conversion:IntakeTarget,duplicateCandidates:[IntakeCandidate!]!,schedulingForms:[IntakeSchedulingForm!]!,hasServices:Boolean!,answers:Answers!,uploads:[IntakeUpload!]!,duplicateCandidateIds:[ID!]! }
  type IntakeConversion { requestId:ID!,targetId:ID!,target:String! }
  type IntakeReview { id:ID!,status:String! }
  input ConvertRequestInput { requestId:ID!,target:String!,startsAt:String,memberId:ID,formId:ID,commandId:ID }
  input ReviewIntakeRequestInput { requestId:ID!,action:String!,candidateClientId:ID }
  input SetBookableServiceInput { commandId:ID!,serviceId:ID,name:String!,description:String,
    unitPriceMinor:String!,durationMinutes:Int!,quantityAllowed:Boolean!,published:Boolean! }
  type BookableService { id:ID!,name:String!,unitPriceMinor:String!,currency:String!,durationMinutes:Int!,quantityAllowed:Boolean!,published:Boolean! }
  type BookingConfirmation { requestId:ID!,status:String!,jobId:ID,visitId:ID,assessmentId:ID,scheduleItemId:ID,startsAt:String,endsAt:String,timezone:String }
  input ScheduleAssessmentInput { requestId:ID!,commandId:ID!,startsAt:String!,memberId:ID,formId:ID }
  input ReviewAssessmentBookingInput { requestId:ID!,approve:Boolean!,commandId:ID! }
  input CompleteAssessmentInput { requestId:ID!,commandId:ID! }
  extend type Query {
    clientActions(clientId:ID!):[String!]!
    staffClientDirectory(search:String,view:String,offset:Int,tag:String):Answers!
    clientDirectory(search:String,archived:Boolean,limit:Int,afterId:ID,tag:String):[ClientSummary!]!
    clientDetail(clientId:ID!,includeArchivedProperties:Boolean):ClientDetail!
    leadSources:[LeadSource!]!
    duplicateCandidates(email:String,phone:String):[ClientSummary!]!
    intakeRequests(limit:Int,afterId:ID,bucket:String):[IntakeRequest!]!
    requestSchedulingSlots(requestId:ID!,formId:ID!,fromDay:String!,assessment:Boolean!):[String!]!
    intakeRequest(requestId:ID!):IntakeRequestDetail!
    bookingConfirmation(requestId:ID!):BookingConfirmation
    bookableServices(formId:ID):[BookableService!]!
  }
  extend type Mutation {
    issueHubInvitation(input:HubContactInput!):HubInviteResult!
    startHubPreview(input:HubContactInput!):HubPreviewResult!
    createClient(input:CreateClientInput!):ClientSummary!
    editClient(input:EditClientInput!):ClientSummary!
    setClientArchived(input:SetClientArchivedInput!):ClientSummary!
    createProperty(input:CreatePropertyInput!):ClientProperty!
    createClientContact(input:CreateClientContactInput!):ClientContact!
    assignPropertyContact(input:AssignPropertyContactInput!):Boolean!
    updateProperty(input:UpdatePropertyInput!):ClientProperty!
    updateClientContact(input:UpdateClientContactInput!):ClientContact!
    recordInquiry(input:RecordInquiryInput!):InquiryReference!
    setContactMethods(input:SetContactMethodsInput!):ClientContact!
    saveLeadSource(input:SaveLeadSourceInput!):LeadSource!
    archiveProperty(input:ArchivePropertyInput!):ClientProperty!
    restoreProperty(input:ArchivePropertyInput!):ClientProperty!
    bulkTagClients(input:BulkTagClientsInput!):Int!
    convertLead(input:ConvertLeadInput!):ClientSummary!
    publishBookingForm(input:PublishBookingFormInput!):PublishedForm!
    convertRequest(input:ConvertRequestInput!):IntakeConversion!
    reviewIntakeRequest(input:ReviewIntakeRequestInput!):IntakeReview!
    setBookableService(input:SetBookableServiceInput!):BookableService!
    scheduleAssessment(input:ScheduleAssessmentInput!):BookingConfirmation!
    completeAssessment(input:CompleteAssessmentInput!):BookingConfirmation!
    reviewAssessmentBooking(input:ReviewAssessmentBookingInput!):BookingConfirmation!
  }
`;
