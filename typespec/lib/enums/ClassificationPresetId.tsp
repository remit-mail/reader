namespace RemitImap;

@doc("The classification provider, the service that sorts mail into categories. Each has a default model, and most have a default address.")
enum ClassificationPresetId {
  Jev: "Jev",
  Jina: "Jina",
  Mistral: "Mistral",
  Gemini: "Gemini",
  OpenAiCompatible: "OpenAiCompatible",
  Local: "Local",
}
