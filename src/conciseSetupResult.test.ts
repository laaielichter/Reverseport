import { expect, it } from "vitest";

import type {
  SetupClientState,
  SetupResult,
} from "./application/SetupTypes.js";
import { conciseSetupResult } from "./cli/interactiveSetup.js";

const state = (
  name: "codex" | "cursor",
  detected: boolean,
): SetupClientState => ({
  client: { name, configPath: `/home/u/${name}` },
  detected,
  configured: false,
  status: detected ? "needs_configuration" : "missing",
});

const result = (changes: Partial<SetupResult> = {}): SetupResult => ({
  status: "ready",
  plannedActions: [],
  appliedActions: ["configured_codex"],
  clients: { codex: { status: "configured" } },
  doctor: {
    healthy: false,
    environment_healthy: false,
    scope: {
      mode: "explicit",
      clients: [],
      skill_clients: [],
      providers: [],
      skill: false,
      target: null,
    },
    availableProviders: [],
  },
  clientStates: [state("codex", true), state("cursor", false)],
  ...changes,
});

it("names the agents to restart and leaves out agents that are not there", () => {
  const concise = conciseSetupResult(result());
  expect(concise.next).toContain("Restart Codex");
  expect(concise.detectedAgents).toEqual([
    { name: "codex", configured: false },
  ]);
  expect(concise).not.toHaveProperty("doctor");
  expect(JSON.stringify(concise)).not.toContain("cursor");
});

it("advises a lasting installation when this copy is in a runner's cache", () => {
  const from = (entrypoint: string) =>
    conciseSetupResult(result(), entrypoint).advice;
  expect(
    from("/h/.npm/_npx/0a1b/node_modules/reverseport/scripts/rea.mjs"),
  ).toContain("npm install --global reverseport");
  expect(
    from(
      String.raw`C:\Users\u\npm-cache\_npx\0a1b\node_modules\reverseport\scripts\rea.mjs`,
    ),
  ).toContain("npm install --global reverseport");
  expect(
    from("/tmp/bunx-1000-reverseport@latest/node_modules/.bin/reverseport"),
  ).toContain("bun add --global reverseport");
  expect(
    from("/usr/lib/node_modules/reverseport/scripts/rea.mjs"),
  ).toBeUndefined();
});

it("says how to go on from an empty plan and from a failure", () => {
  expect(
    conciseSetupResult(result({ status: "planned", clients: {} })).next,
  ).toContain("--all-detected");
  const failed = conciseSetupResult(
    result({ status: "needs_human", remediation: "Close Codex first." }),
  );
  expect(failed.next).toBe("Close Codex first.");
  expect(failed).toHaveProperty("doctor");
});
