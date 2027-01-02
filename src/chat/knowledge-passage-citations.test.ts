import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { ChatStreamEvent } from "./protocol.ts";
import {
  KnowledgePassageCitations,
  MAX_CITED_PASSAGE_LENGTH,
  readSearchKnowledgePassages,
  trimCitedPassage,
} from "./knowledge-passage-citations.ts";

const BOOK_PATH = "knowledge/source-01JF8Q2M7Z4K9X3V5N6B8C0D1E.md";
const UPLOAD_ID = "01JF8Q2M7Z4K9X3V5N6B8C0D1E";

// A 300-character search window, cut mid-word at both ends, as the API returns it.
const PULPIT_WINDOW = "he floor, seriously contract the already small area of the chapel, " +
  "the architect, it seemed, had acted upon the hint of Father Mapple, and finished the " +
  "pulpit without a stairs, substituting a perpendicular side ladder, like those used in " +
  "mounting a ship from a boat at sea. The wife of a whaling capt";

const PULPIT_PASSAGE = "…floor, seriously contract the already small area of the chapel, " +
  "the architect, it seemed, had acted upon the hint of Father Mapple, and finished the " +
  "pulpit without a stairs, substituting a perpendicular side ladder, like those used in " +
  "mounting a ship from a boat at sea…";

const CHAPEL_WINDOW = "Moreover, it was a whaleman's chapel, and the sea-captains came to it " +
  "before every voyage. The chaplain was a sailor in his youth and knew the harpoon well.";

/** A `veryfront__search_knowledge` result recorded from the Moby-Dick agent on staging. */
const SEARCH_RESULT = {
  data: [
    {
      path: BOOK_PATH,
      matched_fields: ["content"],
      frontmatter: [
        { key: "title", value: "Moby-Dick" },
        { key: "source_upload_id", value: UPLOAD_ID },
      ],
      passages: [
        { text: PULPIT_WINDOW, page: 52 },
        { text: CHAPEL_WINDOW, page: 51 },
      ],
    },
  ],
};

const toolNames = new Map([["search-1", "veryfront__search_knowledge"]]);
const toolNameOf = (toolCallId: string) => toolNames.get(toolCallId);

function run(events: ChatStreamEvent[]): ChatStreamEvent[] {
  const citations = new KnowledgePassageCitations();
  return events.flatMap((event) => citations.apply(event, toolNameOf));
}

function searchOutput(output: unknown = SEARCH_RESULT): ChatStreamEvent {
  return { type: "tool-output-available", toolCallId: "search-1", output };
}

function answer(...deltas: string[]): ChatStreamEvent[] {
  return [
    { type: "text-start", id: "text-1" },
    ...deltas.map((delta) => ({ type: "text-delta" as const, id: "text-1", delta })),
    { type: "text-end", id: "text-1" },
  ];
}

function answerEvents(text: string): ChatStreamEvent[] {
  return answer(text);
}

function textOf(events: ChatStreamEvent[]): string {
  return events.map((event) => event.type === "text-delta" ? event.delta : "").join("");
}

function sourcesOf(events: ChatStreamEvent[]) {
  return events.filter((event) => event.type === "source-document");
}

describe("chat/knowledge-passage-citations", () => {
  const station = "The field station code is TIDE-428.";
  const exact = (content: string, path = "knowledge/reef-log.md") => ({
    mode: "search",
    query: path,
    data: [{ path, matched_fields: ["path"], content }],
  });

  it("cites a quote from the document returned for a path, without publishing its other text", () => {
    const result = exact("Private notes.\n\n" + station + "\n\nOther observations.");
    for (const output of [result, { structuredContent: result }, JSON.stringify(result)]) {
      const events = run([searchOutput(output), ...answer(station)]);
      assertEquals(textOf(events), station + "[1]");
      const sources = sourcesOf(events);
      assertEquals(sources.length, 1);
      assertEquals(sources[0]?.title, "Reef log");
      assert(sources[0]?.passage?.includes("TIDE-428"));
      assert(!JSON.stringify(sources).includes("Private"));
      assert(!JSON.stringify(sources).includes("Other observations"));
      assert(!JSON.stringify(sources).includes("knowledge/"));
    }
  });

  it("cites a repeated phrase once near the end of a long document", () => {
    const content = "A quiet morning. ".repeat(1100) + station + " Unrelated. ".repeat(120) +
      station;
    const events = run([searchOutput(exact(content)), ...answer(station)]);
    assertEquals(textOf(events), station + "[1]");
    assertEquals(sourcesOf(events).length, 1);
    assert(sourcesOf(events)[0]?.passage?.includes("TIDE-428"));
    assert(!sourcesOf(events)[0]?.passage?.includes("Unrelated"));
  });

  it("bounds document indexing across lookups without displacing regular search hits", () => {
    const large = exact("A quiet morning at the field station. ".repeat(1000) + station);
    const other = exact(large.data[0]!.content, "knowledge/second.md");
    const documents = [
      searchOutput(large),
      searchOutput(other),
      searchOutput(exact(station, "knowledge/third.md")),
    ];
    assertEquals(sourcesOf(run([...documents, ...answer(station)])), []);
    const regular = {
      data: [{ path: "knowledge/third.md", passages: [{ text: station, page: 5 }] }],
    };
    const events = run([...documents, searchOutput(regular), ...answer(station)]);
    assertEquals(sourcesOf(events).map((source) => source.page), [5]);
  });

  it("keeps earlier quotes available when a duplicate lookup would exceed the budget", () => {
    const first = exact("A quiet morning. ".repeat(1200) + station);
    const second = exact(
      "The second report describes a different site. ".repeat(1000),
      "knowledge/second.md",
    );
    const events = run([
      searchOutput(first),
      searchOutput(second),
      searchOutput(first),
      ...answer(station),
    ]);
    assertEquals(textOf(events), station + "[1]");
  });

  it("cites both a ranked passage and a different exact quote in one sentence", () => {
    const phrase = "Early visitors should register before leaving the office";
    const regular = {
      data: [{ path: "knowledge/guide.md", passages: [{ text: phrase + ".", page: 5 }] }],
    };
    const events = run([
      searchOutput(regular),
      searchOutput(exact(station)),
      ...answer(phrase + ", and " + station),
    ]);
    assertEquals(sourcesOf(events).map((source) => source.title), ["Guide", "Reef log"]);
  });

  it("skips a cross-paragraph phrase when a later paragraph contains the quote", () => {
    const quote = "Marine researchers record coastal temperatures every morning before breakfast.";
    const content = quote.replace("researchers ", "researchers\n\n") + "\n\n" + quote;
    const events = run([searchOutput(exact(content)), ...answer(quote)]);
    assertEquals(textOf(events), quote + "[1]");
    assertEquals(sourcesOf(events)[0]?.passage, quote);
  });

  it("cites only the ranked source when it covers part of a longer quote", () => {
    const quote = "Marine researchers record coastal temperatures every morning before breakfast.";
    const exactOutput = exact(quote);
    const regular = {
      data: [{ path: exactOutput.query, passages: [{ text: quote.split(" before")[0], page: 5 }] }],
    };
    const events = run([searchOutput(regular), searchOutput(exactOutput), ...answer(quote)]);
    assertEquals(sourcesOf(events).map((source) => source.page), [5]);
  });

  it("cites two separate paragraphs from one document in the same sentence", () => {
    const first = "Marine researchers record coastal temperatures every morning";
    const content = first + ".\n\nDo not include this text.\n\n" + station;
    const events = run([searchOutput(exact(content)), ...answer(first + ", and " + station)]);
    assertEquals(sourcesOf(events).map((source) => source.passage), [first + ".", station]);
  });

  it("cites the complete quote when another paragraph shares its opening", () => {
    const prefix = "Marine researchers record coastal temperatures every ";
    const quote = prefix + "morning before breakfast.";
    for (const separator of [" ", "\n\n"]) {
      const content = prefix + "evening after dinner." + separator + quote;
      const events = run([searchOutput(exact(content)), ...answer(quote)]);
      assertEquals(sourcesOf(events).map((source) => source.passage), [quote]);
    }
  });

  it("keeps a lowercase quote at document edges intact without adding surrounding words", () => {
    const quote = "field researchers measure coastal water temperatures before sunrise";
    const events = run([searchOutput(exact(quote)), ...answer(quote)]);
    assertEquals(sourcesOf(events).map((source) => source.passage), [quote]);
  });

  it("checks newly appended text when the agent looks up the same file again", () => {
    const prefix = "A quiet morning at the field station.\n\n";
    const events = run([
      searchOutput(exact(prefix)),
      searchOutput(exact(prefix + station)),
      ...answer(station),
    ]);
    assertEquals(sourcesOf(events).map((source) => source.passage), [station]);
  });

  it("keeps adjacent paragraphs separate even when the answer joins them with a comma", () => {
    const first = "Marine researchers record coastal temperatures every morning";
    const content = first + ".\n\n" + station;
    const events = run([searchOutput(exact(content)), ...answer(first + ", " + station)]);
    assertEquals(sourcesOf(events).map((source) => source.passage), [first + ".", station]);
  });

  it("keeps overlapping quotes when the document contains them in separate paragraphs", () => {
    const first = "Marine researchers record coastal temperatures every morning";
    const second = "Every morning before breakfast they check instruments.";
    const content = first + ".\n\n" + second;
    const events = run([
      searchOutput(exact(content)),
      ...answer(first + " before breakfast they check instruments."),
    ]);
    assertEquals(sourcesOf(events).map((source) => source.passage), [first + ".", second]);
  });

  it("prefers an existing passage over a second citation from a full lookup", () => {
    const result = {
      data: [{ path: "knowledge/reef-log.md", passages: [{ text: station, page: 2 }] }],
    };
    const events = run([searchOutput(exact(station)), searchOutput(result), ...answer(station)]);
    assertEquals(sourcesOf(events).map((source) => source.page), [2]);
  });

  it("does not turn a browse result, unquoted content or YAML metadata into a source", () => {
    for (
      const output of [
        { ...exact(station), mode: "browse" },
        exact("The current location is still unknown."),
        exact("---\nsummary: " + station + "\n---\nObservations"),
        {
          mode: "search",
          data: [{ path: "knowledge/log.md", content: station, matched_fields: ["title"] }],
        },
      ]
    ) {
      assertEquals(sourcesOf(run([searchOutput(output), ...answer(station)])), []);
    }
  });

  it("cites the quoted passage with its title, page and whole sentences", () => {
    const events = run([
      searchOutput(),
      ...answer(
        "He climbs a perpendicular side ladder, like those used in mounting a ship ",
        "from a boat at sea. Then he pulls the ladder up after him.",
      ),
    ]);

    assertEquals(
      textOf(events),
      "He climbs a perpendicular side ladder, like those used in mounting a ship " +
        "from a boat at sea.[1] Then he pulls the ladder up after him.",
    );
    const sources = sourcesOf(events);
    assertEquals(sources.length, 1);
    assertEquals(sources[0], {
      type: "source-document",
      sourceId: sources[0]!.type === "source-document" ? sources[0]!.sourceId : "",
      mediaType: "text/markdown",
      title: "Moby-Dick",
      page: 52,
      passage: PULPIT_PASSAGE,
    });
  });

  it("never names the knowledge path or the upload id", () => {
    const events = run([
      searchOutput(),
      ...answer("He used a perpendicular side ladder, like those used in mounting a ship."),
    ]);
    const serialized = JSON.stringify(sourcesOf(events));
    assert(sourcesOf(events).length === 1);
    assert(!serialized.includes("knowledge/"), serialized);
    assert(!serialized.includes(UPLOAD_ID), serialized);
  });

  it("marks the sentence end even when the boundary arrives in a later delta", () => {
    const events = run([
      searchOutput(),
      ...answer(
        'Melville writes that the architect "finished the pulpit without a stairs."',
        " Next.",
      ),
    ]);
    assertEquals(
      textOf(events),
      'Melville writes that the architect "finished the pulpit without a stairs."[1] Next.',
    );
  });

  it("marks the last sentence at the end of the text", () => {
    const events = run([
      searchOutput(),
      ...answer("He climbs a perpendicular side ladder, like those used in mounting a ship"),
    ]);
    assertEquals(
      textOf(events),
      "He climbs a perpendicular side ladder, like those used in mounting a ship[1]",
    );
    assertEquals(events.slice(-3).map((event) => event.type), [
      "text-delta",
      "text-end",
      "source-document",
    ]);
  });

  it("never puts a marker inside a fenced code block", () => {
    const answer = "Here:\n```\nHe used a perpendicular side ladder, like those used in " +
      "mounting a ship.\n```\nDone.";
    const events = run([searchOutput(), ...answerEvents(answer)]);
    assertEquals(textOf(events), answer);
    assertEquals(sourcesOf(events), []);
  });

  it("never puts a marker inside an inline code span that holds several sentences", () => {
    const text = "Quote: `Moreover, it was a whaleman's chapel, and the sea-captains came to " +
      "it before every voyage. The chaplain was a sailor in his youth and knew the harpoon " +
      "well. He used a perpendicular side ladder, like those used in mounting a ship.` Done.";
    // Streamed word by word, so every sentence and its boundary arrive in separate deltas.
    const deltas = text.split(/(?= )/u);
    const events = run([searchOutput(), ...answer(...deltas)]);
    assertEquals(textOf(events), text);
    assertEquals(sourcesOf(events), []);
  });

  it("never puts a marker inside a code span opened by several backticks", () => {
    const text = "Quote: ``Moreover, it was a whaleman's chapel, and the sea-captains came to " +
      "it before every voyage. He used a perpendicular side ladder, like those used in " +
      "mounting a ship.`` Done.";
    // Word by word, and with the delimiters split across deltas.
    for (const deltas of [text.split(/(?= )/u), text.split(/(?<=`)/u)]) {
      const events = run([searchOutput(), ...answer(...deltas)]);
      assertEquals(textOf(events), text);
      assertEquals(sourcesOf(events), []);
    }
  });

  it("still cites prose after a closed multi-backtick code span", () => {
    const events = run([
      searchOutput(),
      ...answer(
        "Use ``a ` b`` here. He used a perpendicular side ladder, like those used ",
        "in mounting a ship. Done.",
      ),
    ]);
    assertEquals(
      textOf(events),
      "Use ``a ` b`` here. He used a perpendicular side ladder, like those used in " +
        "mounting a ship.[1] Done.",
    );
  });

  it("closes a code fence only with a matching delimiter", () => {
    const quoted = "He used a perpendicular side ladder, like those used in mounting a ship.";
    for (
      const text of [
        `Here:\n\`\`\`\`md\n\`\`\`\n${quoted}\n\`\`\`\n\`\`\`\`\nDone.`,
        `Here:\n~~~\n\`\`\`\n${quoted}\n~~~\nDone.`,
        `Here:\n\`\`\`\n\`\`\` not a close\n${quoted}\n\`\`\`\nDone.`,
      ]
    ) {
      const events = run([searchOutput(), ...answer(...text.split(/(?= )/u))]);
      assertEquals(textOf(events), text);
      assertEquals(sourcesOf(events), []);
    }
  });

  it("never puts a marker inside code nested in a blockquote or list", () => {
    const json =
      '{"message":"He used a perpendicular side ladder, like those used in mounting a ship."}';
    for (
      const text of [
        `Here:\n> ~~~json\n> ${json}\n> ~~~\nDone.`,
        `Here:\n> > \`\`\`\n> > ${json}\n> > \`\`\`\nDone.`,
        `Here:\n- ~~~json\n  ${json}\n  ~~~\nDone.`,
        `Here:\n1. \`\`\`json\n   ${json}\n   \`\`\`\nDone.`,
        `Here:\n\n>     ${json}\n\nDone.`,
        `Here:\n\n> | ${json} |\n\nDone.`,
      ]
    ) {
      const events = run([searchOutput(), ...answer(...text.split(/(?= )/u))]);
      assertEquals(textOf(events), text);
      assertEquals(sourcesOf(events), []);
    }
  });

  it("closes a code fence only in the container that opened it", () => {
    const json =
      '{"message":"He used a perpendicular side ladder, like those used in mounting a ship."}';
    for (
      const text of [
        `Here:\n~~~markdown\n> ~~~\n${json}\n~~~\nDone.`,
        `Here:\n~~~markdown\n- ~~~\n${json}\n~~~\nDone.`,
        `Here:\n> ~~~\n> > ~~~\n> ${json}\n> ~~~\nDone.`,
      ]
    ) {
      const events = run([searchOutput(), ...answer(...text.split(""))]);
      assertEquals(textOf(events), text);
      assertEquals(sourcesOf(events), []);
    }
  });

  it("never lets an escaped backtick open a code span", () => {
    const text = 'Use \\` then `{"message":"He used a perpendicular side ladder, like those ' +
      'used in mounting a ship. Next."}` here.';
    for (const deltas of [[text], text.split("")]) {
      const events = run([searchOutput(), ...answer(...deltas)]);
      assertEquals(textOf(events), text);
      assertEquals(sourcesOf(events), []);
    }
  });

  it("cites a quote whose sentence holds an abbreviation", () => {
    const quoted = "Please contact Dr. Smith for further assistance.";
    const guide = searchOutput({
      data: [{
        path: "knowledge/guide.md",
        matched_fields: ["content"],
        frontmatter: [{ key: "title", value: "Guide" }],
        passages: [{ text: `${quoted} Office hours vary.` }],
      }],
    });
    for (const deltas of [[`${quoted} Thanks.`], `${quoted} Thanks.`.split("")]) {
      const events = run([guide, ...answer(...deltas)]);
      assertEquals(textOf(events), `${quoted}[1] Thanks.`);
      assertEquals(sourcesOf(events).length, 1);
    }
  });

  it("puts the marker after a page reference, not inside it", () => {
    const text =
      'The chaplain "was a sailor in his youth and knew the harpoon well" (p. 51). Next.';
    for (const deltas of [[text], text.split("")]) {
      const events = run([searchOutput(), ...answer(...deltas)]);
      assertEquals(
        textOf(events),
        'The chaplain "was a sailor in his youth and knew the harpoon well" (p. 51).[1] Next.',
      );
    }
    const pages =
      'The chaplain "was a sailor in his youth and knew the harpoon well" (pp. 51–52). Next.';
    assertEquals(
      textOf(run([searchOutput(), ...answer(pages)])),
      'The chaplain "was a sailor in his youth and knew the harpoon well" (pp. 51–52).[1] Next.',
    );
  });

  it("does not carry a cited sentence into the next one", () => {
    const events = run([
      searchOutput(),
      ...answer(
        "Moreover, it was a whaleman's chapel, and the sea-captains came to it before " +
          "every voyage. The chaplain was old.",
      ),
    ]);
    assertEquals(
      textOf(events),
      "Moreover, it was a whaleman's chapel, and the sea-captains came to it before " +
        "every voyage.[1] The chaplain was old.",
    );
  });

  it("still cites quoted prose in a blockquote or list", () => {
    const quoted = "He used a perpendicular side ladder, like those used in mounting a ship.";
    for (const prefix of ["> ", "- ", "1. "]) {
      const events = run([searchOutput(), ...answer(`${prefix}${quoted}\nDone.`)]);
      assertEquals(textOf(events), `${prefix}${quoted}[1]\nDone.`);
    }
  });

  it("never puts a marker inside an indented code block", () => {
    const quoted = "He used a perpendicular side ladder, like those used in mounting a ship.";
    for (
      const text of [
        `Here:\n\n    {"message":"${quoted}"}\n\nDone.`,
        `Here:\n\n\t${quoted} Then more.\n\nDone.`,
        `Here:\n\n    ${quoted}`,
      ]
    ) {
      const events = run([searchOutput(), ...answer(...text.split(/(?= )/u))]);
      assertEquals(textOf(events), text);
      assertEquals(sourcesOf(events), []);
    }
  });

  it("keeps every quoted sentence when a later sentence reuses a citation", () => {
    const text = "First choose the desired account from this list. Then select the blue " +
      "button to confirm your choice.";
    const events = run([
      searchOutput({
        data: [{
          path: "knowledge/guide.md",
          matched_fields: ["content"],
          frontmatter: [{ key: "title", value: "Guide" }],
          passages: [{ text }],
        }],
      }),
      ...answerEvents(text),
    ]);
    assertEquals(
      textOf(events),
      "First choose the desired account from this list.[1] Then select the blue button to " +
        "confirm your choice.[1]",
    );
    assertEquals(
      sourcesOf(events).map((source) => source.type === "source-document" && source.passage),
      [text],
    );
  });

  it("starts over when a text block restarts", () => {
    const events = run([
      searchOutput(),
      { type: "text-start", id: "text-1" },
      { type: "text-delta", id: "text-1", delta: "He used a perpendicular" },
      { type: "text-start", id: "text-1" },
      {
        type: "text-delta",
        id: "text-1",
        delta: "He used a perpendicular side ladder, like those used in mounting a ship.",
      },
      { type: "text-end", id: "text-1" },
    ]);
    assert(textOf(events).endsWith("mounting a ship.[1]"), textOf(events));
  });

  it("does not cite a common phrase the answer shares with a passage", () => {
    const events = run([
      searchOutput({
        data: [{
          path: "knowledge/town.md",
          matched_fields: ["content"],
          frontmatter: [{ key: "title", value: "Town" }],
          passages: [{ text: "In the middle of the night it was one of the most quiet places." }],
        }],
      }),
      ...answerEvents("And in the middle of the night it was, he said, very loud."),
    ]);
    assertEquals(sourcesOf(events), []);
  });

  it("numbers passages in the order the answer cites them and reuses a number", () => {
    const events = run([
      searchOutput(),
      ...answer(
        "The chapel served whalemen, and the sea-captains came to it before every voyage. ",
        "He used a perpendicular side ladder, like those used in mounting a ship. ",
        "Again: the sea-captains came to it before every voyage.",
      ),
    ]);
    assertEquals(
      textOf(events),
      "The chapel served whalemen, and the sea-captains came to it before every voyage.[1] " +
        "He used a perpendicular side ladder, like those used in mounting a ship.[2] " +
        "Again: the sea-captains came to it before every voyage.[1]",
    );
    assertEquals(
      sourcesOf(events).map((source) => source.type === "source-document" ? source.page : 0),
      [51, 52],
    );
  });

  it("numbers passages after the sources the message already lists", () => {
    const events = run([
      {
        type: "source-document",
        sourceId: "kd_existing",
        mediaType: "text/markdown",
        title: "Limits",
      },
      searchOutput(),
      ...answer("He used a perpendicular side ladder, like those used in mounting a ship."),
    ]);
    assertEquals(
      textOf(events),
      "He used a perpendicular side ladder, like those used in mounting a ship.[2]",
    );
  });

  it("numbers passages after a source noted outside the event stream", () => {
    const citations = new KnowledgePassageCitations();
    citations.noteSource("kd_derived");
    const events = [
      searchOutput(),
      ...answer("He used a perpendicular side ladder, like those used in mounting a ship."),
    ].flatMap((event) => citations.apply(event, toolNameOf));
    assert(textOf(events).endsWith("ship.[2]"), textOf(events));
  });

  it("matches a quoted sentence across a soft line break", () => {
    const events = run([
      searchOutput(),
      ...answerEvents(
        "He used a perpendicular side ladder, like\nthose used in mounting.\nDone.",
      ),
    ]);
    assertEquals(
      textOf(events),
      "He used a perpendicular side ladder, like\nthose used in mounting.[1]\nDone.",
    );
  });

  it("does not join a sentence across a paragraph break", () => {
    const events = run([
      searchOutput(),
      ...answerEvents("He used a perpendicular side ladder,\n\nlike those used in."),
    ]);
    assertEquals(sourcesOf(events), []);
  });

  it("never puts a marker in a table row after a soft line break", () => {
    const answer = "He used a perpendicular side ladder, like\n| those used in mounting. |";
    const events = run([searchOutput(), ...answerEvents(answer)]);
    assertEquals(textOf(events), answer);
    assertEquals(sourcesOf(events), []);
  });

  it("lists two passages one sentence rests on in one marker", () => {
    const events = run([
      searchOutput(),
      ...answer(
        "The sea-captains came to it before every voyage, and the pulpit had a " +
          "perpendicular side ladder, like those used in mounting a ship.",
      ),
    ]);
    assert(textOf(events).endsWith("ship.[1, 2]"), textOf(events));
  });

  it("does not cite passages the answer does not quote", () => {
    const events = run([
      searchOutput(),
      ...answer("Father Mapple climbs a ladder into the pulpit. He then pulls it up."),
    ]);
    assertEquals(sourcesOf(events), []);
    assertEquals(
      textOf(events),
      "Father Mapple climbs a ladder into the pulpit. He then pulls it up.",
    );
  });

  for (
    const [scenario, frontmatter, expected] of [
      ["empty frontmatter", [], "Cancellation policy"],
      ["no frontmatter", undefined, "Cancellation policy"],
      ["a blank title", [{ key: "title", value: "  " }], "Cancellation policy"],
      [
        "an explicit title",
        [{ key: "title", value: "Refunds & cancellations" }],
        "Refunds & cancellations",
      ],
    ] as const
  ) {
    it(`cites a quote as "${expected}" with ${scenario}`, () => {
      const text = "Customers can cancel their booking within fourteen calendar days.";
      const item = {
        path: "knowledge/policies/cancellation-policy.md",
        frontmatter,
        passages: [{ text }],
      };
      const events = run([searchOutput({ data: [item] }), ...answer(text)]);
      assertEquals(textOf(events), `${text}[1]`);
      assertEquals(sourcesOf(events).map((source) => source.title), [expected]);
    });
  }

  it("cites the readable name after a legacy ingest batch prefix", () => {
    const text = "Customers can cancel their booking within fourteen calendar days.";
    const item = {
      path: "knowledge/knowledge-ingest-20260723131451088-6d16440c-cancellation-policy.md",
      passages: [{ text }],
    };
    const events = run([searchOutput({ data: [item] }), ...answer(text)]);
    assertEquals(textOf(events), `${text}[1]`);
    assertEquals(sourcesOf(events).map((source) => source.title), ["Cancellation policy"]);
  });

  it("strips generated upload prefixes and source hashes from readable names", () => {
    const names = [
      "1797525008760-ef935a-api-setup.md",
      "cancellation-policy-source-" + "a".repeat(64) + ".md",
      "refunds-source-0123456789abcdef.md",
      "open-source-guide.md",
    ];
    const data = names.map((name) => ({
      path: "knowledge/" + name,
      passages: [{ text: PULPIT_WINDOW }],
    }));
    const passages = readSearchKnowledgePassages({
      toolName: "search_knowledge",
      output: { data },
    });
    assertEquals(passages.map((passage) => passage.title), [
      "Api setup",
      "Cancellation policy",
      "Refunds",
      "Open source guide",
    ]);
  });

  it("keeps storage prefixes and upload IDs out of file name citations", () => {
    const names = [
      "1797525008760-ef935a_API_setup.md",
      "1797525008760-ef935a.md",
      "knowledge-ingest-20260723131451088-6d16440c-1797525008760-ef935a.md",
      "knowledge-ingest-20260723131451088-6d16440c.md",
      "knowledge-ingest-20260723131451088-source.md",
      "3f2504e0-4f89-41d3-9a0c-0305e82c3301.md",
      "source_3f2504e0-4f89-41d3-9a0c-0305e82c3301.md",
      "a".repeat(64) + ".md",
      "source-private-upload.md",
      "source_" + UPLOAD_ID + ".md",
      "internal%2Fpolicy.md",
    ];
    const data = names.map((name) => ({
      path: "knowledge/" + name,
      frontmatter: [{ key: "source_upload_id", value: "private-upload" }],
      passages: [{ text: PULPIT_WINDOW }],
    }));
    const passages = readSearchKnowledgePassages({
      toolName: "search_knowledge",
      output: { data },
    });
    assertEquals(passages.map((passage) => passage.title), ["API setup"]);
  });

  it("reads only search_knowledge results with a public name", () => {
    assertEquals(
      readSearchKnowledgePassages({ toolName: "get_file", output: SEARCH_RESULT }),
      [],
    );
    assertEquals(
      readSearchKnowledgePassages({
        toolName: "search_knowledge",
        output: { data: [{ ...SEARCH_RESULT.data[0], frontmatter: [] }] },
      }),
      [],
    );
    assertEquals(
      readSearchKnowledgePassages({
        toolName: "veryfront__search_knowledge",
        output: { structuredContent: SEARCH_RESULT },
      }).length,
      2,
    );
    assertEquals(
      readSearchKnowledgePassages({
        toolName: "veryfront__search_knowledge",
        output: JSON.stringify(SEARCH_RESULT),
      }).length,
      2,
    );
  });

  it("cites the same search passage once with or without its document title", () => {
    const quote = "Volunteers shield hatchlings from artificial lights on the beach.";
    const item = (path: string, text: string, page = 1) => ({
      path,
      frontmatter: [{ key: "title", value: "Reef log" }],
      passages: [{ text, page }],
    });
    const body = item("a.md", quote);
    const titled = item("a.md", "# Reef log\n\n" + quote);
    for (const [first, second] of [[titled, body], [body, titled]]) {
      const events = run([
        searchOutput({ data: [first, item("b.md", quote)] }),
        searchOutput({ data: [second, item("b.md", "# Reef log\n\n" + quote)] }),
        ...answer(quote),
      ]);
      assertEquals(textOf(events), quote + "[1, 2]");
      assertEquals(sourcesOf(events).length, 2);
    }
    const distinct = run([
      searchOutput({
        data: [
          body,
          item("a.md", quote, 2),
          item("a.md", "# Other site\n\n" + quote),
          item("a.md", "# Reef log\n\n" + quote + " A second entry."),
        ],
      }),
      ...answer(quote),
    ]);
    assertEquals(textOf(distinct), quote + "[1, 2, 3, 4]");
    assertEquals(sourcesOf(distinct).length, 4);
  });

  it("keeps a quoted heading when the same body was returned first", () => {
    const title = "Protecting coastal nesting grounds along the eastern shoreline";
    const body = "Volunteers shield hatchlings from artificial lights on the beach.";
    const item = (text: string) => ({
      path: "log.md",
      frontmatter: [{ key: "title", value: title }],
      passages: [{ text }],
    });
    const text = body.slice(0, -1) + " according to " + title + ".";
    const events = run([
      searchOutput({ data: [item(body)] }),
      searchOutput({ data: [item("# " + title + "\r\n\r\n" + body)] }),
      ...answer(text),
    ]);
    assertEquals(textOf(events), text + "[1]");
    assertEquals(sourcesOf(events).length, 1);
    assert(sourcesOf(events)[0]?.passage?.includes(title));
  });

  it("gives the same passage the same opaque source id", () => {
    const [first] = readSearchKnowledgePassages({
      toolName: "veryfront__search_knowledge",
      output: SEARCH_RESULT,
    });
    const [second] = readSearchKnowledgePassages({
      toolName: "veryfront__search_knowledge",
      output: SEARCH_RESULT,
    });
    assertEquals(first?.sourceId, second?.sourceId);
    assert(/^kp_[0-9a-f]+$/u.test(first?.sourceId ?? ""), first?.sourceId);
  });

  it("ignores search results until a tool output names them", () => {
    const events = run([
      ...answer("He used a perpendicular side ladder, like those used in mounting a ship."),
    ]);
    assertEquals(sourcesOf(events), []);
  });

  it("trims a passage to whole sentences and caps its length", () => {
    assertEquals(
      trimCitedPassage("One sentence here. Two is the quoted one. Three", [3, 4, 5]),
      "…Two is the quoted one…",
    );
    assertEquals(
      trimCitedPassage("Whole first sentence. And the second.", [0, 1]),
      "Whole first sentence…",
    );
    const long = `${"word ".repeat(600)}end.`;
    assert(trimCitedPassage(long, [0]).length <= MAX_CITED_PASSAGE_LENGTH);
  });
});

describe("public knowledge citation titles", () => {
  for (
    const [title, source, expected] of [
      ["moby-dick-100", "moby-dick-100.pdf", "moby-dick-100.pdf"],
      [
        "1797525008760-ef935a_moby-dick-100",
        "1797525008760-ef935a_moby-dick-100.pdf",
        "moby-dick-100.pdf",
      ],
      ["1797525008760-ef935a_moby-dick-100", "", "moby-dick-100"],
      [
        "1798626046774-a09a32_moby-dick-100 (part 1 of 2)",
        "1798626046774-a09a32_moby-dick-100.pdf",
        "moby-dick-100.pdf",
      ],
      ["Book (part 12 of 12)", "Book.pdf", "Book.pdf"],
      ["Book (part 1 of 2)", "Book (part 1 of 2).pdf", "Book (part 1 of 2).pdf"],
      ["Moby-Dick (part 1 of 2)", "novel.pdf", "Moby-Dick (part 1 of 2)"],
      ["Moby-Dick", "moby-dick-100.pdf", "Moby-Dick"],
      [BOOK_PATH, BOOK_PATH, "Document"],
      ["https://veryfront.org/projects/book", "", "Document"],
      ["source-" + UPLOAD_ID, "", "Document"],
    ] as const
  ) {
    it("publishes " + expected + " for " + title, () => {
      const item = {
        ...SEARCH_RESULT.data[0],
        frontmatter: [
          { key: "title", value: title },
          { key: "source", value: source },
          { key: "source_upload_id", value: UPLOAD_ID },
        ],
      };
      const events = run([
        searchOutput({ data: [item] }),
        ...answer("He used a perpendicular side ladder, like those used in mounting a ship."),
      ]);
      assertEquals(sourcesOf(events).map((part) => part.title), [expected]);
      assertEquals(textOf(events).endsWith("[1]"), true);
    });
  }
});
