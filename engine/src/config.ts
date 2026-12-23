// Every tunable number in one place. Defaults below; override any of them in
// ~/.openvelocity/config.json (or the file named by OV_CONFIG), e.g. {"maxRounds": 100}.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULTS = {
  /** Character budget each for earlier dialogue and recent action results. */
  contextChars: 6000,
  /** Model rounds per request before stopping, however well it goes. */
  maxRounds: 60,
  /** Rounds in a row in which nothing on screen changes before giving up. */
  stuckRounds: 8,
  /** Most accessibility elements shown to the model per round. */
  maxElements: 150,
  /** Screenshot sent to image-capable models every round: width in pixels (0 = never send). */
  screenshotWidth: 1280,
  /** OpenCode only: a model that takes much longer than it usually does is asked again in parallel, and the first answer counts.
   * This long is waited while its usual time is not known yet (0 = never ask twice). */
  hedgeMs: 25_000,
  /** Actions accepted from one model reply. */
  maxActionsPerRound: 40,
  /** Times a preference question is sent back to the agent to decide itself. */
  questionPushbacks: 2,
  /** Times "done" is refused when the screen didn't change. */
  verifyPushbacks: 2,
  /** Re-read the UI after this delay before asking the planner to recover. */
  settleMs: 220,
  /** Longest wait for a new view after opening a link or pressing Return. */
  loadMs: 2500,
  /** ... and only this long when nothing changes and nothing is loading. */
  quietMs: 1200,
  /** For models with short instructions: wait this much longer for the second look at what was entered. */
  reviewWaitMs: 1500,
  /** After a click that changes nothing, look again after this long. */
  clickMs: 700,
  /** Longest deliberate wait the model may ask for (something has to finish first). */
  maxWaitMs: 60_000,
  /** Local visual comparison thresholds (channel delta, path coverage and region coverage). */
  pixelDelta: 24,
  pathCoverage: 0.35,
  /** How far (screen points) a drawn line may sit from the requested path: apps smooth strokes. */
  pathRadius: 8,
  regionCoverage: 0.01,
  /** Characters of research results / page text passed to the model. */
  researchChars: 1800,
  readChars: 3500,
  /** Live mode: wait this long for the rest of an unfinished sentence. */
  waitForRestMs: 4000,
  /** Live mode: seconds of silence that end a sentence. */
  micSilenceSeconds: 1.5,
  /** Live mode: speech continues the open conversation, unless it has been quiet for this long. */
  followUpMs: 12 * 3600_000,
  /** Earlier tasks a new one knows about: how many, and for how long. */
  recentTasks: 6,
  recentTaskHours: 72,
  /** Memory: lessons given to the model per round, and the score at which a lesson is dropped. */
  lessonsPerRound: 8,
  /** Memory: facts about the user given to the model, and notes kept per conversation. */
  factsAboutUser: 12,
  /** Memory: rules learned about one model, given only to it. */
  rulesPerModel: 4,
  conversationNotes: 20,
  lessonDropScore: -2,
  /** Logs: days to keep. */
  logKeepDays: 14,
};

export type Config = typeof DEFAULTS;

function load(): Config {
  const file = process.env.OV_CONFIG ?? path.join(os.homedir(), ".openvelocity", "config.json");
  try {
    const user = JSON.parse(fs.readFileSync(file, "utf8"));
    const out = { ...DEFAULTS };
    for (const k of Object.keys(DEFAULTS) as (keyof Config)[]) if (typeof user[k] === "number" && Number.isFinite(user[k])) (out as any)[k] = user[k];
    return out;
  } catch { return { ...DEFAULTS }; }
}

/** Current settings (read once; restart the engine after editing the file). */
export const config: Config = load();
