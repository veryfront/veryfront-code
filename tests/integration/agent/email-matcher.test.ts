import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";

it("tries only email candidates in long complete and streamed answers", async () => {
  const first = "help@example.org";
  const second = "-desk@example.net";
  const exec = RegExp.prototype.exec;
  const starts: number[] = [];
  const emailMatchers = new WeakSet<RegExp>();
  let sticky = true;

  // The filter captures exec on import. Observe a separate instance and
  // restore the prototype before exercising the filter.
  async function loadFilter() {
    try {
      RegExp.prototype.exec = function (this: RegExp, input: string) {
        if (emailMatchers.has(this)) {
          sticky &&= this.sticky;
          starts.push(this.lastIndex);
        }
        const result = exec.call(this, input);
        if (input === first && result?.[0] === first) emailMatchers.add(this);
        return result;
      };
      return await import(
        "#veryfront/agent/middleware/security/pii-filter.ts?observe-email-starts"
      );
    } finally {
      RegExp.prototype.exec = exec;
    }
  }

  const { filterOutputPII, createStreamingPIIFilter } = await loadFilter();
  assertEquals(filterOutputPII(first), "[EMAIL]");
  starts.length = 0;

  // The digit keeps the other masking rules active even without an address.
  const prefix = "Chapter 1. See the attached notes. ".repeat(4_000);
  const expected = prefix + "[EMAIL][EMAIL]";
  assertEquals(filterOutputPII(prefix), prefix);
  const withoutEmail = starts.splice(0);

  assertEquals(filterOutputPII(prefix + first + second), expected);
  const complete = starts.splice(0);

  const stream = createStreamingPIIFilter();
  const output = stream.push(prefix) + stream.push(first.slice(0, 3)) +
    stream.push(first.slice(3) + second) + stream.flush();
  assertEquals(output, expected);

  assertEquals({ withoutEmail, complete, streamed: starts, sticky }, {
    withoutEmail: [],
    complete: [prefix.length, prefix.length + first.length],
    streamed: [0, first.length],
    sticky: true,
  });
});
