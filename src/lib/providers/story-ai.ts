import "../server-guard";
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { env } from "../config/env";
import { aiStorySchema, type AiStory, type StoryInput } from "../book/manuscript";
import { THEMES } from "../book/themes";
import { PermanentError, ProviderHttpError, RetryableError } from "../errors";

export interface StoryProvider {
  id: "anthropic";
  estimateCostCents(input: StoryInput): number;
  generate(input: StoryInput, signal?: AbortSignal): Promise<{ story: AiStory; usage: { inputTokens: number; outputTokens: number }; model: string }>;
}

const SYSTEM_PROMPT = `You write original, warm, age-appropriate personalized picture-book stories for young children.
Rules you must follow:
- The named child is the hero of every story page. Use the child's first name exactly as given (same spelling and capitalization).
- Pronouns: follow the pronoun instruction exactly. If told "name only", never use he/she/him/her/his/hers/they/them/their for the child — repeat the name or rephrase.
- Gentle, inclusive and reassuring. Nothing frightening, violent, unsafe to imitate, romantic, commercial, or discriminatory. No peril that is not resolved kindly on the same page.
- 100% original. Do not use or allude to existing franchises, trademarked or copyrighted characters, brands, songs, or any living author or illustrator's style or catchphrases.
- Short, simple sentences suited to the reading level. Each story page has at most 45 words.
- Each sceneDescription describes what the illustration shows (setting, action, other characters), not art style; never describe the child's real appearance beyond what is given.
- Return only the requested JSON.`;

export class AnthropicStoryProvider implements StoryProvider {
  id = "anthropic" as const;
  private client: Anthropic;
  constructor(apiKey = env().ANTHROPIC_API_KEY, private model = env().ANTHROPIC_MODEL) {
    if (!apiKey) throw new PermanentError("ANTHROPIC_API_KEY is not configured");
    this.client = new Anthropic({ apiKey, maxRetries: 0, timeout: 240_000 });
  }

  /** Conservative estimate at Claude Opus 5.5 list prices ($4/MTok in, $20/MTok out); settled from real usage after. */
  estimateCostCents(input: StoryInput) {
    const inTok = 1500;
    const outTok = 400 + input.storyPageCount * 120 + 2000; // includes adaptive thinking headroom
    return Math.ceil((inTok * 4 + outTok * 20) / 10_000);
  }

  static costCents(model: string, usage: { inputTokens: number; outputTokens: number }) {
    const [inP, outP] = model.includes("haiku") ? [0.1, 0.5] : model.includes("sonnet") ? [2, 10] : model.includes("fable") ? [8, 40] : [4, 20];
    return Math.ceil((usage.inputTokens * inP + usage.outputTokens * outP) / 10_000);
  }

  async generate(input: StoryInput, signal?: AbortSignal) {
    const theme = THEMES[input.theme];
    const pronounRule =
      input.pronouns === "name_only"
        ? "name only (no pronouns for the child)"
        : input.pronouns === "they"
          ? "they/them/their"
          : input.pronouns === "she"
            ? "she/her/her"
            : "he/him/his";
    const user = [
      `Child's first name: ${input.childFirstName}`,
      `Pronouns for the child: ${pronounRule}`,
      `Age range: ${input.ageRange} years (keep the reading level at or below US grade ${input.ageRange === "7-9" ? 3 : 2})`,
      `Theme: ${theme.label} — ${theme.concept}`,
      `Setting: ${theme.setting}`,
      input.favorites ? `Optional favorites to weave in gently: ${input.favorites}` : "",
      `Brand voice: ${input.brandVoice}`,
      `Language: ${input.language}`,
      `Write exactly ${input.storyPageCount} story pages, plus a title (max 60 characters, includes the child's name), a one-sentence premise, a two-sentence synopsis, a one-sentence dedication and a two-sentence back-cover blurb.`,
    ]
      .filter(Boolean)
      .join("\n");

    try {
      const res = await this.client.beta.messages.parse(
        {
          model: this.model,
          max_tokens: 16000,
          betas: ["server-side-fallback-2026-07-01"],
          fallbacks: "default",
          thinking: { type: "adaptive" },
          output_config: { effort: "medium", format: betaZodOutputFormat(aiStorySchema) },
          system: SYSTEM_PROMPT,
          messages: [{ role: "user", content: user }],
        },
        { signal },
      );
      if (res.stop_reason === "refusal") throw new PermanentError("The AI model declined this request. Edit the inputs or use the template writer.", "refusal");
      if (res.stop_reason === "max_tokens") throw new RetryableError("Story generation hit max_tokens");
      const story = res.parsed_output;
      if (!story) throw new RetryableError("Story output did not match the schema");
      if (story.storyPages.length !== input.storyPageCount) throw new RetryableError(`Expected ${input.storyPageCount} story pages, got ${story.storyPages.length}`);
      return { story, usage: { inputTokens: res.usage.input_tokens, outputTokens: res.usage.output_tokens }, model: res.model };
    } catch (err) {
      if (err instanceof Anthropic.RateLimitError) throw new ProviderHttpError("anthropic", "messages", 429, "rate limited", undefined, 30_000);
      if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) throw new PermanentError("Anthropic API key rejected");
      if (err instanceof Anthropic.BadRequestError) throw new PermanentError(`Anthropic rejected the request: ${err.message}`);
      if (err instanceof Anthropic.APIError && typeof err.status === "number") throw new ProviderHttpError("anthropic", "messages", err.status, err.message);
      throw err;
    }
  }
}
