import "@kattebak/typespec-rust-emitter";
import "@typespec/http";

import "../scalars/string.tsp";

using Kattebak.Rust;

namespace RemitImap;

@doc("""
  The caller's own settings: choices that belong to the person rather than to
  one mail account. Each field is stored as an `AccountSetting` row of the
  account config and read back here, so a setting added later is one more
  field on this resource rather than one more operation.
  """)
model UserSettingsResponse {
  @doc("The account calendar invitations, updates and cancellations go out from unless the event editor picks another: the one the reader chose while it still sends mail, otherwise the account an event is on — for a new event, the first account of the account config that sends mail, since a calendar belongs to the account config rather than to one account. Absent only when no account sends mail.")
  defaultInvitationSenderAccountId?: UUID;

  @doc("Whether `defaultInvitationSenderAccountId` is the reader's own choice rather than the account an event is on.")
  defaultInvitationSenderChosen: boolean;

  @doc("Every classification provider the reader can pick.")
  classificationPresets: ClassificationPreset[];

  @doc("The classification provider in effect, `Unrunnable` when one is chosen but cannot run, or `NotConfigured`.")
  classification: ClassificationSettings;

  @doc("How Remit acts on spam verdicts.")
  spam: SpamSettings;
}

@doc("A change to the caller's settings. Every field is optional and absence means untouched.")
model UpdateUserSettingsInput {
  @doc("The account that calendar invitations go out from by default. Refused (400 `unknown_sender`) when it is not one of your accounts that sends mail. `clearDefaultInvitationSender` takes the choice back.")
  defaultInvitationSenderAccountId?: UUID;

  @doc("The classification provider, the service that sorts your mail into categories. Saving another one deletes the saved key, model and base URL. Without it, the classification settings below are for the provider in use, whether you saved it or it is the default of this server.")
  classificationPresetId?: ClassificationPresetId;

  @doc("The model that the classification provider uses. Empty deletes the saved one, and the default is used again.")
  classificationModel?: string;

  @doc("The address of the classification provider, a base URL with http or https. Empty deletes the saved one, and the default is used again. Another address deletes the saved key, so send `classificationApiKey` with it. Refused (400 `invalid_classification_base_url`) when it is not a URL, or when there is no address left: none saved, and no default.")
  classificationBaseUrl?: string;

  @doc("The API key of the classification provider. It is saved encrypted and never shown again. Refused (400 `classification_api_key_required`) when the provider needs a key and there is none for this address, saved or as the default of this server.")
  classificationApiKey?: string;

  @doc("Turn sorting mail into categories by the provider on or off. Off, the provider and its key stay saved. Turning it on is refused (400 `classification_not_configured`) when there is no provider.")
  classificationEnabled?: boolean;

  @doc("How many times a day (UTC) the classification provider may be asked, for each mail account. Needs a provider, saved or the default of this server.")
  @minValue(1)
  classificationDailyLimit?: int32;

  @doc("What happens with mail that is judged to be spam (a `Junk` verdict of kind `Spam`): it goes to Junk, or only gets a label. This is for mail that arrives from now on.")
  spamPlacementSpam?: SpamLabelPlacement;

  @doc("What happens with mail that is judged to be phishing (a `Junk` verdict of kind `Phishing`): it goes to Junk, or only gets a label. This is for mail that arrives from now on.")
  spamPlacementPhishing?: SpamLabelPlacement;
}

@doc("What a sign-in at OpenRouter gave the app, to swap for a key.")
model ConnectOpenRouterInput {
  @doc("The `code` that OpenRouter put in the return address. It works once, for ten minutes.")
  @minLength(1)
  code: string;

  @doc("The PKCE verifier that the app made before it sent the browser to OpenRouter.")
  @minLength(43)
  @maxLength(128)
  codeVerifier: string;
}

@doc("A classification preset that has a known price per million input tokens.")
model ClassificationPriced {
  state: "Priced";

  @doc("ISO 4217 currency of `perMillionInputTokens`.")
  currency: "USD";

  @doc("Price of one million input tokens. Output tokens are not charged.")
  perMillionInputTokens: float64;
}

@doc("A classification preset with no price to show: self-hosted, or a price the provider sets per model.")
model ClassificationNoPrice {
  state: "NoPrice";
}

union ClassificationPrice {
  priced: ClassificationPriced,
  noPrice: ClassificationNoPrice,
}

@doc("A classification provider the reader can pick.")
model ClassificationPreset {
  presetId: ClassificationPresetId;
  label: string;
  group: ClassificationPresetGroup;
  adapterShape: ClassificationAdapterShape;

  @doc("The base URL used when the reader leaves it empty. Absent when a save has to name one in `classificationBaseUrl`.")
  defaultBaseUrl?: string;

  @doc("The model used when the reader leaves it empty.")
  defaultModel: string;

  @doc("Whether a save needs `classificationApiKey`.")
  needsKey: boolean;

  price: ClassificationPrice;
}

@doc("No classification provider is saved, so classification is off.")
model ClassificationNotConfigured {
  state: "NotConfigured";
}

@doc("Where each classification setting's value comes from.")
model ClassificationSources {
  presetId: ClassificationValueSource;
  `model`: ClassificationValueSource;
  baseUrl: ClassificationValueSource;

  @doc("`Saved` for a key the reader saved, `Deployment` for the deployment's key, `Default` for no key.")
  apiKey: ClassificationValueSource;

  enabled: ClassificationValueSource;
  dailyLimit: ClassificationValueSource;
}

@doc("The classification provider in effect, saved or inherited from the deployment. No API key is ever returned.")
model ClassificationConfigured {
  state: "Configured";
  presetId: ClassificationPresetId;
  `model`: string;
  baseUrl: string;

  @doc("Whether classification runs.")
  enabled: boolean;

  @doc("The most classification calls per mail account per UTC day.")
  dailyLimit: int32;

  @doc("Where each value comes from. A reader overrides one field by saving it, and inherits it again by saving it empty.")
  sources: ClassificationSources;

  @doc("Today's provider calls, one row per mail account of the account config.")
  usage: ClassificationUsage[];
}

@doc("A classification provider is chosen but cannot run, so classification is off.")
model ClassificationUnrunnable {
  state: "Unrunnable";
  presetId: ClassificationPresetId;
  reason: ClassificationUnrunnableReason;
}

@doc("The cost of today's calls, counting each call as 1,500 input tokens at the preset's price.")
model ClassificationCostPriced {
  state: "Priced";

  @doc("ISO 4217 currency of `amount`.")
  currency: "USD";

  amount: float64;
}

union ClassificationCost {
  priced: ClassificationCostPriced,
  noPrice: ClassificationNoPrice,
}

@doc("One mail account's classification calls today.")
model ClassificationUsage {
  accountId: UUID;

  @doc("Provider calls made today (UTC). Test calls do not count.")
  calls: int32;

  @doc("The most calls this mail account makes per UTC day.")
  dailyLimit: int32;

  @doc("When `calls` restarts at zero: the next 00:00 UTC.")
  resetsAt: utcDateTime;

  cost: ClassificationCost;
}

union ClassificationSettings {
  notConfigured: ClassificationNotConfigured,
  configured: ClassificationConfigured,
  unrunnable: ClassificationUnrunnable,
}

@doc("The classification provider form as it stands, saved or not.")
model ClassificationTestInput {
  presetId: ClassificationPresetId;

  @doc("The model to try. Empty means the default one.")
  `model`: string;

  @doc("The address of the provider, a base URL with http or https. Empty means the default one.")
  baseUrl: string;

  @doc("The API key of the provider. Empty means the key that is saved for this provider and address, or the key of this server when both are the default of this server.")
  apiKey: string;
}

@doc("The provider classified the sample message.")
model ClassificationTestPassed {
  state: "Passed";

  @doc("How long the provider call took, in milliseconds.")
  latencyMs: int32;

  @doc("The label the provider chose for the sample message.")
  label: ClassificationLabel;

  @doc("The provider's confidence in `label`, between 0 and 1.")
  confidence: float64;
}

@doc("The provider call gave no usable answer.")
model ClassificationTestFailed {
  @failsWhen("Failed")
  state: "Failed";

  @doc("How long the provider call took, in milliseconds.")
  latencyMs: int32;

  @doc("The HTTP status the provider answered with. Absent when no answer arrived.")
  status?: int32;

  kind: ClassificationFailureKind;

  @doc("The form field to change. Absent when no field can fix it: no credit, a rate limit or a provider error.")
  field?: ClassificationField;

  @doc("What to change so the next test passes.")
  fix: string;
}

union ClassificationTestResponse {
  passed: ClassificationTestPassed,
  failed: ClassificationTestFailed,
}
