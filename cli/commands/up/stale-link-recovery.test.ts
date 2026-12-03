import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import {
  DEPLOYMENT_ERROR,
  INVALID_ARGUMENT,
  PROJECT_LINK_STALE,
  RESOURCE_NOT_FOUND,
} from "veryfront/errors";
import type { ResolvedConfig } from "#cli/shared/config";
import type { ProjectTargetRef } from "../../shared/project-resolution.ts";
import {
  isStaleProjectLinkError,
  offerStaleLinkRecovery,
  recoverStaleProjectLink,
} from "./stale-link-recovery.ts";

const CONFIG: ResolvedConfig = {
  apiUrl: "https://api.recovery.test",
  apiToken: "<TOKEN>",
  projectSlug: "gone-app",
  projectId: "project-gone",
};

const STALE = PROJECT_LINK_STALE.create({ detail: 'Project "gone-app" was not found.' });

/** Answers prompts in order and records each question. */
function scriptedPrompt(answers: string[]) {
  const questions: string[] = [];
  return {
    questions,
    prompt: (question: string) => {
      questions.push(question);
      return Promise.resolve(answers.shift() ?? "");
    },
  };
}

/** A link step that fails for each listed reference and links any other one. */
function fakeLink(failures: Record<string, Error> = {}) {
  const references: string[] = [];
  return {
    references,
    link: (input: { reference: string }): Promise<ProjectTargetRef> => {
      references.push(input.reference);
      const failure = failures[input.reference];
      if (failure) return Promise.reject(failure);
      return Promise.resolve({ id: `id-${input.reference}`, slug: input.reference });
    },
  };
}

describe("stale-link recovery", () => {
  const originalLog = console.log;
  const originalInfo = console.info;
  const originalWarn = console.warn;
  const originalError = console.error;

  beforeEach(() => {
    console.log = () => {};
    console.info = () => {};
    console.warn = () => {};
    console.error = () => {};
  });

  afterEach(() => {
    console.log = originalLog;
    console.info = originalInfo;
    console.warn = originalWarn;
    console.error = originalError;
  });

  it("recognizes only the stale-link error", () => {
    assertEquals(isStaleProjectLinkError(STALE), true);
    assertEquals(isStaleProjectLinkError(DEPLOYMENT_ERROR.create({ detail: "x" })), false);
    assertEquals(isStaleProjectLinkError(new Error("project-link-stale")), false);
  });

  it("links the slug the person names and reports linked", async () => {
    const { prompt, questions } = scriptedPrompt(["e", "live-app"]);
    const { link, references } = fakeLink();
    let unlinked = false;

    const outcome = await recoverStaleProjectLink("/project", CONFIG, STALE, {
      prompt,
      link,
      unlink: () => {
        unlinked = true;
        return Promise.resolve();
      },
    });

    assertEquals(outcome, "linked");
    assertEquals(references, ["live-app"]);
    assertEquals(questions.length, 2);
    assertEquals(unlinked, false);
  });

  it("accepts the long answer for an existing project", async () => {
    const { prompt } = scriptedPrompt(["Existing", "live-app"]);
    const outcome = await recoverStaleProjectLink("/project", CONFIG, STALE, {
      prompt,
      link: fakeLink().link,
    });
    assertEquals(outcome, "linked");
  });

  it("asks again after a slug that is missing or malformed", async () => {
    const { prompt } = scriptedPrompt(["e", "someone-elses-app", "../bad", "live-app"]);
    const { link, references } = fakeLink({
      "someone-elses-app": RESOURCE_NOT_FOUND.create({ detail: "not found" }),
      "../bad": INVALID_ARGUMENT.create({ detail: "not a slug" }),
    });

    const outcome = await recoverStaleProjectLink("/project", CONFIG, STALE, { prompt, link });

    assertEquals(outcome, "linked");
    assertEquals(references, ["someone-elses-app", "../bad", "live-app"]);
  });

  it("stops on any other failure while linking", async () => {
    const { prompt } = scriptedPrompt(["e", "live-app"]);
    const failure = new Error("disk full");
    const { link } = fakeLink({ "live-app": failure });

    const error = await assertRejects(() =>
      recoverStaleProjectLink("/project", CONFIG, STALE, { prompt, link })
    );
    assertEquals(error, failure);
  });

  it("cancels when the slug is left blank", async () => {
    const { prompt } = scriptedPrompt(["e", "  "]);
    const { link, references } = fakeLink();
    const outcome = await recoverStaleProjectLink("/project", CONFIG, STALE, { prompt, link });
    assertEquals(outcome, "cancelled");
    assertEquals(references, []);
  });

  for (const answer of ["n", "new"]) {
    it(`unlinks the directory for "${answer}"`, async () => {
      const { prompt } = scriptedPrompt([answer]);
      const unlinked: string[] = [];
      const outcome = await recoverStaleProjectLink("/project", CONFIG, STALE, {
        prompt,
        unlink: (projectDir) => {
          unlinked.push(projectDir);
          return Promise.resolve();
        },
      });
      assertEquals(outcome, "unlinked");
      assertEquals(unlinked, ["/project"]);
    });
  }

  for (const answer of ["", "c", "anything else"]) {
    it(`changes nothing for the answer "${answer}"`, async () => {
      const { prompt } = scriptedPrompt([answer]);
      const { link, references } = fakeLink();
      const outcome = await recoverStaleProjectLink("/project", CONFIG, STALE, {
        prompt,
        link,
        unlink: () => Promise.reject(new Error("unexpected unlink")),
      });
      assertEquals(outcome, "cancelled");
      assertEquals(references, []);
    });
  }
});

describe("offerStaleLinkRecovery", () => {
  const run = {
    projectDir: "/project",
    config: CONFIG,
    sourceUploaded: false,
    unattended: false,
  };

  function neverAsked() {
    return {
      canPrompt: () => true,
      prompt: () => Promise.reject(new Error("unexpected prompt")),
    };
  }

  const originalLog = console.log;
  const originalWarn = console.warn;
  beforeEach(() => {
    console.log = () => {};
    console.warn = () => {};
  });
  afterEach(() => {
    console.log = originalLog;
    console.warn = originalWarn;
  });

  it("asks when a person can answer a stale-link failure", async () => {
    const outcome = await offerStaleLinkRecovery(STALE, run, {
      canPrompt: () => true,
      prompt: () => Promise.resolve("c"),
    });
    assertEquals(outcome, "cancelled");
  });

  it("does not ask for a folder that had no project", async () => {
    assertEquals(await offerStaleLinkRecovery(STALE, { ...run, config: null }, neverAsked()), null);
  });

  it("does not ask once source was uploaded", async () => {
    assertEquals(
      await offerStaleLinkRecovery(STALE, { ...run, sourceUploaded: true }, neverAsked()),
      null,
    );
  });

  it("does not ask in JSON, dry-run or forced runs", async () => {
    assertEquals(
      await offerStaleLinkRecovery(STALE, { ...run, unattended: true }, neverAsked()),
      null,
    );
  });

  it("does not ask about other failures", async () => {
    const error = DEPLOYMENT_ERROR.create({ detail: "build failed" });
    assertEquals(await offerStaleLinkRecovery(error, run, neverAsked()), null);
  });

  it("does not ask when nobody can answer", async () => {
    assertEquals(
      await offerStaleLinkRecovery(STALE, run, { ...neverAsked(), canPrompt: () => false }),
      null,
    );
  });
});
