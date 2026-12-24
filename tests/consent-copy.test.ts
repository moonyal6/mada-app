import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// #266 (PR 266-0), T5-T7: static checks that the recording consent and the
// README say what the code does since #264/#265. Spec: the spec comment on
// #266. Whitespace is collapsed, so re-wrapping is free.
//
// Red on main by design until 266a merges: the old statements are still there
// and the new sentences are not.

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const collapsed = (file: string) => readFileSync(path.join(ROOT, file), "utf8").replace(/\s+/g, " ");

describe("#266: the consent wording and the README match deletion", () => {
  it("T5: VoiceBox.tsx has none of the old consent strings, in any branch", () => {
    const source = collapsed("components/session/VoiceBox.tsx");
    const old = ["خادم العيادة", "عند طلب المريض", "يبقى الملف الصوتي"];
    expect(
      old.filter((s) => source.includes(s)),
      "old strings still in VoiceBox.tsx",
    ).toEqual([]);
  });

  it("T6: the README has none of the old statements", () => {
    const readme = collapsed("README.md");
    const old = [
      "Audio stays on disk",
      "audio deletion workflow",
      "audio never leaves the clinic machine",
      "audio leaves the clinic to",
    ];
    expect(
      old.filter((s) => readme.includes(s)),
      "old statements still in README.md",
    ).toEqual([]);
  });

  it("T7: the README has the E1, E3 and E4 sentences and the E2 and E5 replacements", () => {
    const readme = collapsed("README.md");
    const needed = [
      // E1
      "Uploaded audio goes to `data/recordings/` and is deleted again: once a piece has been processed, or else by the scheduled cleanup 7 days after upload.",
      // E2
      "audio leaves the app server to OpenAI",
      "audio leaves the app server to Groq",
      "**audio is not sent to any outside service**",
      // E3
      "It calls the app server *خادم مدى*, and says each piece's audio is deleted from it once converted, or after 7 days at most if it can't be.",
      // E4
      "A piece's audio is deleted from the app server once it has been processed; audio that could not be processed is deleted 7 days after upload by the scheduled cleanup. The transcript text stays on the session.",
      // E5
      "Audio is held under `MADA_DATA_DIR/recordings` only until it is deleted (see Voice capture).",
    ];
    expect(
      needed.filter((s) => !readme.includes(s)),
      "sentences missing from README.md",
    ).toEqual([]);
  });
});
