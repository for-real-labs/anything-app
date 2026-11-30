import { SYSTEM } from "./generator.mjs";

export async function generateLegacyApp(
  prompt,
  previous,
  { key, model, fetcher = fetch }
) {
  const response = await fetcher("https://api.anthropic.com/v1/messages", {
    method: "POST",
    signal: AbortSignal.timeout(480000),
    headers: {
      "content-type": "application/json",
      "x-api-key": key,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model,
      max_tokens: 24000,
      system: SYSTEM,
      messages: [
        {
          role: "user",
          content: previous
            ? `Current app source:\n${previous}\n\nRequested change:\n${prompt}`
            : prompt,
        },
      ],
      tools: [
        {
          name: "deliver_app",
          description:
            "Return the complete working app, or explain why a request is inappropriate.",
          input_schema: {
            type: "object",
            properties: {
              title: { type: "string" },
              html: { type: "string" },
              refusal: { type: "string" },
            },
            required: ["title", "html"],
            additionalProperties: false,
          },
        },
      ],
      tool_choice: { type: "tool", name: "deliver_app" },
    }),
  });
  if (!response.ok) throw new Error(`AI service returned ${response.status}`);
  const data = await response.json();
  const app = data.content?.find(
    (b) => b.type === "tool_use" && b.name === "deliver_app"
  )?.input;
  if (app?.refusal)
    throw new Error("CONTENT_REFUSED: " + String(app.refusal).slice(0, 180));
  if (
    data.stop_reason === "max_tokens" ||
    !app ||
    typeof app.html !== "string" ||
    !app.html.trim() ||
    typeof app.title !== "string" ||
    app.html.length > 1500000
  )
    throw new Error("The app response was incomplete. Please try again.");
  return { title: app.title.slice(0, 100), html: app.html };
}
